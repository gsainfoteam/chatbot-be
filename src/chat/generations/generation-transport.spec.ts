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
