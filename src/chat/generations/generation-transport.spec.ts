import { ConfigService } from '@nestjs/config';
import { PassThrough, Readable } from 'node:stream';
import { ChatStreamTransport } from '../services/chat-stream.transport';
import { AnswerOutputFilter } from '../safety/answer-output';
import { generationSources } from './generation-sources';
const token = (content: string, finish_reason?: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason }] })}\n\n`;

describe('durable generation provider consumption', () => {
  const transport = new ChatStreamTransport(new ConfigService());
  it('persists safe text immediately and decodes split UTF-8', async () => {
    const data = Buffer.from(token('안내입니다.') + 'data: [DONE]\n\n');
    const chunks = [...data].map((byte) => Buffer.from([byte]));
    const sink = jest.fn(async () => {});
    const result = await transport.consume(
      Readable.from(chunks),
      new AnswerOutputFilter(),
      sink,
      new AbortController().signal,
    );
    expect(sink).toHaveBeenCalledWith('안내입니다.');
    expect(result.accumulatedContent).toBe('안내입니다.');
  });
  it.each([
    token('부분 답변.'),
    token('부분 답변.', 'length') + 'data: [DONE]\n\n',
    'data: {bad-json}\n\n',
    'data: {"error":"provider"}\n\n',
  ])('never treats truncated/error streams as successful', async (data) => {
    await expect(
      transport.consume(
        Readable.from([data]),
        new AnswerOutputFilter(),
        async () => {},
        new AbortController().signal,
      ),
    ).rejects.toThrow();
  });
  it('persists a homepage URL split across provider events without sources', async () => {
    const answer =
      'GIST 도서관 공식 홈페이지 주소는 [도서관](https://library.gist.ac.kr/)입니다.';
    const sink = jest.fn(async (_text: string) => {});
    const result = await transport.consume(
      Readable.from([
        ...[...answer].map((character) => token(character)),
        'data: [DONE]\n\n',
      ]),
      new AnswerOutputFilter(),
      sink,
      new AbortController().signal,
    );
    expect(result.accumulatedContent).toBe(answer);
    expect(sink.mock.calls.map(([text]) => text).join('')).toBe(answer);
  });
  it('aborts a stalled provider independently of any subscriber', async () => {
    const stream = new PassThrough();
    const controller = new AbortController();
    const result = transport.consume(
      stream,
      new AnswerOutputFilter(),
      async () => {},
      controller.signal,
    );
    controller.abort();
    await expect(result).rejects.toThrow();
    expect(stream.destroyed).toBe(true);
  });
  it('awaits persistence and stops consuming when it fails', async () => {
    const stream = Readable.from([
      token('안내.') + token('다음.') + 'data: [DONE]\n\n',
    ]);
    const sink = jest.fn(async () => {
      throw new Error('database unavailable');
    });
    await expect(
      transport.consume(
        stream,
        new AnswerOutputFilter(),
        sink,
        new AbortController().signal,
      ),
    ).rejects.toThrow('database unavailable');
    expect(sink).toHaveBeenCalledTimes(1);
  });
  it('destroys a stream when the signal was aborted before consumption', async () => {
    const stream = new PassThrough();
    const controller = new AbortController();
    controller.abort();
    await expect(
      transport.consume(
        stream,
        new AnswerOutputFilter(),
        async () => {},
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(stream.destroyed).toBe(true);
  });
  it.each(['complete', 'partial', 'eof'])(
    'bounds oversized %s provider lines before publishing content',
    async (kind) => {
      const data = token('가'.repeat(400000));
      const chunks =
        kind === 'partial'
          ? [data.slice(0, -2), data.slice(-2)]
          : [kind === 'eof' ? data.trimEnd() : data];
      const sink = jest.fn(async () => {});
      await expect(
        transport.consume(
          Readable.from(chunks),
          new AnswerOutputFilter(),
          sink,
          new AbortController().signal,
        ),
      ).rejects.toThrow('Provider event too large');
      expect(sink).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])(
    'reports the latest usage exactly once, including incomplete streams (done=%s)',
    async (completed) => {
      const usage = {
        prompt_tokens: 60,
        completion_tokens: 40,
        total_tokens: 100,
      };
      const data =
        token('답변.') +
        'data: ' +
        JSON.stringify({ usage }) +
        '\n\n' +
        (completed ? 'data: [DONE]\n\n' : '');
      const observed = jest.fn();
      const result = transport.consume(
        Readable.from([data]),
        new AnswerOutputFilter(),
        async () => {},
        new AbortController().signal,
        undefined,
        observed,
      );
      if (completed) await expect(result).resolves.toMatchObject({ usage });
      else await expect(result).rejects.toThrow('Incomplete provider stream');
      expect(observed).toHaveBeenCalledTimes(1);
      expect(observed).toHaveBeenCalledWith(usage);
    },
  );
  it('keeps space and NBSP object keys distinct while filtering personal information', () => {
    const keys = ['안내 .pdf', '안내\u00a0.pdf'];
    const resources = [
      ...keys,
      '연락처 010-1234-5678.pdf',
      '연락처\u00a0０１０-１２３４-５６７８.pdf',
      '안내\u200b.pdf',
      '．．/안내.pdf',
    ].map((path) => ({
      path,
      formats: ['pdf'],
      url: encodeURIComponent(path),
    }));

    const sources = generationSources(resources, []);
    expect(sources.map(({ id, url }) => ({ id, url }))).toEqual(
      keys.map((key) => ({
        id: encodeURIComponent(key),
        url: '/api/v1/widget/messages/resources/' + encodeURIComponent(key),
      })),
    );
  });

  it('creates directly usable resource links and rejects traversal/external injection', () => {
    const result = generationSources(
      [
        { path: '안내', formats: ['pdf'], url: '%EC%95%88%EB%82%B4.pdf' },
        ...[
          '../secret',
          '%2e%2e/secret',
          '//evil.example',
          'https://evil.example',
          'x?secret',
          'x%00y',
        ].map((url) => ({ path: 'bad', formats: ['pdf'], url })),
      ],
      [],
    );
    expect(result).toEqual([
      {
        id: '%EC%95%88%EB%82%B4.pdf',
        kind: 'document',
        title: '안내',
        url: '/api/v1/widget/messages/resources/%EC%95%88%EB%82%B4.pdf',
      },
    ]);
  });
});
