import { describe, expect, it, jest } from '@jest/globals';
import { of, throwError } from 'rxjs';
import { LetsurLlmService } from './letsur-llm.service';
import { parseGoogleSearchGrounding } from './base-openai-compatible.llm';
import type { LlmRequest, LlmTool } from '../types/llm.types';

function createService(overrides: Record<string, string> = {}) {
  const post = jest.fn(
    (_url: string, _body: LlmRequest, _options?: { signal?: AbortSignal }) =>
      of({ data: { id: 'r', model: 'm', choices: [] } }),
  );
  const config: Record<string, string> = {
    LETSUR_AI_GATEWAY_API_KEY: 'test-key',
    LETSUR_AI_GATEWAY_BASE_URL: 'https://gw.example.com/v1',
    ...overrides,
  };
  const configService = {
    get: jest.fn((key: string) => config[key]),
    getOrThrow: jest.fn((key: string) => config[key]),
  };
  const service = new LetsurLlmService(
    { post } as never,
    configService as never,
  );
  return { service, post };
}

const TOOL: LlmTool = {
  type: 'function',
  function: {
    name: 'search_documents',
    description: '문서 검색',
    parameters: { type: 'object' },
  },
};

describe('BaseOpenAiCompatibleLlm.callLLM', () => {
  it.each(['gpt-6.1-sol', 'openai/gpt-6.1-sol'])(
    'sets low for %s in normal and streamed calls',
    async (model) => {
      const { service, post } = createService();
      await service.callLLM([], model);
      await service.generateFinalResponseStream([], [], model);
      for (const [, body] of post.mock.calls)
        expect(body.reasoning_effort).toBe('low');
    },
  );
  it.each(['low', 'medium', 'high', 'provider-default'])(
    'supports effort rollback: %s',
    async (effort) => {
      const { service, post } = createService({
        CHAT_REASONING_EFFORT: effort,
      });
      await service.generateFinalResponseStream([], [], 'openai/gpt-6.1-sol');
      expect(post.mock.calls[0][1].reasoning_effort).toBe(
        effort === 'provider-default' ? undefined : effort,
      );
    },
  );
  it.each(['gpt-6-luna', 'gpt-5.4', 'gpt-4o', 'gemini-3.8-flash'])(
    'preserves other model defaults: %s',
    async (model) => {
      const { service, post } = createService({ CHAT_REASONING_EFFORT: 'low' });
      await service.callLLM([], model);
      expect(post.mock.calls[0][1]).not.toHaveProperty('reasoning_effort');
    },
  );
  it('sends images unchanged and uses reasoning-model completion parameters', async () => {
    const { service, post } = createService();
    const messages = [
      {
        role: 'user' as const,
        content: [
          { type: 'text' as const, text: '설명해줘' },
          {
            type: 'image_url' as const,
            image_url: { url: 'data:image/png;base64,AAAA' },
          },
        ],
      },
    ];
    await service.callLLM(messages, 'gpt-5.4', {
      max_tokens: 8000,
      temperature: 0,
    });
    expect(post.mock.calls[0][1]).toMatchObject({
      messages,
      max_completion_tokens: 8000,
    });
    expect(post.mock.calls[0][1]).not.toHaveProperty('temperature');
    expect(post.mock.calls[0][1]).not.toHaveProperty('max_tokens');
    await service.generateFinalResponseStream(messages, [], 'gpt-6.1-sol', {
      max_tokens: 8000,
    });
    expect(post.mock.calls[1][1]).toMatchObject({
      messages,
      max_completion_tokens: 8000,
      stream: true,
    });
  });
  it('redacts images from provider error responses before truncation', () => {
    const { service } = createService();
    const stringify = (
      service as unknown as { safeStringify(value: unknown): string }
    ).safeStringify.bind(service);
    expect(
      stringify({ message: 'data:image/png;base64,' + 'A'.repeat(4000) }),
    ).toContain('[image omitted]');
    expect(
      stringify({ message: 'data:image/png;base64,' + 'A'.repeat(4000) }),
    ).not.toContain('AAAA');
  });
  it('preserves the provider timeout cause for bounded retries', async () => {
    const { service, post } = createService();
    const timeout = Object.assign(new Error('timeout'), {
      code: 'ECONNABORTED',
    });
    post.mockReturnValueOnce(throwError(() => timeout));
    await expect(
      service.callLLM([{ role: 'user', content: '장학금 신청' }]),
    ).rejects.toMatchObject({ cause: timeout });
  });
  it('does not send tool fields for a plain completion', async () => {
    const { service, post } = createService();

    await service.callLLM([{ role: 'user', content: 'hi' }]);

    const body = post.mock.calls[0][1];
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('tool_choice');
  });

  it('sends tools with the requested tool choice', async () => {
    const { service, post } = createService();

    await service.callLLM([{ role: 'user', content: 'hi' }], 'model', {
      tools: [TOOL],
      tool_choice: 'auto',
      parallel_tool_calls: true,
    });

    expect(post.mock.calls[0][1]).toMatchObject({
      tools: [TOOL],
      tool_choice: 'auto',
      parallel_tool_calls: true,
    });
  });

  it('ignores tool choice when no tools are given', async () => {
    const { service, post } = createService();

    await service.callLLM([{ role: 'user', content: 'hi' }], 'model', {
      tools: [],
      tool_choice: 'required',
    });

    expect(post.mock.calls[0][1]).not.toHaveProperty('tool_choice');
  });
});

