import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Readable } from 'node:stream';
import { of, throwError } from 'rxjs';
import { FallbackLlmClient } from './fallback-llm.client';
import { LetsurLlmService } from './letsur-llm.service';
import { OpenRouterLlmService } from './open-router-llm.service';
import { GistScopePolicy } from '../safety/gist-scope.policy';
import type { LlmRequestMessage, LlmTool } from '../types/llm.types';

const messages: LlmRequestMessage[] = [
  { role: 'user', content: '안녕하세요.' },
];
const response = {
  model: 'openrouter-light',
  choices: [{ message: { content: '{"allowed":true,"reason":"gist"}' } }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};
const providerError = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status } });

function setup() {
  const config = new ConfigService({
    LETSUR_AI_GATEWAY_API_KEY: 'letsur-test-key',
    LETSUR_AI_GATEWAY_BASE_URL: 'https://letsur.example/v1',
    // Shared primary IDs must not collapse light/heavy fallback routing.
    LETSUR_AI_GATEWAY_MODEL: 'shared-primary-model',
    OPEN_ROUTER_API_KEY: 'openrouter-test-key',
    OPEN_ROUTER_MODEL_LIGHT: 'openrouter-light',
    OPEN_ROUTER_MODEL_NORMAL: 'openrouter-normal',
    OPEN_ROUTER_MODEL_HEAVY: 'openrouter-heavy',
  });
  const post = jest.fn().mockReturnValue(of({ data: response }));
  const http = { post } as never;
  const client = new FallbackLlmClient(
    new LetsurLlmService(http, config),
    new OpenRouterLlmService(http, config),
  );
  return { client, post };
}

