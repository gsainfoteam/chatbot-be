/** Real PostgreSQL + two HTTP servers. Set GENERATION_TEST_DATABASE_URL to an
 * isolated test database; every run uses and drops its own random schema. */
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import multipart from '@fastify/multipart';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Readable, PassThrough } from 'node:stream';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { request as httpRequest } from 'node:http';
import { performance } from 'node:perf_hooks';
import sharp from 'sharp';
import * as schema from '../src/db/schema';
import { DB_CONNECTION, type Database } from '../src/db';
import { GenerationController } from '../src/chat/generations/generation.controller';
import { GenerationRepository } from '../src/chat/generations/generation.repository';
import { GenerationWorker } from '../src/chat/generations/generation.worker';
import { ChatService } from '../src/chat/services/chat.service';
import { UsageService } from '../src/usage/usage.service';
import { ChatOrchestrationService } from '../src/chat/services/chat-orchestration.service';
import { ChatStreamTransport } from '../src/chat/services/chat-stream.transport';
import { PlatformChatService } from '../src/platform-chat/platform-chat.service';
import { PlatformImageService } from '../src/platform-chat/platform-image.service';
import { UnansweredQuestionsRepository } from '../src/unanswered-questions/unanswered-questions.repository';
import {
  type GenerationInput,
  terminal,
} from '../src/chat/generations/generation.types';

jest.setTimeout(15000);
const url = process.env.GENERATION_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const tokenChunk = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const done = 'data: [DONE]\n\n';
const root = '/api/v1/widget/generations';