describe('BaseOpenAiCompatibleLlm.searchWithGoogle', () => {
  it('requests bounded Responses web search with citations, domain filters and cancellation', async () => {
    const { service, post } = createService();
    const controller = new AbortController();
    await service.searchWithWeb(
      [{ role: 'user', content: '시설 요금' }],
      'gpt-5.4-mini',
      {
        timeoutMs: 12000,
        signal: controller.signal,
        allowedDomains: ['gist.ac.kr'],
      },
    );
    expect(post).toHaveBeenCalledWith(
      'https://gw.example.com/v1/responses',
      expect.objectContaining({
        store: false,
        tool_choice: 'required',
        max_tool_calls: 3,
        tools: [
          { type: 'web_search', filters: { allowed_domains: ['gist.ac.kr'] } },
        ],
      }),
      expect.objectContaining({ timeout: 12000, signal: controller.signal }),
    );
  });
  it('forwards cancellation so abandoned web searches do not wait for the full timeout', async () => {
    const { service, post } = createService();
    const controller = new AbortController();
    await service.searchWithGoogle([], 'gemini-3.8-flash', {
      signal: controller.signal,
    });
    expect(post.mock.calls[0][2]?.signal).toBe(controller.signal);
  });
  it('turns on Google Search grounding and returns parsed grounding', async () => {
    const post = jest.fn((_url: string, _body: unknown) =>
      of({
        data: {
          choices: [{ message: { content: '통금은 없다.' } }],
          usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
          vertex_ai_grounding_metadata: [
            {
              webSearchQueries: ['GIST 통금'],
              groundingChunks: [
                { web: { uri: 'https://r/1', title: 'gist.ac.kr' } },
              ],
              groundingSupports: [
                {
                  segment: { text: '통금은 없다.' },
                  groundingChunkIndices: [0],
                },
              ],
            },
          ],
        },
      }),
    );
    const config: Record<string, string> = {
      LETSUR_AI_GATEWAY_API_KEY: 'k',
      LETSUR_AI_GATEWAY_BASE_URL: 'https://gw.example.com/v1',
    };
    const service = new LetsurLlmService(
      { post } as never,
      {
        get: (key: string) => config[key],
        getOrThrow: (key: string) => config[key],
      } as never,
    );

    const result = await service.searchWithGoogle(
      [{ role: 'user', content: 'GIST 통금' }],
      'gemini-2.5-flash',
    );

    expect(post.mock.calls[0][1]).toMatchObject({
      model: 'gemini-2.5-flash',
      tools: [{ googleSearch: {} }],
      temperature: 0,
    });
    expect(result).toEqual({
      content: '통금은 없다.',
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      grounding: {
        queries: ['GIST 통금'],
        chunks: [{ uri: 'https://r/1', title: 'gist.ac.kr' }],
        supports: [{ text: '통금은 없다.', chunkIndices: [0] }],
      },
    });
  });
});

describe('parseGoogleSearchGrounding', () => {
  it('returns null when the model did not search', () => {
    expect(parseGoogleSearchGrounding([])).toBeNull();
    expect(parseGoogleSearchGrounding(undefined)).toBeNull();
    expect(
      parseGoogleSearchGrounding([
        { webSearchQueries: [], groundingChunks: [], groundingSupports: [] },
      ]),
    ).toBeNull();
  });

  it('drops out-of-range chunk indices and blank segments, and keeps the entry point', () => {
    expect(
      parseGoogleSearchGrounding({
        groundingChunks: [{ web: { uri: 'u', title: 't' } }],
        groundingSupports: [
          { segment: { text: ' 근거 ' }, groundingChunkIndices: [0, 3, -1] },
          { segment: { text: '  ' }, groundingChunkIndices: [0] },
        ],
        searchEntryPoint: { renderedContent: '<div>chip</div>' },
      }),
    ).toEqual({
      queries: [],
      chunks: [{ uri: 'u', title: 't' }],
      supports: [{ text: '근거', chunkIndices: [0] }],
      searchEntryPointHtml: '<div>chip</div>',
    });
  });
});
