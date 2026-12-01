import {
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, asc, eq, gt, inArray, lte, or, sql } from 'drizzle-orm';
import {
  DB_CONNECTION,
  type Database,
  chatGenerations as jobs,
  chatGenerationEvents as events,
  chatGenerationInputs as inputs,
  sessions,
} from '../../db';
import { ChatService } from '../services/chat.service';
import { UsageService } from '../../usage/usage.service';
import { MessageRole } from '../../common/dto/chat-message-input.dto';
import type { SessionPayload } from '../../auth/decorators/current-session.decorator';
import type { NormalizedPlatformImage } from '../../platform-chat/platform-image.service';
import type { AgentStep } from '../agent/agent.types';
import { AnswerOutputFilter } from '../safety/answer-output';
import { generationFingerprint } from './generation-input';
import {
  terminal,
  type GenerationInput,
  type GenerationSnapshot,
  type GenerationEventType,
  type GenerationError,
  type GenerationSource,
} from './generation.types';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
export type GenerationRow = typeof jobs.$inferSelect;
const active = ['queued', 'running', 'cancelling'] as const;
class GenerationExpiredError extends Error {
  constructor(readonly reason: GenerationError) {
    super(reason.code);
  }
}
export function generationHttpError(
  status: number,
  code: string,
  message: string,
  extra = {},
) {
  return new HttpException(
    { statusCode: status, code, message, ...extra },
    status,
  );
}

@Injectable()
export class GenerationRepository {
  constructor(
    @Inject(DB_CONNECTION) private readonly db: Database,
    private readonly chat: ChatService,
    private readonly usage: UsageService,
    private readonly config: ConfigService,
  ) {}