suite('durable generations with PostgreSQL and two instances', () => {
  const queries: string[] = [];
  let client: Pool,
    admin: Pool,
    db: Database;
  let appA: NestFastifyApplication, appB: NestFastifyApplication;
  let repoA: GenerationRepository, repoB: GenerationRepository;
  let session: { sessionId: string; widgetKeyId: string },
    auth: Record<string, string>;
  const testSchema = 'generation_test_' + randomUUID().replace(/-/g, '');
  const browserRunId = randomUUID();
  let browserDirectory: string | undefined;
  const jwt = new JwtService({ secret: 'isolated-generation-test-only' });
  let producer: jest.Mock, imageProducer: jest.Mock;
  let png: Buffer;
  let boot: jest.SpyInstance;
  const config = new ConfigService({
    GENERATION_TIMEOUT_MS: 300000,
    GENERATION_RETENTION_MS: 86400000,
    DOMAIN_NAME: 'example.test',
  });

  const input = (
    overrides: Partial<GenerationInput> = {},
  ): GenerationInput => ({
    clientRequestId: randomUUID(),
    kind: 'chat',
    question: '학교 안내',
    images: [],
    ...overrides,
  });
  const payload = () => ({
    clientRequestId: randomUUID(),
    kind: 'chat',
    question: '학교 안내',
  });
  const post = (body: unknown, app = appA) =>
    app.inject({ method: 'POST', url: root, headers: auth, payload: body });
  const snapshot = async (id: string, app = appA) =>
    (
      await app.inject({ method: 'GET', url: `${root}/${id}`, headers: auth })
    ).json();
  async function until<T>(
    read: () => Promise<T>,
    predicate: (value: T) => boolean,
  ): Promise<T> {
    let last: T | undefined;
    for (let i = 0; i < 250; i++) {
      const value = await read();
      last = value;
      if (predicate(value)) return value;
      await delay(20);
    }
    throw new Error(
      'Timed out waiting for generation: ' + JSON.stringify(last),
    );
  }
  function form(body: unknown, id: string, bytes = png) {
    const boundary = randomUUID();
    return {
      headers: {
        ...auth,
        'content-type': 'multipart/form-data; boundary=' + boundary,
      },
      payload: Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="payload"\r\n\r\n${JSON.stringify(body)}\r\n--${boundary}\r\nContent-Disposition: form-data; name="image_${id}"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`,
        ),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    };
  }
  async function app() {
    const module = await Test.createTestingModule({
      controllers: [GenerationController],
      providers: [
        GenerationRepository,
        GenerationWorker,
        ChatService,
        UsageService,
        ChatStreamTransport,
        PlatformImageService,
        { provide: DB_CONNECTION, useValue: db },
        { provide: ConfigService, useValue: config },
        { provide: JwtService, useValue: jwt },
        {
          provide: ChatOrchestrationService,
          useValue: {
            processUserQuestionStream: (...args: unknown[]) =>
              producer(...args),
          },
        },
        {
          provide: PlatformChatService,
          useValue: {
            generate: (...args: unknown[]) => imageProducer(...args),
          },
        },
        {
          provide: UnansweredQuestionsRepository,
          useValue: { record: jest.fn(async () => {}) },
        },
      ],
    }).compile();
    const result = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ forceCloseConnections: true }),
      { logger: false },
    );
    await result.register(multipart);
    if (process.env.GENERATION_BROWSER_HARNESS) {
      result
        .getHttpAdapter()
        .getInstance()
        .get('/_generation-browser', (_req, reply) => {
          reply
            .type('text/html')
            .send(
              readFileSync('test/fixtures/generation-reconnect.html', 'utf8')
                .replace('__TOKEN__', auth.authorization.slice(7))
                .replace('__RUN_ID__', browserRunId),
            );
        });
    }
    await result.listen(0, '127.0.0.1');
    return result;
  }
  beforeAll(async () => {
    admin = new Pool({ connectionString: url!, max: 1 });
    await admin.query(`create schema "${testSchema}"`);
    client = new Pool({
      connectionString: url!,
      max: 10,
      options: `-c search_path=${testSchema}`,
    });
    const migrations = readdirSync('drizzle')
      .filter((f) =>
        /^(0000|0001|0002|0003|0005|0006|0007|0008|0020|0021|0022|0023|0024)_.*\.sql$/.test(
          f,
        ),
      )
      .sort();
    for (const name of migrations)
      await client.query(
        readFileSync('drizzle/' + name, 'utf8').replaceAll(
          '"public".',
          `"${testSchema}".`,
        ),
      );
    db = drizzle(client, {
      schema,
      logger: {
        logQuery: (query) => {
          queries.push(query);
        },
      },
    });
    boot = jest
      .spyOn(GenerationWorker.prototype, 'onApplicationBootstrap')
      .mockImplementation(() => {});
    appA = await app();
    if (process.env.GENERATION_OPENAPI_OUTPUT) {
      const document = SwaggerModule.createDocument(
        appA,
        new DocumentBuilder().addBearerAuth({}, 'widgetSessionAuth').build(),
      );
      writeFileSync(
        process.env.GENERATION_OPENAPI_OUTPUT,
        JSON.stringify(document, null, 2),
      );
    }
    appB = await app();
    repoA = appA.get(GenerationRepository);
    repoB = appB.get(GenerationRepository);
    png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: 'white' },
    })
      .png()
      .toBuffer();
  });
  afterAll(async () => {
    await appA?.close();
    await appB?.close();
    boot?.mockRestore();
    if (browserDirectory)
      rmSync(browserDirectory, { recursive: true, force: true });
    await client?.end();
    if (admin) {
      await admin.query(`drop schema "${testSchema}" cascade`);
      await admin.end();
    }
  });
  beforeEach(async () => {
    queries.length = 0;
    await client.query(
      'truncate chat_generation_events, chat_generation_inputs, chat_generations, message_feedbacks, messages, sessions, usage_daily, widget_keys cascade',
    );
    const [key] = await db
      .insert(schema.widgetKeys)
      .values({
        name: 'test',
        secretKey: randomUUID(),
        questionLimit: 1,
        questionLimitWindowSeconds: 3600,
      })
      .returning();
    session = { sessionId: randomUUID(), widgetKeyId: key.id };
    const sessionToken = jwt.sign({ ...session, channel: 'widget' });
    await db.insert(schema.sessions).values({
      id: session.sessionId,
      widgetKeyId: key.id,
      sessionToken,
      pageUrl: 'https://example.test',
      expiresAt: new Date(Date.now() + 1800000),
    });
    auth = { authorization: 'Bearer ' + sessionToken };
    producer = jest.fn(async () => ({
      stream: Readable.from([tokenChunk('학교 안내입니다.'), done]),
      resources: [],
      sources: [],
      pageImages: [],
      referencedDocumentCount: 0,
      steps: [],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }));
    imageProducer = jest.fn(
      async (_s, _input, images, _usage, signal, onContent) => {
        expect(images[0].dataUrl).toMatch(/^data:image\/jpeg;base64,/);
        signal.throwIfAborted();
        await onContent('이미지 안내입니다.');
        return {
          answerText: '이미지 안내입니다.',
          resources: [],
          sources: [],
          steps: [],
          model: 'test',
          outcome: 'image-answer',
        };
      },
    );
  });

  if (process.env.GENERATION_BROWSER_HARNESS)
    it('serves the local browser refresh harness', async () => {
      await db
        .update(schema.widgetKeys)
        .set({ questionLimit: null, questionLimitWindowSeconds: null });
      producer.mockImplementation(async () => ({
        stream: Readable.from(
          (async function* () {
            await delay(5000);
            for (let i = 1; i <= 15; i++) {
              yield tokenChunk(`확인 문장 ${i}. `);
              await delay(1500);
            }
            yield done;
          })(),
        ),
        resources: [],
        sources: [],
        pageImages: [],
        referencedDocumentCount: 0,
        steps: [],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      }));
      browserDirectory = mkdtempSync(join(tmpdir(), 'generation-browser-'));
      const finishedPath = join(browserDirectory, browserRunId + '-finished');
      const readyPath = join(browserDirectory, 'ready.json');
      writeFileSync(
        readyPath,
        JSON.stringify({
          url: (await appA.getUrl()) + '/_generation-browser',
          runId: browserRunId,
          finishedPath,
        }),
      );
      console.log('Browser harness ready: ' + readyPath);
      const deadline = Date.now() + 570000;
      while (!existsSync(finishedPath)) {
        if (Date.now() >= deadline)
          throw new Error('Browser harness completion timed out');
        await delay(250);
      }
      const rows = await db.select().from(schema.chatGenerations);
      expect(rows.filter((r) => r.status === 'completed')).toHaveLength(1);
      expect(rows.filter((r) => r.status === 'cancelled')).toHaveLength(1);
      expect(producer).toHaveBeenCalledTimes(2);
      expect(
        await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.role, 'user')),
      ).toHaveLength(2);
      console.log(
        'Browser harness verified: exactly two requests/model calls, one completed answer and one explicit cancellation.',
      );
    }, 600000);

  it('serializes simultaneous lost-response retries before quota; saves/claims/completes only once', async () => {
    const request = input();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        (i % 2 ? repoA : repoB).accept(session, request, []),
      ),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.row.id)).size).toBe(1);
    const claims = await Promise.all([
      repoA.claim(randomUUID()),
      repoB.claim(randomUUID()),
    ]);
    const claimed = claims.find(Boolean)!;
    expect(claims.filter(Boolean)).toHaveLength(1);
    await repoA.publish(
      claimed.row.id,
      claimed.row.owner!,
      'content',
      '완료된 답변',
    );
    await Promise.all([
      repoA.complete(claimed.row.id, claimed.row.owner!, {}, 7),
      repoB.complete(claimed.row.id, claimed.row.owner!, {}, 7),
    ]);
    expect(
      (await db.select().from(schema.messages)).map((m) => m.role).sort(),
    ).toEqual(['assistant', 'user']);
    const [usage] = await db.select().from(schema.usageDaily);
    expect(usage).toMatchObject({
      totalAnswers: 1,
      totalTokens: 7,
      totalRequests: 1,
    });
    expect((await repoB.accept(session, request, [])).created).toBe(false);
    await expect(
      repoA.accept(session, { ...request, question: '다른 질문' }, []),
    ).rejects.toMatchObject({ status: 409 });
    await expect(repoA.accept(session, input(), [])).rejects.toMatchObject({
      status: 429,
    });
  });

  it('keeps generating after SSE disconnect and resumes on the other server with no repeated content', async () => {
    const slow = new PassThrough();
    producer.mockImplementation(async () => ({
      stream: slow,
      resources: [],
      sources: [],
      pageImages: [],
      referencedDocumentCount: 0,
      steps: [],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }));
    const created = await post(payload());
    expect(created.statusCode).toBe(202);
    const id = created.json().generationId;
    const controller = new AbortController();
    const response = await fetch(
      (await appA.getUrl()) + `${root}/${id}/events`,
      { headers: auth, signal: controller.signal },
    );
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    expect(response.headers.get('access-control-expose-headers')).toContain(
      'X-Widget-Session-Expires-At',
    );
    const initialExpiry = Date.parse(
      response.headers.get('x-widget-session-expires-at') ?? '',
    );
    expect(initialExpiry).toBeGreaterThan(Date.now() + 23 * 3600000);
    expect(response.headers.get('cache-control')).toBe(
      'no-cache, no-transform',
    );
    controller.abort();
    await until(
      () => snapshot(id),
      (s) => s.status === 'running',
    );
    slow.write(tokenChunk('첫 문장.'));
    const partial = await until(
      () => snapshot(id, appB),
      (s) => s.text === '첫 문장.',
    );
    slow.end(tokenChunk('다음 문장.') + done);
    const completed = await until(
      () => snapshot(id, appB),
      (s) => s.status === 'completed',
    );
    expect(completed.text).toBe('첫 문장.다음 문장.');
    expect(completed.answerMessageId).toBeTruthy();
    const replay = await appB.inject({
      method: 'GET',
      url: `${root}/${id}/events?after=${partial.lastEventId}`,
      headers: auth,
    });
    expect(
      Date.parse(String(replay.headers['x-widget-session-expires-at'])),
    ).toBeGreaterThanOrEqual(initialExpiry);
    expect(replay.body).toContain('다음 문장.');
    expect(replay.body).not.toContain('첫 문장.');
    expect(replay.body).toContain('event: completed');
    expect(producer).toHaveBeenCalledTimes(1);
    const byRequest = await appB.inject({
      method: 'GET',
      url: `${root}/by-request/${created.json().clientRequestId}`,
      headers: auth,
    });
    expect(byRequest.json()).toEqual(completed);
  });

  it('never loses events while replay transitions to following new commits', async () => {
    const accepted = await repoA.accept(session, input(), []);
    const claimed = (await repoA.claim(randomUUID()))!;
    const response = await fetch(
      (await appB.getUrl()) + `${root}/${accepted.row.id}/events?after=1`,
      { headers: auth },
    );
    const body = response.text();
    for (const text of ['가', '나', '다'])
      await repoA.publish(claimed.row.id, claimed.row.owner!, 'content', text);
    await repoA.complete(claimed.row.id, claimed.row.owner!, {}, 0);
    const result = await body;
    const ids = [...result.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids).toEqual([2, 3, 4, 5, 6]);
    expect((await repoB.get(session.sessionId, claimed.row.id)).text).toBe(
      '가나다',
    );
  });

  it('replays only SSE metadata and events in one SELECT, including empty and invalid cursors', async () => {
    const { row } = await repoA.accept(session, input(), []);
    const claimed = (await repoA.claim(randomUUID()))!;
    await repoA.publish(row.id, claimed.row.owner!, 'content', '본문');
    queries.length = 0;
    const batch = await repoB.replay(session.sessionId, row.id, 2);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/^select /i);
    expect(queries[0]).not.toMatch(
      /\bfor\s+(?:update|no\s+key\s+update|share|key\s+share)\b|"text"|"sources"|"steps"/i,
    );
    expect(batch.row).toEqual({
      status: 'running',
      lastEventId: 3,
      eventsPurged: false,
      eventsExpireAt: null,
    });
    expect(batch.events).toEqual([
      {
        eventId: 3,
        type: 'content',
        data: { generationId: row.id, delta: '본문' },
      },
    ]);
    expect((await repoB.replay(session.sessionId, row.id, 3)).events).toEqual(
      [],
    );
    await expect(
      repoB.replay(session.sessionId, row.id, 4),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      repoB.replay(session.sessionId, randomUUID(), 0),
    ).rejects.toMatchObject({ status: 404 });
    await repoA.complete(row.id, claimed.row.owner!, {}, 0);
    const caughtUp = await appB.inject({
      method: 'GET',
      url: `${root}/${row.id}/events?after=4`,
      headers: auth,
    });
    expect(caughtUp.statusCode).toBe(200);
    expect(caughtUp.body).toBe('');
  });

  it.each([2147483648, Number.MAX_SAFE_INTEGER])(
    'preserves HTTP cursor errors and 404/410 precedence for large cursor %s',
    async (cursor) => {
      const { row } = await repoA.accept(session, input(), []);
      const request = (id: string, header: boolean) =>
        appB.inject({
          method: 'GET',
          url: `${root}/${id}/events${header ? '' : `?after=${cursor}`}`,
          headers: header ? { ...auth, 'last-event-id': String(cursor) } : auth,
        });
      for (const header of [false, true]) {
        const ahead = await request(row.id, header);
        expect(ahead.statusCode).toBe(400);
        expect(ahead.json().message).toBe(
          'Event cursor is ahead of the generation',
        );
        expect((await request(randomUUID(), header)).statusCode).toBe(404);
      }
      await repoA.cancel(session.sessionId, row.id);
      await db
        .update(schema.chatGenerations)
        .set({ eventsExpireAt: new Date(0) })
        .where(eq(schema.chatGenerations.id, row.id));
      for (const header of [false, true]) {
        const expired = await request(row.id, header);
        expect(expired.statusCode).toBe(410);
        expect(expired.json().code).toBe('EVENTS_EXPIRED');
      }
    },
  );

  it.each(['publish', 'cleanup'] as const)(
    'reads a complete committed batch without waiting for an in-flight %s transaction',
    async (operation) => {
      const { row } = await repoA.accept(session, input(), []);
      const claimed = (await repoA.claim(randomUUID()))!;
      await repoA.publish(row.id, claimed.row.owner!, 'content', '기존');
      if (operation === 'cleanup')
        await repoA.complete(row.id, claimed.row.owner!, {}, 0);
      const before = await repoB.replay(session.sessionId, row.id, 2);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => (release = resolve));
      let staged!: () => void;
      const ready = new Promise<void>((resolve) => (staged = resolve));
      const writer = db.transaction(async (tx) => {
        if (operation === 'publish') {
          await tx.insert(schema.chatGenerationEvents).values({
            generationId: row.id,
            eventId: 4,
            type: 'content',
            data: { generationId: row.id, delta: '신규' },
          });
          await tx
            .update(schema.chatGenerations)
            .set({ lastEventId: 4, text: '기존신규' })
            .where(eq(schema.chatGenerations.id, row.id));
        } else {
          await tx
            .delete(schema.chatGenerationEvents)
            .where(eq(schema.chatGenerationEvents.generationId, row.id));
          await tx
            .update(schema.chatGenerations)
            .set({ eventsPurged: true })
            .where(eq(schema.chatGenerations.id, row.id));
        }
        staged();
        await pending;
      });
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([ready, writer]);
        // A locking replay would wait for the writer and fail this deadline.
        const during = await Promise.race([
          repoB.replay(session.sessionId, row.id, 2),
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(
              () => reject(new Error('Replay waited for the writer')),
              1000,
            );
          }),
        ]);
        expect(during).toEqual(before);
      } finally {
        clearTimeout(timeout);
        release();
        await writer;
      }
      if (operation === 'publish') {
        const after = await repoB.replay(
          session.sessionId,
          row.id,
          before.row.lastEventId,
        );
        expect(after.row.lastEventId).toBe(4);
        expect(after.events).toEqual([
          {
            eventId: 4,
            type: 'content',
            data: { generationId: row.id, delta: '신규' },
          },
        ]);
      } else {
        await expect(
          repoB.replay(session.sessionId, row.id, 2),
        ).rejects.toMatchObject({
          status: 410,
          response: { code: 'EVENTS_EXPIRED' },
        });
      }
    },
  );

  it('reconnects across instances and multiple 64-event batches without gaps or duplicate event IDs', async () => {
    const { row } = await repoA.accept(session, input(), []);
    const claimed = (await repoA.claim(randomUUID()))!;
    const deltas = Array.from({ length: 133 }, (_, i) => `조각${i}.`);
    for (const delta of deltas.slice(0, 130))
      await repoA.publish(row.id, claimed.row.owner!, 'content', delta);
    const disconnect = new AbortController();
    const response = await fetch(
      (await appA.getUrl()) + `${root}/${row.id}/events?after=2`,
      { headers: auth, signal: disconnect.signal },
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const received: Array<{
      id: number;
      event: string;
      data: Record<string, unknown>;
    }> = [];
    const parse = (frame: string) => ({
      id: Number(frame.match(/^id: (\d+)$/m)![1]),
      event: frame.match(/^event: (.+)$/m)![1],
      data: JSON.parse(frame.match(/^data: (.+)$/m)![1]) as Record<
        string,
        unknown
      >,
    });
    try {
      while (received.length < 64) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('Stream ended before the first batch');
        buffer += decoder.decode(chunk.value, { stream: true });
        let end: number;
        while (received.length < 64 && (end = buffer.indexOf('\n\n')) !== -1) {
          received.push(parse(buffer.slice(0, end)));
          buffer = buffer.slice(end + 2);
        }
      }
    } finally {
      disconnect.abort();
      await reader.cancel().catch(() => {});
    }
    // Resume from the last applied event; any unread socket bytes must be replayed.
    for (const delta of deltas.slice(130))
      await repoA.publish(row.id, claimed.row.owner!, 'content', delta);
    const resumed = await fetch(
      (await appB.getUrl()) + `${root}/${row.id}/events`,
      { headers: { ...auth, 'last-event-id': String(received.at(-1)!.id) } },
    );
    const body = resumed.text();
    const completed = (await repoA.complete(
      row.id,
      claimed.row.owner!,
      {},
      0,
    ))!;
    const replayed = await body;
    received.push(...replayed.trim().split('\n\n').map(parse));
    expect(completed.answerMessageId).toBeTruthy();
    expect(received).toEqual([
      ...deltas.map((delta, i) => ({
        id: i + 3,
        event: 'content',
        data: { generationId: row.id, delta },
      })),
      {
        id: deltas.length + 3,
        event: 'completed',
        data: {
          generationId: row.id,
          answerMessageId: completed.answerMessageId,
        },
      },
    ]);
    expect((await repoB.get(session.sessionId, row.id)).text).toBe(
      deltas.join(''),
    );
  });

  it('renews the same session across instances without reviving it after expiry', async () => {
    const { row } = await repoA.accept(session, input(), []);
    const url = root + '/' + row.id;
    const before = Date.now();
    const response = await appB.inject({ method: 'GET', url, headers: auth });
    expect(response.statusCode).toBe(200);
    const [stored] = await db
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.id, session.sessionId));
    expect(stored.expiresAt.getTime()).toBeGreaterThanOrEqual(
      before + 86400000,
    );
    expect(response.headers['x-widget-session-expires-at']).toBe(
      stored.expiresAt.toISOString(),
    );
    expect('Bearer ' + stored.sessionToken).toBe(auth.authorization);

    const expiredAt = new Date(Date.now() - 1000);
    await db
      .update(schema.sessions)
      .set({ expiresAt: expiredAt })
      .where(eq(schema.sessions.id, session.sessionId));
    const expired = await appA.inject({ method: 'GET', url, headers: auth });
    expect(expired.statusCode).toBe(401);
    expect(expired.headers['x-widget-session-expires-at']).toBeUndefined();
    const [after] = await db
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.id, session.sessionId));
    expect(after.expiresAt).toEqual(expiredAt);
  });

  it('rejects foreign sessions on snapshots, by-request lookup, events and cancel; requires a valid token', async () => {
    const request = input();
    const accepted = await repoA.accept(session, request, []);
    const otherId = randomUUID();
    const otherToken = jwt.sign({
      ...session,
      sessionId: otherId,
      channel: 'widget',
    });
    await db.insert(schema.sessions).values({
      id: otherId,
      widgetKeyId: session.widgetKeyId,
      sessionToken: otherToken,
      pageUrl: 'https://example.test',
      expiresAt: new Date(Date.now() + 1800000),
    });
    for (const [method, path] of [
      ['GET', `/${accepted.row.id}`],
      ['GET', `/by-request/${request.clientRequestId}`],
      ['GET', `/${accepted.row.id}/events`],
      ['POST', `/${accepted.row.id}/cancel`],
    ] as const) {
      const response = await appB.inject({
        method,
        url: root + path,
        headers: {
          authorization: 'Bearer ' + otherToken,
        },
      });
      expect(response.statusCode).toBe(404);
    }
    expect(
      (await appA.inject({ method: 'GET', url: root + '/' + accepted.row.id }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await appA.inject({
          method: 'GET',
          url: root + '/' + accepted.row.id,
          headers: {
            authorization:
              'Bearer ' +
              jwt.sign({ sessionId: session.sessionId }, { expiresIn: -1 }),
          },
        })
      ).statusCode,
    ).toBe(401);
  });

  it('cancels queued jobs without executing and makes repeated cancellation idempotent', async () => {
    const { row } = await repoA.accept(session, input(), []);
    const cancelled = await repoA.cancel(session.sessionId, row.id);
    expect(cancelled.status).toBe('cancelled');
    expect((await repoB.cancel(session.sessionId, row.id)).lastEventId).toBe(
      cancelled.lastEventId,
    );
    expect(await repoB.claim(randomUUID())).toBeUndefined();
    expect(await db.select().from(schema.chatGenerationInputs)).toHaveLength(0);
  });

  it('aborts running providers, preserves partial text, and forbids content after cancelling', async () => {
    const slow = new PassThrough();
    producer.mockImplementation(async () => ({
      stream: slow,
      resources: [],
      sources: [],
      pageImages: [],
      referencedDocumentCount: 0,
      steps: [],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }));
    const created = await post(payload());
    const id = created.json().generationId;
    await until(
      () => snapshot(id),
      (s) => s.status === 'running',
    );
    slow.write(tokenChunk('부분 답변.'));
    await until(
      () => snapshot(id),
      (s) => s.text === '부분 답변.',
    );
    await Promise.all([
      repoA.cancel(session.sessionId, id),
      repoB.cancel(session.sessionId, id),
    ]);
    slow.write(tokenChunk('노출 금지.'));
    const result = await until(
      () => snapshot(id),
      (s) => terminal(s.status),
    );
    expect(result).toMatchObject({
      status: 'cancelled',
      text: '부분 답변.',
      answerMessageId: null,
    });
    expect(slow.destroyed).toBe(true);
  });

  it('serializes completion/cancellation and atomically rolls back failed answer accounting', async () => {
    const { row } = await repoA.accept(session, input(), []);
    const claimed = (await repoA.claim(randomUUID()))!;
    await repoA.publish(row.id, claimed.row.owner!, 'content', '답변.');
    const usage = appA.get(UsageService);
    const record = jest
      .spyOn(usage, 'recordUsage')
      .mockRejectedValueOnce(new Error('accounting failure'));
    await expect(
      repoA.complete(row.id, claimed.row.owner!, {}, 2),
    ).rejects.toThrow();
    expect(
      await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.role, 'assistant')),
    ).toHaveLength(0);
    expect((await repoA.get(session.sessionId, row.id)).status).toBe('running');
    record.mockRestore();
    await Promise.all([
      repoA.complete(row.id, claimed.row.owner!, {}, 2),
      repoB.cancel(session.sessionId, row.id),
    ]);
    let result = await repoA.get(session.sessionId, row.id);
    if (result.status === 'cancelling') {
      await repoA.fail(row.id, claimed.row.owner!, {
        code: 'CANCELLED',
        message: '',
      });
      result = await repoA.get(session.sessionId, row.id);
    }
    expect(['completed', 'cancelled']).toContain(result.status);
    expect(
      await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.role, 'assistant')),
    ).toHaveLength(result.status === 'completed' ? 1 : 0);
    expect((await repoB.cancel(session.sessionId, row.id)).status).toBe(
      result.status,
    );
  });

  it.each(['lease', 'deadline'])(
    'rolls back an answer when %s expires during storage',
    async (field) => {
      const { row } = await repoA.accept(session, input(), []);
      const claimed = (await repoA.claim(randomUUID()))!;
      await repoA.publish(
        row.id,
        claimed.row.owner!,
        'content',
        '보존할 부분.',
      );
      const chat = appA.get(ChatService);
      const original = chat.createMessage.bind(chat);
      const now = Date.now();
      if (field === 'deadline')
        await db
          .update(schema.chatGenerations)
          .set({ deadline: new Date(now + 10000) })
          .where(eq(schema.chatGenerations.id, row.id));
      let clock: jest.SpyInstance | undefined;
      const create = jest
        .spyOn(chat, 'createMessage')
        .mockImplementationOnce(async (...args) => {
          const answer = await original(...args);
          clock = jest
            .spyOn(Date, 'now')
            .mockReturnValue(now + (field === 'lease' ? 31000 : 11000));
          return answer;
        });
      try {
        const result = await repoA.complete(row.id, claimed.row.owner!, {}, 7);
        expect(result).toMatchObject({
          status: 'failed',
          answerMessageId: null,
          text: '보존할 부분.',
          error: {
            code:
              field === 'lease' ? 'SERVER_INTERRUPTED' : 'GENERATION_TIMEOUT',
          },
        });
      } finally {
        clock?.mockRestore();
        create.mockRestore();
      }
      expect(
        await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.role, 'assistant')),
      ).toHaveLength(0);
      expect((await db.select().from(schema.usageDaily))[0]).toMatchObject({
        totalAnswers: 0,
        totalTokens: 7,
      });
    },
  );

  it.each(['expired', 'valid', 'cancelling'])(
    'classifies provider failure with a %s lease and preserves cancellation priority',
    async (state) => {
      const { row } = await repoA.accept(session, input(), []);
      const claimed = (await repoA.claim(randomUUID()))!;
      if (state === 'cancelling') await repoA.cancel(session.sessionId, row.id);
      if (state !== 'valid')
        await db
          .update(schema.chatGenerations)
          .set({ leaseUntil: new Date(0) })
          .where(eq(schema.chatGenerations.id, row.id));
      const result = await repoA.fail(
        row.id,
        claimed.row.owner!,
        { code: 'PROVIDER_ERROR', message: 'provider' },
        3,
      );
      expect(result?.status).toBe(
        state === 'cancelling' ? 'cancelled' : 'failed',
      );
      expect(result?.error?.code ?? null).toBe(
        state === 'cancelling'
          ? null
          : state === 'expired'
            ? 'SERVER_INTERRUPTED'
            : 'PROVIDER_ERROR',
      );
    },
  );

  it('rejects purged events even if the application clock sees a future expiry', async () => {
    const { row } = await repoA.accept(session, input(), []);
    await repoA.cancel(session.sessionId, row.id);
    await db
      .delete(schema.chatGenerationEvents)
      .where(eq(schema.chatGenerationEvents.generationId, row.id));
    await db
      .update(schema.chatGenerations)
      .set({
        eventsPurged: true,
        eventsExpireAt: new Date(Date.now() + 3600000),
      })
      .where(eq(schema.chatGenerations.id, row.id));
    const response = await appB.inject({
      method: 'GET',
      url: `${root}/${row.id}/events`,
      headers: auth,
    });
    expect(response.statusCode).toBe(410);
    expect(response.json().code).toBe('EVENTS_EXPIRED');
  });

  it('retains provider usage on a truncated answer without creating an assistant message', async () => {
    producer.mockImplementationOnce(async () => ({
      stream: Readable.from([
        tokenChunk('부분 답변.') +
          'data: ' +
          JSON.stringify({
            usage: {
              prompt_tokens: 60,
              completion_tokens: 40,
              total_tokens: 100,
            },
          }) +
          '\n\n',
      ]),
      resources: [],
      sources: [],
      pageImages: [],
      referencedDocumentCount: 0,
      steps: [],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    }));
    const created = await post(payload());
    const result = await until(
      () => snapshot(created.json().generationId),
      (s) => terminal(s.status),
    );
    expect(result).toMatchObject({
      status: 'failed',
      answerMessageId: null,
      error: { code: 'PROVIDER_ERROR' },
    });
    expect((await db.select().from(schema.usageDaily))[0]).toMatchObject({
      totalTokens: 103,
      totalAnswers: 0,
    });
  });

  it('documents JSON and multipart request bodies separately', () => {
    const document = SwaggerModule.createDocument(
      appA,
      new DocumentBuilder().build(),
    );
    const body = document.paths[root].post!.requestBody as {
      content: Record<
        string,
        { schema: { properties: Record<string, unknown>; required: string[] } }
      >;
    };
    expect(body.content['application/json'].schema.required).toEqual([
      'clientRequestId',
      'kind',
    ]);
    expect(
      body.content['application/json'].schema.properties,
    ).not.toHaveProperty('payload');
    expect(body.content['multipart/form-data'].schema.required).toEqual([
      'payload',
    ]);
    expect(
      body.content['multipart/form-data'].schema.properties,
    ).not.toHaveProperty('clientRequestId');
  });

  it.each(['lease', 'deadline'])(
    'finalizes abandoned %s jobs without retrying their model call',
    async (field) => {
      const { row } = await repoA.accept(session, input(), []);
      const claimed = (await repoA.claim(randomUUID()))!;
      await repoA.publish(
        row.id,
        claimed.row.owner!,
        'content',
        '보존할 부분.',
      );
      await db
        .update(schema.chatGenerations)
        .set(
          field === 'lease'
            ? { leaseUntil: new Date(0) }
            : { deadline: new Date(0) },
        )
        .where(eq(schema.chatGenerations.id, row.id));
      await repoB.maintain();
      const result = await repoB.get(session.sessionId, row.id);
      expect(result).toMatchObject({
        status: 'failed',
        text: '보존할 부분.',
        error: {
          code: field === 'lease' ? 'SERVER_INTERRUPTED' : 'GENERATION_TIMEOUT',
        },
      });
      expect(
        await repoA.publish(row.id, claimed.row.owner!, 'content', '늦은 결과'),
      ).toBe(false);
      expect(await repoA.claim(randomUUID())).toBeUndefined();
      expect(await db.select().from(schema.chatGenerationInputs)).toHaveLength(
        0,
      );
    },
  );

  it('expires events before SSE and retains an idempotency tombstone after snapshot expiry', async () => {
    const request = input();
    const { row } = await repoA.accept(session, request, []);
    await repoA.cancel(session.sessionId, row.id);
    await db
      .update(schema.chatGenerations)
      .set({ eventsExpireAt: new Date(0) })
      .where(eq(schema.chatGenerations.id, row.id));
    const expired = await appB.inject({
      method: 'GET',
      url: `${root}/${row.id}/events`,
      headers: auth,
    });
    expect(expired.statusCode).toBe(410);
    expect(expired.json().code).toBe('EVENTS_EXPIRED');
    expect((await snapshot(row.id)).status).toBe('cancelled');
    await db
      .update(schema.chatGenerations)
      .set({ expiresAt: new Date(0) })
      .where(eq(schema.chatGenerations.id, row.id));
    await repoB.maintain();
    await expect(repoA.accept(session, request, [])).rejects.toMatchObject({
      status: 410,
    });
    expect(await db.select().from(schema.chatGenerations)).toHaveLength(1);
  });

  it('isolates conversation context, legacy context, retries, images and regeneration within one session', async () => {
    await db
      .update(schema.widgetKeys)
      .set({ questionLimit: null, questionLimitWindowSeconds: null });
    const chat = appA.get(ChatService);
    const a = randomUUID(),
      b = randomUUID();
    const completed = async (
      body: ReturnType<typeof payload> & { conversationId?: string },
    ) => {
      const response = await post(body);
      expect(response.statusCode).toBe(202);
      return until(
        () => snapshot(response.json().generationId),
        (s) => s.status === 'completed',
      );
    };
    const legacy = await completed(payload());
    const request = { ...payload(), conversationId: a };
    const first = await completed(request);
    expect(producer.mock.calls.at(-1)?.[2].conversationId).toBe(a);
    const second = await completed({ ...payload(), conversationId: b });
    const ids = (
      rows: Awaited<ReturnType<ChatService['getMessagesForContext']>>,
    ) => rows.map((m) => m.id).sort();
    expect(
      ids(await chat.getMessagesForContext(session.sessionId, undefined, a)),
    ).toEqual([first.userMessageId, first.answerMessageId].sort());
    expect(
      ids(await chat.getMessagesForContext(session.sessionId, undefined, b)),
    ).toEqual([second.userMessageId, second.answerMessageId].sort());
    expect(ids(await chat.getMessagesForContext(session.sessionId))).toEqual(
      [legacy.userMessageId, legacy.answerMessageId].sort(),
    );
    expect(
      await chat.getMessagesForContext(
        session.sessionId,
        undefined,
        randomUUID(),
      ),
    ).toEqual([]);
    expect(
      await chat.getMessagesForContext(randomUUID(), undefined, a),
    ).toEqual([]);
    expect((await post(request)).statusCode).toBe(200);
    expect((await post({ ...request, conversationId: b })).statusCode).toBe(
      409,
    );

    // Image path receives exactly A's prior turns, despite B and legacy turns in the session.
    const imageId = randomUUID();
    const response = await appA.inject({
      method: 'POST',
      url: root,
      ...form(
        { ...payload(), conversationId: a, images: [{ id: imageId }] },
        imageId,
      ),
    });
    expect(response.statusCode).toBe(202);
    await until(
      () => snapshot(response.json().generationId),
      (s) => s.status === 'completed',
    );
    expect(imageProducer.mock.calls[0][1]).toMatchObject({
      localConversationId: a,
    });
    expect(
      imageProducer.mock.calls[0][1].history
        .map((m: { id: string }) => m.id)
        .sort(),
    ).toEqual([first.userMessageId, first.answerMessageId].sort());
    expect(
      await chat.getMessagesForContext(session.sessionId, undefined, a),
    ).toHaveLength(4);

    await chat.upsertMessageFeedback(session.sessionId, first.answerMessageId, {
      rating: 'BAD' as never,
    });
    const retry = {
      clientRequestId: randomUUID(),
      kind: 'regenerate',
      originalAnswerMessageId: first.answerMessageId,
    };
    // Both legacy text/image callers omit the scope. Reject before consuming
    // regeneration, so the scoped generation API can still accept this answer.
    await expect(
      chat.getAnswerRegenerationTarget(
        session.sessionId,
        first.answerMessageId,
      ),
    ).rejects.toThrow('Original conversation does not match');
    expect((await post({ ...retry, conversationId: b })).statusCode).toBe(400);
    expect((await post(retry)).statusCode).toBe(400);
    const regenerated = await post({ ...retry, conversationId: a });
    expect(regenerated.statusCode).toBe(202);
    await until(
      () => snapshot(regenerated.json().generationId),
      (s) => s.status === 'completed',
    );
    expect(producer.mock.calls.at(-1)?.[2].conversationId).toBe(a);
    expect(
      await chat.getMessagesForContext(
        session.sessionId,
        producer.mock.calls.at(-1)?.[2].historyBefore,
        a,
      ),
    ).toEqual([]);
  });

  it('applies the context limit after filtering the conversation', async () => {
    const a = randomUUID(),
      b = randomUUID();
    const base = Date.now() - 60000;
    await db.insert(schema.messages).values(
      Array.from({ length: 16 }, (_, i) => ({
        sessionId: session.sessionId,
        role: 'assistant' as const,
        content: String(i),
        metadata: { conversationId: i < 8 ? a : b },
        createdAt: new Date(base + i * 1000),
      })),
    );
    const rows = await appA
      .get(ChatService)
      .getMessagesForContext(session.sessionId, undefined, a);
    expect(rows.map((m) => m.content)).toEqual(['7', '6', '5', '4', '3']);
  });

  it('persists verified image input before 202 and recovers without upload; different bytes conflict', async () => {
    const id = randomUUID(),
      body = { ...payload(), images: [{ id }] };
    const response = await appA.inject({
      method: 'POST',
      url: root,
      ...form(body, id),
    });
    expect(response.statusCode).toBe(202);
    const result = await until(
      () => snapshot(response.json().generationId, appB),
      (s) => terminal(s.status),
    );
    expect(result.status).toBe('completed');
    expect(imageProducer).toHaveBeenCalledTimes(1);
    expect(
      (await appB.inject({ method: 'POST', url: root, ...form(body, id) }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await appB.inject({
          method: 'POST',
          url: root,
          ...form(body, id, Buffer.concat([png, Buffer.from('changed')])),
        })
      ).statusCode,
    ).toBe(409);
    expect(await db.select().from(schema.chatGenerationInputs)).toHaveLength(0);
  });

  it('does not accept an interrupted image upload and permits retry with the same request ID', async () => {
    const id = randomUUID(),
      body = { ...payload(), images: [{ id }] };
    const upload = form(body, id);
    await new Promise<void>((resolve) => {
      const request = httpRequest(awaitUrl(appA) + root, {
        method: 'POST',
        headers: upload.headers,
      });
      request.on('error', () => resolve());
      request.write(upload.payload.subarray(0, upload.payload.length - 40));
      setTimeout(() => {
        request.destroy();
        resolve();
      }, 20);
    });
    await delay(30);
    expect(
      (
        await appB.inject({
          method: 'GET',
          url: root + '/by-request/' + body.clientRequestId,
          headers: auth,
        })
      ).statusCode,
    ).toBe(404);
    const retried = await appB.inject({ method: 'POST', url: root, ...upload });
    expect(retried.statusCode).toBe(202);
    await until(
      () => snapshot(retried.json().generationId),
      (s) => terminal(s.status),
    );
  });

  it('claims BAD regeneration once without storing another question, and preserves the original on failure', async () => {
    const first = await post(payload());
    const original = await until(
      () => snapshot(first.json().generationId),
      (s) => s.status === 'completed',
    );
    await appA
      .get(ChatService)
      .upsertMessageFeedback(session.sessionId, original.answerMessageId, {
        rating: 'BAD' as never,
      });
    producer.mockImplementation(async () => ({
      stream: Readable.from([tokenChunk('부분 재생성.')]),
      resources: [],
      sources: [],
      pageImages: [],
      referencedDocumentCount: 0,
      steps: [],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }));
    const body = {
      clientRequestId: randomUUID(),
      kind: 'regenerate',
      originalAnswerMessageId: original.answerMessageId,
    };
    const responses = await Promise.all([post(body, appA), post(body, appB)]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 202]);
    const regenerated = await until(
      () => snapshot(responses[0].json().generationId),
      (s) => terminal(s.status),
    );
    expect(regenerated).toMatchObject({
      status: 'failed',
      error: { code: 'PROVIDER_ERROR' },
      userMessageId: original.userMessageId,
    });
    const messages = await db.select().from(schema.messages);
    expect(messages.filter((m) => m.role === 'user')).toHaveLength(1);
    expect(
      messages.find((m) => m.id === original.answerMessageId)?.content,
    ).toBe(original.text);
    expect(
      (await post({ ...body, clientRequestId: randomUUID() })).statusCode,
    ).toBe(400);
  });

  it('validates original image IDs before consuming regeneration and reconnects without another upload', async () => {
    const id = randomUUID();
    const first = await appA.inject({
      method: 'POST',
      url: root,
      ...form({ ...payload(), images: [{ id }] }, id),
    });
    const original = await until(
      () => snapshot(first.json().generationId),
      (value) => value.status === 'completed',
    );
    await appA
      .get(ChatService)
      .upsertMessageFeedback(session.sessionId, original.answerMessageId, {
        rating: 'BAD' as never,
      });
    const request = {
      clientRequestId: randomUUID(),
      kind: 'regenerate',
      originalAnswerMessageId: original.answerMessageId,
    };
    expect((await post(request)).statusCode).toBe(400);
    const regenerated = await appA.inject({
      method: 'POST',
      url: root,
      ...form({ ...request, images: [{ id }] }, id),
    });
    expect(regenerated.statusCode).toBe(202);
    const recovered = await until(
      () => snapshot(regenerated.json().generationId, appB),
      (value) => value.status === 'completed',
    );
    expect(recovered.userMessageId).toBe(original.userMessageId);
    expect(imageProducer).toHaveBeenCalledTimes(2);
    expect(
      await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.role, 'user')),
    ).toHaveLength(1);
  });

  it('validates cursors, separates subscription limits, and exposes Retry-After on generation contention', async () => {
    const { row } = await repoA.accept(session, input(), []);
    expect(
      (
        await appB.inject({
          method: 'GET',
          url: `${root}/${row.id}/events?after=1`,
          headers: { ...auth, 'last-event-id': '2' },
        })
      ).statusCode,
    ).toBe(400);
    const busy = await post(payload());
    expect(busy.statusCode).toBe(429);
    expect(busy.headers['retry-after']).toBe('1');
    const controllers = [new AbortController(), new AbortController()];
    const streams = await Promise.all(
      controllers.map((c) =>
        fetch(awaitUrl(appB) + `${root}/${row.id}/events`, {
          headers: auth,
          signal: c.signal,
        }),
      ),
    );
    expect(streams.map((s) => s.status)).toEqual([200, 200]);
    controllers.forEach((c) => c.abort());
    await repoA.cancel(session.sessionId, row.id);
  });

  it('delivers checked content in order and reports persistence-to-receive latency', async () => {
    const { row } = await repoA.accept(session, input(), []);
    const claimed = (await repoA.claim(randomUUID()))!;
    const response = await fetch(
      (await appB.getUrl()) + `${root}/${row.id}/events?after=2`,
      { headers: auth },
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const sent = new Map<string, number>();
    const latencies: number[] = [];
    const expected = Array.from({ length: 30 }, (_, i) => `문장${i}.`);
    const received: string[] = [];
    let completed = false;
    const consuming = (async () => {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const event = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = event
            .split('\n')
            .find((line) => line.startsWith('data: '));
          if (event.includes('event: completed')) completed = true;
          if (event.includes('event: content') && data) {
            const delta = JSON.parse(data.slice(6)).delta;
            received.push(delta);
            latencies.push(performance.now() - sent.get(delta)!);
          }
        }
      }
    })();
    for (const delta of expected) {
      sent.set(delta, performance.now());
      await repoA.publish(row.id, claimed.row.owner!, 'content', delta);
      await delay(35);
    }
    await repoA.complete(row.id, claimed.row.owner!, {}, 0);
    await consuming;
    expect(received).toEqual(expected);
    expect(completed).toBe(true);
    expect(
      latencies.every((value) => Number.isFinite(value) && value >= 0),
    ).toBe(true);
    const p95 = latencies.sort((a, b) => a - b)[28];
    console.log(
      `Generation safe-content-to-browser-read p95: ${p95.toFixed(1)}ms (n=30, local PostgreSQL + HTTP)`,
    );
    // Shared CI runner CPU/DB scheduling is not a controlled latency benchmark.
    // Always check delivery above; opt into the 100ms budget on a stable runner.
    if (process.env.GENERATION_ASSERT_LATENCY === 'true') {
      expect(p95).toBeLessThanOrEqual(100);
    }
  });
  it('drains an in-flight generation before graceful shutdown completes', async () => {
    const slow = new PassThrough();
    producer.mockImplementation(async () => ({
      stream: slow,
      resources: [],
      sources: [],
      pageImages: [],
      referencedDocumentCount: 0,
      steps: [],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }));
    const created = await post(payload());
    const id = created.json().generationId;
    await until(
      () => snapshot(id),
      (value) => value.status === 'running',
    );
    let drained = false;
    const worker = appA.get(GenerationWorker);
    const drain = worker.beforeApplicationShutdown().then(() => {
      drained = true;
    });
    await delay(20);
    expect(worker.isDraining).toBe(true);
    expect(drained).toBe(false);
    slow.end(tokenChunk('종료 전 완료.') + done);
    await drain;
    expect((await snapshot(id)).status).toBe('completed');
  });
});
function awaitUrl(app: NestFastifyApplication): string {
  const address = app.getHttpServer().address();
  return `http://127.0.0.1:${address.port}`;
}