describe('Letsur to OpenRouter fallback', () => {
  it('does not replay a failed Responses search on a different provider', async () => {
    const { client, post } = setup();
    post.mockReturnValue(throwError(() => providerError(503)));
    await expect(
      client.searchWithWeb([{ role: 'user', content: '시설' }], 'gpt-5.4-mini'),
    ).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe('https://letsur.example/v1/responses');
  });
  it('keeps successful Letsur requests on Letsur', async () => {
    const { client, post } = setup();
    expect(await client.callLLM(messages)).toBe(response);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe(
      'https://letsur.example/v1/chat/completions',
    );
    expect(client.getModel('heavy')).toBe('shared-primary-model');
  });

  it.each([400, 401, 403, 429, 500, 503])(
    'retries HTTP %s once with the OpenRouter key, model and original options',
    async (status) => {
      const { client, post } = setup();
      post.mockReturnValueOnce(throwError(() => providerError(status)));
      const signal = new AbortController().signal;
      const tools: LlmTool[] = [
        {
          type: 'function',
          function: {
            name: 'search',
            description: 'search',
            parameters: { type: 'object' },
          },
        },
      ];
      await expect(
        client.callLLM(messages, client.getModel('light'), {
          modelType: 'light',
          temperature: 0,
          max_tokens: 1000,
          timeoutMs: 30000,
          signal,
          tools,
          tool_choice: 'auto',
          parallel_tool_calls: true,
        }),
      ).resolves.toBe(response);
      expect(post).toHaveBeenCalledTimes(2);
      expect(post.mock.calls[1]).toEqual([
        'https://openrouter.ai/api/v1/chat/completions',
        expect.objectContaining({
          model: 'openrouter-light',
          messages,
          temperature: 0,
          max_tokens: 1000,
          tools,
          tool_choice: 'auto',
          parallel_tool_calls: true,
        }),
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer openrouter-test-key',
          }),
          timeout: 30000,
          signal,
        }),
      ]);
      expect(post.mock.calls[1][1]).not.toHaveProperty('modelType');
    },
  );

  it.each(['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET'])(
    'falls back after a %s transport error',
    async (code) => {
      const { client, post } = setup();
      post.mockReturnValueOnce(
        throwError(() => Object.assign(new Error(code), { code })),
      );
      await expect(client.callLLM(messages)).resolves.toBe(response);
      expect(post.mock.calls[1][1].model).toBe('openrouter-normal');
    },
  );

  it('lets scope assessment succeed after the reported 429', async () => {
    const { client, post } = setup();
    post.mockReturnValueOnce(throwError(() => providerError(429)));
    const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    await expect(
      new GistScopePolicy(client).assess('안녕하세요.', [], usage),
    ).resolves.toEqual({ allowed: true, reason: 'gist' });
    expect(usage.total_tokens).toBe(15);
    expect(post.mock.calls[1][1].model).toBe('openrouter-light');
  });

  it('retries image and streaming requests with the heavy fallback model', async () => {
    const { client, post } = setup();
    const stream = Readable.from(['data: [DONE]\n\n']);
    post
      .mockReturnValueOnce(throwError(() => providerError(429)))
      .mockReturnValueOnce(of({ data: stream }));
    const imageMessages: LlmRequestMessage[] = [
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,AAAA' },
          },
        ],
      },
    ];
    const toolResults = [
      { tool_call_id: 'call-1', name: 'search', content: '학교 안내' },
    ];
    const signal = new AbortController().signal;
    await expect(
      client.generateFinalResponseStream(
        imageMessages,
        toolResults,
        client.getModel('heavy'),
        { modelType: 'heavy', signal, max_tokens: 8000 },
      ),
    ).resolves.toBe(stream);
    expect(post.mock.calls[1][1]).toMatchObject({
      model: 'openrouter-heavy',
      stream: true,
      max_tokens: 8000,
      messages: [...imageMessages, { role: 'tool', ...toolResults[0] }],
    });
    expect(post.mock.calls[1][2]).toMatchObject({
      responseType: 'stream',
      signal,
    });
  });

  it('does not start any request when already cancelled', async () => {
    const { client, post } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.callLLM(messages, undefined, { signal: controller.signal }),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('does not fall back if cancelled while Letsur is responding', async () => {
    const { client, post } = setup();
    const controller = new AbortController();
    post.mockImplementationOnce(() => {
      controller.abort();
      return throwError(() => providerError(429));
    });
    await expect(
      client.callLLM(messages, undefined, { signal: controller.signal }),
    ).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each(['completion', 'stream'])(
    'does not fall back on a wrapped cancellation (%s)',
    async (method) => {
      const { client, post } = setup();
      post.mockReturnValueOnce(
        throwError(() =>
          Object.assign(new Error('cancelled'), { code: 'ERR_CANCELED' }),
        ),
      );
      const promise =
        method === 'stream'
          ? client.generateFinalResponseStream(messages, [])
          : client.callLLM(messages);
      await expect(promise).rejects.toThrow();
      expect(post).toHaveBeenCalledTimes(1);
    },
  );

  it('propagates OpenRouter failures without retrying either provider again', async () => {
    const { client, post } = setup();
    post.mockReturnValue(throwError(() => providerError(429)));
    await expect(client.callLLM(messages)).rejects.toThrow('OpenRouter');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('does not replay a stream that fails after returning partial text', async () => {
    const { client, post } = setup();
    const stream = Readable.from(
      (async function* () {
        yield 'partial answer';
        throw new Error('stream failed');
      })(),
    );
    post.mockReturnValueOnce(of({ data: stream }));
    const result = await client.generateFinalResponseStream(messages, []);
    const chunks: string[] = [];
    await expect(
      (async () => {
        for await (const chunk of result) chunks.push(String(chunk));
      })(),
    ).rejects.toThrow('stream failed');
    expect(chunks).toEqual(['partial answer']);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('does not send Letsur-specific Google grounding requests to OpenRouter', async () => {
    const { client, post } = setup();
    post.mockReturnValueOnce(throwError(() => providerError(429)));
    await expect(
      client.searchWithGoogle(messages as never, 'gemini-search'),
    ).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('provider timing diagnostics', () => {
  it('correlates a timed-out primary and successful fallback without prompt data', async () => {
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    try {
      const { client, post } = setup();
      post.mockReturnValueOnce(
        throwError(() =>
          Object.assign(new Error('deadline'), { code: 'ECONNABORTED' }),
        ),
      );
      await client.callLLM(messages, client.getModel('normal'), {
        modelType: 'normal',
        timeoutMs: 30000,
        trace: { runId: 'run-1', stage: 'research-decision', round: 3 },
      });
      const records = log.mock.calls
        .map(([value]) => {
          try {
            return JSON.parse(String(value));
          } catch {
            return {};
          }
        })
        .filter((record) => record.event === 'llm-attempt');
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({
        provider: 'letsur',
        outcome: 'timeout',
        fallback: false,
        timeoutMs: 30000,
        runId: 'run-1',
        round: 3,
      });
      expect(records[1]).toMatchObject({
        provider: 'openrouter',
        outcome: 'ok',
        fallback: true,
        timeoutMs: 30000,
        callId: records[0].callId,
      });
      expect(records.every((record) => record.elapsedMs >= 0)).toBe(true);
      expect(JSON.stringify(records)).not.toContain('안녕하세요');
      for (const call of post.mock.calls) {
        expect(call[2].timeout).toBe(30000);
        expect(call[1]).not.toHaveProperty('trace');
      }
    } finally {
      log.mockRestore();
    }
  });
});