  snapshot(row: GenerationRow): GenerationSnapshot {
    return {
      generationId: row.id,
      clientRequestId: row.clientRequestId,
      kind: row.kind,
      originalAnswerMessageId: row.originalAnswerMessageId,
      status: row.status,
      userMessageId: row.userMessageId,
      answerMessageId: row.answerMessageId,
      text: row.text,
      sources: row.sources,
      steps: row.steps,
      lastEventId: row.lastEventId,
      error: row.error,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      finishedAt: row.finishedAt,
      expiresAt: row.expiresAt,
    };
  }
  private assertRecoverable(row: GenerationRow) {
    if (row.expiresAt && row.expiresAt.getTime() <= Date.now())
      throw generationHttpError(
        410,
        'GENERATION_EXPIRED',
        '답변 복구 기간이 만료되었습니다.',
        {
          userMessageId: row.userMessageId,
          answerMessageId: row.answerMessageId,
        },
      );
  }
  async get(
    sessionId: string,
    id: string,
    byRequest = false,
  ): Promise<GenerationRow> {
    const [row] = await this.db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.sessionId, sessionId),
          eq(byRequest ? jobs.clientRequestId : jobs.id, id),
        ),
      )
      .limit(1);
    if (!row) throw new NotFoundException('Generation not found');
    this.assertRecoverable(row);
    return row;
  }
  /** Fast retry path runs before normalization, admission and question quota checks. */
  async duplicate(
    sessionId: string,
    input: GenerationInput,
  ): Promise<GenerationRow | undefined> {
    const [row] = await this.db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.sessionId, sessionId),
          eq(jobs.clientRequestId, input.clientRequestId),
        ),
      )
      .limit(1);
    if (row) this.assertDuplicate(row, input);
    return row;
  }
  private assertDuplicate(row: GenerationRow, input: GenerationInput) {
    if (row.fingerprint !== generationFingerprint(input))
      throw generationHttpError(
        409,
        'IDEMPOTENCY_CONFLICT',
        '동일한 요청 ID에 다른 입력을 사용할 수 없습니다.',
      );
    this.assertRecoverable(row);
  }
  async accept(
    session: SessionPayload,
    input: GenerationInput,
    images: NormalizedPlatformImage[],
  ) {
    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`generation:${session.sessionId}`}, 0))`,
      );
      const [existing] = await tx
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.sessionId, session.sessionId),
            eq(jobs.clientRequestId, input.clientRequestId),
          ),
        );
      if (existing) {
        this.assertDuplicate(existing, input);
        return { row: existing, created: false };
      }
      const [busy] = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            eq(jobs.sessionId, session.sessionId),
            inArray(jobs.status, [...active]),
          ),
        )
        .limit(1);
      if (busy)
        throw generationHttpError(
          429,
          'GENERATION_BUSY',
          '진행 중인 답변을 기다려 주세요.',
          { retryAfterSeconds: 1 },
        );
      let question = input.question;
      let historyBefore: Date;
      let userMessageId: string;
      if (input.kind === 'regenerate') {
        const target = await this.chat.getAnswerRegenerationTarget(
          session.sessionId,
          input.originalAnswerMessageId!,
          (metadata) => {
            if (
              (metadata?.conversationId ?? undefined) !== input.conversationId
            )
              throw new BadRequestException(
                'Original conversation does not match',
              );
            const platform = metadata?.platform as
              | {
                  localConversationId?: string;
                  images?: Array<{ id: string; messageId?: string }>;
                }
              | undefined;
            const expected = (platform?.images ?? [])
              .filter((i) => !i.messageId)
              .map((i) => i.id.toLowerCase())
              .sort();
            if (
              (expected.length &&
                platform?.localConversationId !==
                  (input.conversationId ?? session.sessionId)) ||
              JSON.stringify(expected) !==
                JSON.stringify(input.images.map((i) => i.id))
            )
              throw new BadRequestException(
                'Reattach the original question images for regeneration',
              );
          },
          tx,
        );
        const platform = target.userMetadata?.platform as
          | { question?: string }
          | undefined;
        question = platform?.question ?? target.question;
        historyBefore = target.historyBefore;
        userMessageId = target.userMessageId;
      } else {
        const user = await this.chat.createMessage(
          session.sessionId,
          {
            role: MessageRole.USER,
            content: question || '[이미지 첨부]',
            metadata: {
              ...(input.conversationId
                ? { conversationId: input.conversationId }
                : {}),
              ...(images.length
                ? {
                    platform: {
                      localConversationId:
                        input.conversationId ?? session.sessionId,
                      question,
                      images: images.map(({ id, width, height, size }) => ({
                        id,
                        width,
                        height,
                        size,
                      })),
                    },
                  }
                : {}),
            },
          },
          tx,
        );
        historyBefore = user.createdAt;
        userMessageId = user.id;
      }
      const timeout = this.config.get<number>('GENERATION_TIMEOUT_MS', 300000);
      const [row] = await tx
        .insert(jobs)
        .values({
          sessionId: session.sessionId,
          clientRequestId: input.clientRequestId,
          fingerprint: generationFingerprint(input),
          kind: input.kind,
          originalAnswerMessageId: input.originalAnswerMessageId,
          userMessageId,
          deadline: new Date(Date.now() + Number(timeout)),
        })
        .returning();
      await tx.insert(inputs).values({
        generationId: row.id,
        work: {
          ...(input.conversationId
            ? { conversationId: input.conversationId }
            : {}),
          question,
          historyBefore: historyBefore.toISOString(),
          images,
        },
      });
      const queued = await this.event(
        tx,
        row,
        'status',
        { status: 'queued' },
        {},
      );
      return { row: queued, created: true };
    });
  }
  /** The snapshot update and its corresponding event always commit together. */
  private async event(
    tx: Tx,
    row: GenerationRow,
    type: GenerationEventType,
    data: Record<string, unknown>,
    patch: Partial<typeof jobs.$inferInsert>,
  ): Promise<GenerationRow> {
    const eventId = row.lastEventId + 1;
    await tx.insert(events).values({
      generationId: row.id,
      eventId,
      type,
      data: { generationId: row.id, ...data },
    });
    const [updated] = await tx
      .update(jobs)
      .set({ ...patch, lastEventId: eventId, updatedAt: new Date() })
      .where(eq(jobs.id, row.id))
      .returning();
    return updated;
  }
  private async locked(tx: Tx, id: string) {
    const [row] = await tx
      .select()
      .from(jobs)
      .where(eq(jobs.id, id))
      .for('update');
    return row;
  }
  async claim(owner: string) {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(jobs)
        .where(and(eq(jobs.status, 'queued'), gt(jobs.deadline, sql`now()`)))
        .orderBy(asc(jobs.createdAt))
        .limit(1)
        .for('update', { skipLocked: true });
      if (!row) return undefined;
      const running = await this.event(
        tx,
        row,
        'status',
        { status: 'running' },
        { status: 'running', owner, leaseUntil: new Date(Date.now() + 30000) },
      );
      const [input] = await tx
        .select()
        .from(inputs)
        .where(eq(inputs.generationId, row.id));
      const [session] = await tx
        .select({ widgetKeyId: sessions.widgetKeyId })
        .from(sessions)
        .where(eq(sessions.id, row.sessionId));
      return {
        row: running,
        work: input.work,
        widgetKeyId: session.widgetKeyId,
      };
    });
  }
  async heartbeat(
    id: string,
    owner: string,
  ): Promise<GenerationRow | undefined> {
    const [row] = await this.db
      .update(jobs)
      .set({ leaseUntil: new Date(Date.now() + 30000) })
      .where(
        and(
          eq(jobs.id, id),
          eq(jobs.owner, owner),
          inArray(jobs.status, ['running', 'cancelling']),
          gt(jobs.leaseUntil, sql`now()`),
        ),
      )
      .returning();
    return row;
  }
  async publish(
    id: string,
    owner: string,
    type: 'content' | 'step' | 'sources',
    value: string | AgentStep | GenerationSource[],
  ) {
    return this.db.transaction(async (tx) => {
      const row = await this.locked(tx, id);
      if (
        !row ||
        row.owner !== owner ||
        row.status !== 'running' ||
        row.deadline.getTime() <= Date.now() ||
        (row.leaseUntil?.getTime() ?? 0) <= Date.now()
      )
        return false;
      if (type === 'content') {
        await this.event(
          tx,
          row,
          type,
          { delta: value },
          { text: row.text + (value as string) },
        );
      } else if (type === 'sources') {
        await this.event(
          tx,
          row,
          type,
          { sources: value },
          { sources: value as GenerationSource[] },
        );
      } else {
        const raw = value as AgentStep;
        const step = {
          ...raw,
          label: new AnswerOutputFilter().push(raw.label, true),
          ...(raw.thought
            ? { thought: new AnswerOutputFilter().push(raw.thought, true) }
            : {}),
        };
        const steps = row.steps.filter((s) => s.id !== step.id).concat(step);
        await this.event(tx, row, type, { step }, { steps });
      }
      return true;
    });
  }
  private async finish(
    tx: Tx,
    row: GenerationRow,
    status: 'completed' | 'failed' | 'cancelled',
    error: GenerationError | null = null,
    answerMessageId = row.answerMessageId,
  ) {
    const now = Date.now();
    const retention = Number(
      this.config.get('GENERATION_RETENTION_MS', 86400000),
    );
    const eventRetention = Math.min(
      retention,
      Number(this.config.get('GENERATION_EVENT_RETENTION_MS', 86400000)),
    );
    const updated = await this.event(
      tx,
      row,
      status,
      status === 'failed'
        ? { error, code: error?.code, message: error?.message }
        : status === 'completed'
          ? { answerMessageId }
          : {},
      {
        status,
        error,
        answerMessageId,
        finishedAt: new Date(now),
        expiresAt: new Date(now + retention),
        eventsExpireAt: new Date(now + eventRetention),
        leaseUntil: null,
      },
    );
    await tx.delete(inputs).where(eq(inputs.generationId, row.id));
    return updated;
  }
  async cancel(sessionId: string, id: string) {
    return this.db.transaction(async (tx) => {
      const row = await this.locked(tx, id);
      if (!row || row.sessionId !== sessionId)
        throw new NotFoundException('Generation not found');
      this.assertRecoverable(row);
      if (terminal(row.status) || row.status === 'cancelling') return row;
      if (row.status === 'queued') return this.finish(tx, row, 'cancelled');
      return this.event(
        tx,
        row,
        'status',
        { status: 'cancelling' },
        { status: 'cancelling' },
      );
    });
  }
  async complete(
    id: string,
    owner: string,
    metadata: Record<string, unknown>,
    totalTokens: number,
  ) {
    return this.db.transaction(async (tx) => {
      const row = await this.locked(tx, id);
      if (!row || terminal(row.status) || row.owner !== owner) return;
      await this.usage.recordUsage(row.sessionId, { totalTokens }, tx);
      if (row.status === 'cancelling') return this.finish(tx, row, 'cancelled');
      const expired = this.executionError(row);
      if (expired) return this.finish(tx, row, 'failed', expired);
      try {
        // Roll back the answer and answer count, but retain observed token usage.
        return await tx.transaction(async (savepoint) => {
          const answer = await this.chat.createMessage(
            row.sessionId,
            {
              role: MessageRole.ASSISTANT,
              content: row.text,
              metadata: {
                ...metadata,
                generationId: row.id,
                userMessageId: row.userMessageId,
                generationSources: row.sources,
                steps: row.steps,
                ...(row.originalAnswerMessageId
                  ? {
                      regeneratedFromMessageId: row.originalAnswerMessageId,
                      regeneratedFromFeedback: 'BAD',
                    }
                  : {}),
              },
            },
            savepoint,
          );
          const expired = this.executionError(row);
          if (expired) throw new GenerationExpiredError(expired);
          return this.finish(savepoint, row, 'completed', null, answer.id);
        });
      } catch (error) {
        if (!(error instanceof GenerationExpiredError)) throw error;
        return this.finish(tx, row, 'failed', error.reason);
      }
    });
  }
  private executionError(row: GenerationRow): GenerationError | null {
    const now = Date.now();
    if (row.leaseUntil && row.leaseUntil.getTime() <= now)
      return {
        code: 'SERVER_INTERRUPTED',
        message: '서버에서 답변 생성이 중단되었습니다.',
      };
    if (row.deadline.getTime() <= now)
      return {
        code: 'GENERATION_TIMEOUT',
        message: '답변 생성 제한 시간을 초과했습니다.',
      };
    return null;
  }
  async fail(
    id: string,
    owner: string,
    error: GenerationError,
    totalTokens = 0,
  ) {
    return this.db.transaction(async (tx) => {
      const row = await this.locked(tx, id);
      if (!row || terminal(row.status) || row.owner !== owner) return;
      await this.usage.recordUsage(row.sessionId, { totalTokens }, tx);
      error = this.executionError(row) ?? error;
      return this.finish(
        tx,
        row,
        row.status === 'cancelling' ? 'cancelled' : 'failed',
        row.status === 'cancelling' ? null : error,
      );
    });
  }
  /** Never re-run a claimed job: a dead owner's stream cannot be resumed safely. */
  async maintain() {
    await this.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(jobs)
        .where(
          and(
            inArray(jobs.status, [...active]),
            or(
              lte(jobs.deadline, sql`now()`),
              lte(jobs.leaseUntil, sql`now()`),
            ),
          ),
        )
        .limit(32)
        .for('update', { skipLocked: true });
      for (const row of rows) {
        const interrupted =
          row.leaseUntil && row.leaseUntil.getTime() <= Date.now();
        await this.finish(
          tx,
          row,
          row.status === 'cancelling' ? 'cancelled' : 'failed',
          row.status === 'cancelling'
            ? null
            : interrupted
              ? {
                  code: 'SERVER_INTERRUPTED',
                  message: '서버에서 답변 생성이 중단되었습니다.',
                }
              : {
                  code: 'GENERATION_TIMEOUT',
                  message: '답변 생성 제한 시간을 초과했습니다.',
                },
        );
      }
    });
    // Bounded cleanup preserves the unique request tombstone (and message IDs).
    await this.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(jobs)
        .where(
          or(
            and(
              eq(jobs.eventsPurged, false),
              lte(jobs.eventsExpireAt, sql`now()`),
            ),
            and(eq(jobs.purged, false), lte(jobs.expiresAt, sql`now()`)),
          ),
        )
        .limit(32)
        .for('update', { skipLocked: true });
      for (const row of rows) {
        await tx.delete(events).where(eq(events.generationId, row.id));
        await tx
          .update(jobs)
          .set({ eventsPurged: true })
          .where(eq(jobs.id, row.id));
        if (row.expiresAt && row.expiresAt.getTime() <= Date.now())
          await tx
            .update(jobs)
            .set({ text: '', sources: [], steps: [], purged: true })
            .where(eq(jobs.id, row.id));
      }
    });
  }
  async replay(sessionId: string, id: string, after: number) {
    const batch = this.db
      .select({ eventId: events.eventId, type: events.type, data: events.data })
      .from(events)
      .where(
        and(
          eq(events.generationId, jobs.id),
          // Cursors accept safe JS integers, including values beyond int4.
          // Cast the parameter so HTTP validation can reject an ahead cursor.
          gt(events.eventId, sql`${after}::bigint`),
          lte(events.eventId, jobs.lastEventId),
        ),
      )
      .orderBy(asc(events.eventId))
      .limit(64)
      .as('batch');
    // One statement sees the same MVCC snapshot for metadata and events, even
    // during publish/cleanup. No row lock competes with the generation writer.
    // LEFT JOIN preserves metadata when caught up, expired, or ahead of the cursor.
    const rows = await this.db
      .select({
        row: {
          status: jobs.status,
          lastEventId: jobs.lastEventId,
          eventsPurged: jobs.eventsPurged,
          eventsExpireAt: jobs.eventsExpireAt,
        },
        event: { eventId: batch.eventId, type: batch.type, data: batch.data },
      })
      .from(jobs)
      .leftJoinLateral(batch, sql`true`)
      .where(and(eq(jobs.id, id), eq(jobs.sessionId, sessionId)))
      .orderBy(asc(batch.eventId));
    const row = rows[0]?.row;
    if (!row) throw new NotFoundException('Generation not found');
    if (
      row.eventsPurged ||
      (row.eventsExpireAt && row.eventsExpireAt.getTime() <= Date.now())
    )
      throw generationHttpError(
        410,
        'EVENTS_EXPIRED',
        '이벤트 보관 기간이 만료되었습니다.',
      );
    if (after > row.lastEventId)
      throw new BadRequestException('Event cursor is ahead of the generation');
    return { row, events: rows.flatMap(({ event }) => (event ? [event] : [])) };
  }
}
