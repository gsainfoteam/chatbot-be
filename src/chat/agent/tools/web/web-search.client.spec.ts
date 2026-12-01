import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { WebSearchClient } from './web-search.client';
import type { GroundedSearchResponse } from '../../../types/llm.types';
import type { LlmClient } from '../../../llm/llm-client.interface';

function create(
  config: Record<string, unknown>,
  response?: GroundedSearchResponse,
) {
  const llmClient = {
    searchWithWeb: jest.fn<LlmClient['searchWithWeb']>(
      async (): Promise<GroundedSearchResponse> =>
        response ?? { content: '', grounding: null },
    ),
    searchWithGoogle: jest.fn(
      async (): Promise<GroundedSearchResponse> =>
        response ?? { content: '', grounding: null },
    ),
  };
  const client = new WebSearchClient(
    llmClient as never,
    { get: (key: string) => config[key] } as never,
  );
  return { client, llmClient };
}

const usage = () => ({
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0,
});

describe('WebSearchClient', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('isEnabledFor', () => {
    it('is off unless WEB_SEARCH_ENABLED is true', () => {
      expect(
        create({ WEB_SEARCH_WIDGET_KEY_IDS: '*' }).client.isEnabledFor('w1'),
      ).toBe(false);
    });

    it('is on only for listed widgets, or all with *', () => {
      const listed = create({
        WEB_SEARCH_ENABLED: true,
        WEB_SEARCH_WIDGET_KEY_IDS: 'w1,w2',
      }).client;
      expect(listed.isEnabledFor('w2')).toBe(true);
      expect(listed.isEnabledFor('w3')).toBe(false);
      expect(
        create({
          WEB_SEARCH_ENABLED: 'true',
          WEB_SEARCH_WIDGET_KEY_IDS: '*',
        }).client.isEnabledFor('any'),
      ).toBe(true);
    });
  });

  it('calls the configured model with Google Search grounding', async () => {
    const { client, llmClient } = create({ WEB_SEARCH_MODEL: 'gemini-x' });

    await client.search('GIST 기숙사 외박', usage());

    const [messages, model, options] = llmClient.searchWithGoogle.mock
      .calls[0] as unknown as [
      Array<{ role: string; content: string }>,
      string,
      { timeoutMs: number },
    ];
    expect(model).toBe('gemini-x');
    expect(messages.at(-1)).toEqual({
      role: 'user',
      content: 'GIST 기숙사 외박',
    });
    expect(options.timeoutMs).toBe(15000);
  });

  it('returns nothing when the model did not search', async () => {
    const { client } = create({}, { content: '아마도 11시', grounding: null });

    await expect(client.search('q', usage())).resolves.toMatchObject({
      findings: [],
      queries: [],
      diagnostics: {
        status: 'no-grounding',
        usedSources: 0,
        resolvedSources: 0,
      },
    });
  });

  it('routes Responses searches with the configured domain policy', async () => {
    const { client, llmClient } = create({
      WEB_SEARCH_BACKEND: 'responses',
      WEB_SEARCH_ALLOWED_DOMAINS: 'gist.ac.kr',
    });
    await client.search('체육시설', usage());
    expect(llmClient.searchWithGoogle).not.toHaveBeenCalled();
    expect(llmClient.searchWithWeb).toHaveBeenCalledWith(
      expect.any(Array),
      'gpt-5.4-mini',
      expect.objectContaining({
        allowedDomains: ['gist.ac.kr'],
        timeoutMs: 15000,
      }),
    );
  });

  it.each([
    ['no-supports', [], ['https://gist.ac.kr/a']],
    ['unresolved-sources', [{ text: '월 1만원', chunkIndices: [0] }], [null]],
    [
      'filtered',
      [{ text: '확인하지 못했습니다.', chunkIndices: [0] }],
      ['https://gist.ac.kr/a'],
    ],
  ] as const)(
    'distinguishes %s from model metadata loss',
    async (status, supports, urls) => {
      jest.spyOn(global, 'fetch').mockResolvedValue({
        headers: new Headers(urls[0] ? { location: urls[0] } : {}),
      } as Response);
      const { client } = create(
        {},
        {
          content: '',
          grounding: {
            queries: ['q'],
            chunks: [
              {
                uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/a',
                title: 'gist.ac.kr',
              },
            ],
            supports: supports.map((s) => ({
              text: s.text,
              chunkIndices: [...s.chunkIndices],
            })),
          },
        },
      );
      expect((await client.search('q', usage())).diagnostics?.status).toBe(
        status,
      );
    },
  );

  it('adds token usage and resolves only the sources used as evidence', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      headers: new Headers({ location: 'https://dorm.gist.ac.kr/rule' }),
    } as Response);
    const { client } = create(
      {},
      {
        content: '통금은 없다.',
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        grounding: {
          queries: ['GIST 기숙사 통금'],
          chunks: [
            {
              uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/a',
              title: 'gist.ac.kr',
            },
            {
              uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/b',
              title: 'unused.com',
            },
          ],
          supports: [{ text: '통금은 없다.', chunkIndices: [0] }],
        },
      },
    );
    const total = usage();

    const result = await client.search('GIST 기숙사 통금', total);

    expect(total.total_tokens).toBe(15);
    expect(result.diagnostics).toMatchObject({
      status: 'ok',
      usedSources: 1,
      resolvedSources: 1,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.findings).toEqual([
      {
        text: '통금은 없다.',
        sources: [
          {
            url: 'https://dorm.gist.ac.kr/rule',
            domain: 'dorm.gist.ac.kr',
            official: true,
            resolved: true,
          },
        ],
      },
    ]);
  });
});

it.each(['google', 'responses'])(
  'preserves uncertainty without grounding on %s',
  async (backend) => {
    const { client } = create(
      { WEB_SEARCH_BACKEND: backend },
      {
        content: '[달빛 수영장](https://gist.ac.kr/a)은 확인하지 못했습니다.',
        grounding: null,
      },
    );
    const result = await client.search('달빛 수영장', usage());
    expect(result).toMatchObject({
      findings: [],
      queries: [],
      limitations: ['달빛 수영장은 확인하지 못했습니다.'],
      diagnostics: { status: 'no-grounding' },
    });
  },
);
