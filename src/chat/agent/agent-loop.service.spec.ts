import { describe, expect, it, jest } from '@jest/globals';
import { AgentLoopService, type AgentRunInput } from './agent-loop.service';
import type { AgentStep, AgentToolResult } from './agent.types';
import type { LlmMessage, LlmResponse, LlmToolCall } from '../types/llm.types';
import type { ListResourcesResult } from '../../retrieval/retrieval.types';
import { SearchDocumentsTool } from './tools/search-documents.tool';
import { SearchNoticesTool } from './tools/ziggle/search-notices.tool';
import { GetNoticeTool } from './tools/ziggle/get-notice.tool';
import type { ZiggleNoticeSummary } from './tools/ziggle/ziggle-notice.client';
import { shortTitle } from './tools/ziggle/notice-registry';
import { SearchWebTool } from './tools/web/search-web.tool';
import type { WebFinding } from './tools/web/grounded-findings';

const CATALOG: ListResourcesResult = {
  raw: {},
  texts: [],
  resourceLinks: [],
  embeddedResources: [],
  resources: [{ path: '학사편람.pdf', description: '학사 규정', chunks: [] }],
  chunks: [],
  total: 1,
};

function toolCall(
  id: string,
  query: string,
  reason = '찾아볼게요',
): LlmToolCall {
  return {
    id,
    type: 'function',
    function: {
      name: 'search_documents',
      arguments: JSON.stringify({ query, reason }),
    },
  };
}

function response(
  toolCalls: LlmToolCall[] | undefined,
  content: string | null = null,
): LlmResponse {
  return {
    id: 'r',
    model: 'normal-model',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content, tool_calls: toolCalls },
        finish_reason: toolCalls?.length ? 'tool_calls' : 'stop',
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

function setup(
  responses: Array<LlmResponse | Error>,
  options: {
    config?: Record<string, unknown>;
    search?: (query: string) => Promise<AgentToolResult>;
    notices?: ZiggleNoticeSummary[];
    noticeBodies?: Record<number, string>;
    webFindings?: WebFinding[];
  } = {},
) {
  const callLLM = jest.fn<(...args: unknown[]) => Promise<LlmResponse>>();
  for (const next of responses) {
    if (next instanceof Error) callLLM.mockRejectedValueOnce(next);
    else callLLM.mockResolvedValueOnce(next);
  }
  callLLM.mockResolvedValue(response(undefined, 'DONE'));

  const llmClient = {
    getModel: jest.fn((tier: string) => `${tier}-model`),
    callLLM,
  };
  const config = {
    AGENT_ENABLED: 'true',
    ...options.config,
  } as Record<string, unknown>;
  const configService = { get: jest.fn((key: string) => config[key]) };

  const execute = jest.fn(
    async (
      args: Record<string, unknown>,
      context: { seenPaths: ReadonlySet<string> },
    ): Promise<AgentToolResult> => {
      void context;
      const query = String(args.query);
      if (options.search) return options.search(query);
      return {
        content: `${query} 결과`,
        resultCount: 1,
        documents: [{ path: `문서/${query}`, content: `${query} 본문` }],
        usedResources: [{ path: `문서/${query}`, formats: ['md'] }],
      };
    },
  );
  const searchTool = {
    definition: {
      type: 'function' as const,
      function: {
        name: 'search_documents',
        description: '문서 검색',
        parameters: { type: 'object' },
      },
    },
    execute,
    describeStep: SearchDocumentsTool.prototype.describeStep,
  };

  const ziggle = {
    searchNotices: jest.fn(async (query: string) =>
      (options.notices ?? []).filter((notice) =>
        `${notice.title} ${notice.summary ?? ''}`.includes(query),
      ),
    ),
    getNoticeBody: jest.fn(
      async (id: number, _signal?: AbortSignal) =>
        options.noticeBodies?.[id] ?? null,
    ),
    noticeUrl: (id: number) => `https://ziggle.example/notice/${id}`,
  };

  const webSearch = {
    search: jest.fn(async () => ({
      findings: options.webFindings ?? [],
      queries: [],
    })),
  };

  const service = new AgentLoopService(
    llmClient as never,
    configService as never,
    searchTool as never,
    new SearchNoticesTool(ziggle as never),
    new GetNoticeTool(ziggle as never),
    new SearchWebTool(webSearch as never),
  );

  const run = (input: Partial<AgentRunInput> = {}) =>
    service.run({
      question: '졸업하려면?',
      history: [],
      catalog: CATALOG,
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      ...input,
    });

  return { service, run, callLLM, execute, ziggle, webSearch };
}

function noticeCall(id: string, keywords: string[]): LlmToolCall {
  return {
    id,
    type: 'function',
    function: {
      name: 'search_notices',
      arguments: JSON.stringify({ keywords, reason: '공지를 찾아볼게요' }),
    },
  };
}

function readNoticeCall(id: string, noticeId: number): LlmToolCall {
  return {
    id,
    type: 'function',
    function: {
      name: 'get_notice',
      arguments: JSON.stringify({ id: noticeId, reason: '본문을 볼게요' }),
    },
  };
}

describe('AgentLoopService', () => {
  it('reads the enable flag from config', () => {
    expect(setup([]).service.isEnabled()).toBe(true);
    expect(
      setup([], { config: { AGENT_ENABLED: false } }).service.isEnabled(),
    ).toBe(false);
  });

  it('runs requested searches and stops when the model calls no tool', async () => {
    const { run, callLLM, execute } = setup([
      response([toolCall('a', '졸업 요건'), toolCall('b', '조기 졸업')]),
      response(undefined, 'DONE'),
    ]);

    const result = await run();

    expect(execute).toHaveBeenCalledTimes(2);
    expect(callLLM).toHaveBeenCalledTimes(2);
    expect(result.stopReason).toBe('unassessed');
    expect(result.rounds).toBe(2);
    expect(result.documents.map((doc) => doc.path)).toEqual([
      '문서/졸업 요건',
      '문서/조기 졸업',
    ]);

    const [, model, options] = callLLM.mock.calls[0] as [
      unknown,
      string,
      { tools: Array<{ function: { name: string } }>; tool_choice: string },
    ];
    expect(model).toBe('normal-model');
    expect(options.tools.map((tool) => tool.function.name)).toEqual([
      'search_documents',
      'finish_research',
    ]);
    expect(options.tool_choice).toBe('auto');
  });

  it('answers every tool call id so the next round is a valid request', async () => {
    const { run, callLLM } = setup([
      response([toolCall('a', '졸업 요건'), toolCall('b', '졸업 요건')]),
    ]);

    await run();

    const secondRound = callLLM.mock.calls[1][0] as LlmMessage[];
    const toolMessages = secondRound.filter((m) => m.role === 'tool');
    expect(toolMessages.map((m) => m.tool_call_id)).toEqual(['a', 'b']);
    // 같은 검색어를 두 번 부르면 두 번째는 실행하지 않는다.
    expect(toolMessages[1].content).toContain('이미 같은 인자로');
  });

  it('keeps provider-specific fields on the assistant message it sends back', async () => {
    const first = response([toolCall('a', '졸업 요건')]);
    (first.choices[0].message as unknown as Record<string, unknown>)[
      'provider_specific_fields'
    ] = { thought_signature: 'sig' };
    const { run, callLLM } = setup([first]);

    await run();

    const secondRound = callLLM.mock.calls[1][0] as Array<
      LlmMessage & { provider_specific_fields?: unknown }
    >;
    const assistant = secondRound.find((m) => m.tool_calls?.length);
    expect(assistant?.provider_specific_fields).toEqual({
      thought_signature: 'sig',
    });
  });

  it('stops at the round limit', async () => {
    const { run, callLLM } = setup(
      [
        response([toolCall('a', '1')]),
        response([toolCall('b', '2')]),
        response([toolCall('c', '3')]),
      ],
      { config: { AGENT_MAX_ROUNDS: 2 } },
    );

    const result = await run();

    expect(callLLM).toHaveBeenCalledTimes(2);
    expect(result.stopReason).toBe('max-rounds');
    expect(result.documents).toHaveLength(2);
  });

  it('keeps what it collected when a later round fails', async () => {
    const { run } = setup([
      response([toolCall('a', '졸업 요건')]),
      new Error('timeout'),
    ]);

    const result = await run();

    expect(result.stopReason).toBe('llm-error');
    expect(result.documents.map((doc) => doc.path)).toEqual(['문서/졸업 요건']);
  });

  it('includes the seed search and does not repeat it', async () => {
    const { run, callLLM, execute } = setup([
      response([toolCall('a', '졸업하려면?')]),
    ]);

    const result = await run({
      seed: {
        documents: [{ path: '학사편람/졸업', content: '첫 검색 본문' }],
        usedResources: [{ path: '학사편람/졸업', formats: ['md'] }],
      },
    });

    expect(execute).not.toHaveBeenCalled();
    expect(result.documents.map((doc) => doc.path)).toEqual(['학사편람/졸업']);
    const firstRound = callLLM.mock.calls[0][0] as LlmMessage[];
    expect(firstRound.find((m) => m.role === 'tool')?.content).toContain(
      '첫 검색 본문',
    );
  });

  it('dedupes documents found by more than one search', async () => {
    const { run } = setup(
      [response([toolCall('a', '졸업'), toolCall('b', '학위 수여')])],
      {
        search: async () => ({
          content: '같은 문서',
          resultCount: 1,
          documents: [{ path: '학사편람/졸업', content: '본문' }],
          usedResources: [{ path: '학사편람/졸업', formats: ['md'] }],
        }),
      },
    );

    const result = await run();

    expect(result.documents).toEqual([
      { path: '학사편람/졸업', content: '본문' },
    ]);
    expect(result.usedResources).toHaveLength(1);
  });

  it('reports each search with a server label and the model reason as thought', async () => {
    const steps: AgentStep[] = [];
    const { run } = setup([
      response([toolCall('a', '졸업 요건', '졸업 요건을 먼저 확인해 볼게요')]),
    ]);

    await run({ onStep: (step) => steps.push(step) });

    const searchSteps = steps.filter(
      (step) => step.kind === 'search_documents',
    );
    expect(searchSteps).toEqual([
      expect.objectContaining({
        status: 'running',
        label: "'졸업 요건' 문서를 찾고 있어요",
        thought: '졸업 요건을 먼저 확인해 볼게요',
      }),
      expect.objectContaining({
        status: 'done',
        label: "'졸업 요건' 관련 문서 1개를 찾았어요",
        resultCount: 1,
      }),
    ]);
  });

  it('wraps the research in a step that opens first and closes last', async () => {
    const steps: AgentStep[] = [];
    const { run } = setup([response([toolCall('a', '졸업 요건')])]);

    const result = await run({ onStep: (step) => steps.push(step) });

    expect(steps[0]).toMatchObject({ kind: 'research', status: 'running' });
    expect(steps.at(-1)).toMatchObject({
      kind: 'research',
      status: 'done',
      label: '자료 1개를 모았어요',
      resultCount: 1,
    });
    // 저장용 결과에는 단계마다 최종 상태 하나만 남는다.
    expect(result.steps.map((step) => [step.kind, step.status])).toEqual([
      ['research', 'done'],
      ['search_documents', 'done'],
    ]);
  });

  it('says nothing was found when the research ends empty-handed', async () => {
    const steps: AgentStep[] = [];
    const { run } = setup([response([toolCall('a', '학식')])], {
      search: async () => ({ content: '없음', resultCount: 0 }),
    });

    await run({ onStep: (step) => steps.push(step) });

    expect(steps.at(-1)).toMatchObject({
      kind: 'research',
      label: '관련 자료를 찾지 못했어요',
    });
    expect(
      steps.find(
        (step) => step.kind === 'search_documents' && step.status === 'done',
      )?.label,
    ).toBe("'학식'으로는 문서를 찾지 못했어요");
  });

  it('stops once a round adds no new documents to what it already has', async () => {
    const { run, callLLM } = setup(
      [
        response([toolCall('a', '졸업')]),
        response([toolCall('b', '학위 수여')]),
        response([toolCall('c', '졸업 요건')]),
      ],
      {
        search: async () => ({
          content: '같은 문서',
          resultCount: 1,
          documents: [{ path: '학사편람/졸업', content: '본문' }],
          usedResources: [],
        }),
      },
    );

    const result = await run();

    expect(callLLM).toHaveBeenCalledTimes(3);
    expect(result.stopReason).toBe('max-rounds');
  });

  it('keeps rephrasing while nothing has been found yet', async () => {
    const { run, callLLM } = setup(
      [
        response([toolCall('a', '학식')]),
        response([toolCall('b', '식당 메뉴')]),
      ],
      {
        config: { AGENT_MAX_ROUNDS: 2 },
        search: async () => ({ content: '없음', resultCount: 0 }),
      },
    );

    const result = await run();

    expect(callLLM).toHaveBeenCalledTimes(2);
    expect(result.stopReason).toBe('max-rounds');
  });

  it('turns a failing tool into a tool message instead of throwing', async () => {
    const steps: AgentStep[] = [];
    const { run, callLLM } = setup([response([toolCall('a', '졸업')])], {
      search: async () => {
        throw new Error('db down');
      },
    });

    const result = await run({ onStep: (step) => steps.push(step) });

    expect(
      steps.filter((step) => step.kind === 'search_documents').at(-1),
    ).toMatchObject({
      status: 'failed',
      label: "'졸업' 문서 검색에 실패했어요",
    });
    expect(result.documents).toEqual([]);
    const secondRound = callLLM.mock.calls[1][0] as LlmMessage[];
    expect(secondRound.at(-1)?.content).toContain('오류');
  });

  it('adds every round to the turn usage', async () => {
    const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    const { run } = setup([response([toolCall('a', '졸업')])]);

    await run({ usage });

    expect(usage.total_tokens).toBe(30);
  });

  describe('tool selection', () => {
    const toolNames = (callLLM: { mock: { calls: unknown[][] } }) =>
      (
        callLLM.mock.calls[0][2] as {
          tools: Array<{ function: { name: string } }>;
        }
      ).tools.map((tool) => tool.function.name);

    it('stops offering notice reads after their four-call limit', async () => {
      const ids = [301, 302, 303, 304];
      const { run, callLLM, ziggle } = setup(
        [
          response([noticeCall('search', ['장학생'])]),
          response(ids.map((id) => readNoticeCall(`read-${id}`, id))),
          response(undefined, 'DONE'),
        ],
        {
          notices: ids.map((id) => ({
            id,
            title: '장학생 선발',
            summary: null,
          })),
          noticeBodies: Object.fromEntries(
            ids.map((id) => [id, '<p>신청 요건</p>']),
          ),
        },
      );

      await run({ enabledTools: ['search_notices', 'get_notice'] });

      expect(ziggle.getNoticeBody).toHaveBeenCalledTimes(4);
      const offered = (
        callLLM.mock.calls[2][2] as {
          tools: Array<{ function: { name: string } }>;
        }
      ).tools.map((tool) => tool.function.name);
      expect(offered).not.toContain('get_notice');
      expect(offered).toContain('finish_research');
      expect(toolNames(callLLM)).toContain('get_notice');
    });

    it('stops offering web search after it returns no grounded findings', async () => {
      const { run, callLLM, webSearch } = setup([
        response([toolCall('docs', '도서관')]),
        response([
          {
            id: 'web',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: JSON.stringify({
                query: 'GIST 도서관',
                reason: '웹 확인',
              }),
            },
          },
        ]),
        response(undefined, 'DONE'),
      ]);

      await run({ enabledTools: ['search_documents', 'search_web'] });

      expect(webSearch.search).toHaveBeenCalledTimes(1);
      const offered = (
        callLLM.mock.calls[2][2] as {
          tools: Array<{ function: { name: string } }>;
        }
      ).tools.map((tool) => tool.function.name);
      expect(offered).not.toContain('search_web');
      expect(offered).toContain('finish_research');
      expect(toolNames(callLLM)).toContain('search_web');
    });

    it('offers only the document search unless more tools are enabled', async () => {
      const { run, callLLM } = setup([]);

      await run();

      expect(toolNames(callLLM)).toEqual([
        'search_documents',
        'finish_research',
      ]);
      const system = (callLLM.mock.calls[0][0] as LlmMessage[])[0].content;
      expect(system).not.toContain('search_notices');
    });

    it('offers the notice tools and their rules when they are enabled', async () => {
      const { run, callLLM } = setup([]);

      await run({
        enabledTools: ['search_documents', 'search_notices', 'get_notice'],
      });

      expect(toolNames(callLLM)).toEqual([
        'search_documents',
        'search_notices',
        'get_notice',
        'finish_research',
      ]);
      const system = (callLLM.mock.calls[0][0] as LlmMessage[])[0].content;
      expect(system).toContain('## Ziggle 공지');
    });

    it('refuses a tool that is not enabled for this run', async () => {
      const { run, callLLM, ziggle } = setup([
        response([noticeCall('a', ['장학생'])]),
      ]);

      await run();

      expect(ziggle.searchNotices).not.toHaveBeenCalled();
      const secondRound = callLLM.mock.calls[1][0] as LlmMessage[];
      expect(secondRound.at(-1)?.content).toContain('알 수 없는 도구');
    });
  });

  describe('Ziggle notices', () => {
    const notices: ZiggleNoticeSummary[] = [
      {
        id: 301,
        title: '[학사] 2026년 정원장학금 장학생 선발 안내',
        summary: '신청 기간 10.1.~10.6. 학사과정 재학생 대상 장학생 선발',
      },
      { id: 288, title: '[학사] 고속도로 장학생 선발 안내', summary: null },
    ];
    const enabledTools = ['search_documents', 'search_notices', 'get_notice'];

    it('reads a notice found in an earlier round and marks its source opened', async () => {
      const { run, ziggle } = setup(
        [
          response([noticeCall('a', ['장학생', '선발'])]),
          response([readNoticeCall('b', 288)]),
        ],
        {
          notices,
          noticeBodies: { 288: '<p>신청 기간: 9.1.~9.30.</p>' },
        },
      );

      const result = await run({ enabledTools });

      expect(ziggle.searchNotices).toHaveBeenCalledTimes(2);
      expect(ziggle.getNoticeBody).toHaveBeenCalledWith(288, undefined);
      expect(result.documents.map((doc) => doc.path)).toEqual([
        'ziggle-notice/301/summary',
        'ziggle-notice/288',
      ]);
      expect(result.sources).toEqual([
        expect.objectContaining({ id: '301', opened: false }),
        expect.objectContaining({
          id: '288',
          opened: true,
          url: 'https://ziggle.example/notice/288',
        }),
      ]);
      // 내부 문서 참조(리소스 센터 PDF)와 섞이지 않는다.
      expect(result.usedResources).toEqual([]);
    });

    it('labels notice steps with the notice title', async () => {
      const steps: AgentStep[] = [];
      const { run } = setup(
        [
          response([noticeCall('a', ['장학생'])]),
          response([readNoticeCall('b', 301)]),
        ],
        { notices, noticeBodies: { 301: '<p>본문</p>' } },
      );

      await run({ enabledTools, onStep: (step) => steps.push(step) });

      const done = steps.filter(
        (step) => step.status === 'done' && step.kind !== 'research',
      );
      expect(done.map((step) => step.label)).toEqual([
        'Ziggle 공지 2개를 불러왔어요',
        `'${shortTitle(notices[0].title)}' 공지를 확인했어요`,
      ]);
    });
  });

  describe('web search', () => {
    const webCall = (id: string, query: string): LlmToolCall => ({
      id,
      type: 'function',
      function: {
        name: 'search_web',
        arguments: JSON.stringify({ query, reason: '웹에서 찾아볼게요' }),
      },
    });

    it('defers parallel web requests until internal and notice searches finish without consuming the query', async () => {
      const { run, webSearch } = setup([
        response([
          toolCall('doc', '규정'),
          noticeCall('notice', ['공지']),
          webCall('early', 'GIST 규정'),
        ]),
        response([webCall('retry', 'GIST 규정')]),
      ]);
      await run({
        enabledTools: ['search_documents', 'search_notices', 'search_web'],
      });
      expect(webSearch.search).toHaveBeenCalledTimes(1);
    });

    it('enforces one web call per round and two per investigation even with different queries', async () => {
      const { run, webSearch } = setup(
        [
          response([webCall('a', 'GIST A'), webCall('b', 'GIST B')]),
          response([webCall('c', 'GIST C')]),
          response([webCall('d', 'GIST D')]),
        ],
        {
          webFindings: [
            {
              text: '확인된 사실',
              sources: [
                {
                  url: 'https://gist.ac.kr/a',
                  domain: 'gist.ac.kr',
                  official: true,
                  resolved: true,
                },
              ],
            },
          ],
        },
      );
      await run({
        enabledTools: ['search_documents', 'search_web'],
        seed: { documents: [], usedResources: [] },
      });
      expect(webSearch.search).toHaveBeenCalledTimes(2);
    });

    it('does not repeat the network search after an ungrounded result', async () => {
      const { run, webSearch } = setup([
        response([webCall('a', 'GIST A')]),
        response([webCall('b', 'GIST B')]),
      ]);
      await run({
        enabledTools: ['search_documents', 'search_web'],
        seed: { documents: [], usedResources: [] },
      });
      expect(webSearch.search).toHaveBeenCalledTimes(1);
    });

    it('adds web rules only when the web tool is enabled', async () => {
      const { run, callLLM } = setup([]);

      await run({ enabledTools: ['search_documents', 'search_web'] });

      const system = (callLLM.mock.calls[0][0] as LlmMessage[])[0].content;
      expect(system).toContain('## 웹 검색 (search_web)');
    });

    it('uses a provider timeout without imposing an elapsed research budget by default', async () => {
      const { run, callLLM } = setup([], {
        config: {
          AGENT_TIME_BUDGET_MS: 20000,
          AGENT_WEB_TIME_BUDGET_MS: 35000,
        },
      });

      await run({ enabledTools: ['search_documents', 'search_web'] });

      const options = callLLM.mock.calls[0][2] as { timeoutMs: number };
      expect(options.timeoutMs).toBe(30000);
      expect(options.timeoutMs).toBeLessThanOrEqual(35000);
    });

    it('caps the request by the remaining research budget when explicitly enabled', async () => {
      const { run, callLLM } = setup([], {
        config: {
          AGENT_ENFORCE_TIME_BUDGET: true,
          AGENT_TIME_BUDGET_MS: 20000,
          AGENT_WEB_TIME_BUDGET_MS: 35000,
        },
      });

      await run();

      const options = callLLM.mock.calls[0][2] as { timeoutMs: number };
      expect(options.timeoutMs).toBeLessThanOrEqual(20000);
    });

    it('propagates explicit cancellation rather than treating it as a model failure', async () => {
      const { run, callLLM } = setup([]);
      const controller = new AbortController();
      callLLM.mockImplementationOnce(async () => {
        controller.abort();
        throw Object.assign(new Error('cancelled'), { code: 'ERR_CANCELED' });
      });
      await expect(run({ signal: controller.signal })).rejects.toThrow();
      expect(callLLM).toHaveBeenCalledTimes(1);
    });

    it('uses a configurable research timeout and correlates the round', async () => {
      const { run, callLLM } = setup([], {
        config: { AGENT_LLM_TIMEOUT_MS: 22000 },
      });
      await run({ runId: 'generation-test' });
      expect(callLLM.mock.calls[0][2]).toMatchObject({
        timeoutMs: 22000,
        trace: {
          runId: 'generation-test',
          stage: 'research-decision',
          round: 1,
        },
      });
    });

    it('collects web findings as a document with web sources', async () => {
      const { run } = setup([response([webCall('a', 'GIST 기숙사 외박')])], {
        webFindings: [
          {
            text: '외박은 생활관 시스템에서 신청한다.',
            sources: [
              {
                url: 'https://dorm.gist.ac.kr/guide',
                domain: 'dorm.gist.ac.kr',
                official: true,
                resolved: true,
              },
            ],
          },
        ],
      });

      const result = await run({
        enabledTools: ['search_documents', 'search_web'],
        seed: { documents: [], usedResources: [] },
      });

      expect(result.documents.at(-1)?.content).toContain('[웹 검색]');
      expect(result.sources).toEqual([
        expect.objectContaining({
          kind: 'web',
          url: 'https://dorm.gist.ac.kr/guide',
          title: 'dorm.gist.ac.kr',
        }),
      ]);
    });
  });
});

it('finishes only with a structured assessment referencing collected evidence', async () => {
  const { run } = setup([
    response([toolCall('search', '규정')]),
    response([
      {
        id: 'finish',
        type: 'function',
        function: {
          name: 'finish_research',
          arguments: JSON.stringify({
            outcome: 'partial',
            evidencePaths: ['문서/규정'],
            unresolvedQuestions: ['마감일'],
            reason: '다른 자료를 찾지 못함',
          }),
        },
      },
    ]),
  ]);
  const result = await run();
  expect(result.stopReason).toBe('exhausted');
  expect(result.assessment?.unresolvedQuestions).toEqual(['마감일']);
});

it.each(['partial', 'complete'] as const)(
  'requires an available untried web search only for %s evidence',
  async (outcome) => {
    const finish = (id: string): LlmToolCall => ({
      id,
      type: 'function',
      function: {
        name: 'finish_research',
        arguments: JSON.stringify({
          outcome,
          evidencePaths: ['문서/규정'],
          unresolvedQuestions: outcome === 'partial' ? ['이용료'] : [],
          reason: '확인한 자료',
        }),
      },
    });
    const { run, webSearch, callLLM } = setup(
      [
        response([toolCall('docs', '규정')]),
        response([finish('first')]),
        response([
          {
            id: 'web',
            type: 'function',
            function: {
              name: 'search_web',
              arguments: JSON.stringify({
                query: 'GIST 이용료',
                reason: '미확인 요금 확인',
              }),
            },
          },
        ]),
        response([finish('last')]),
      ],
      { config: { AGENT_MAX_ROUNDS: 4 } },
    );
    const result = await run({
      enabledTools: ['search_documents', 'search_web'],
    });
    expect(webSearch.search).toHaveBeenCalledTimes(
      outcome === 'partial' ? 1 : 0,
    );
    expect(callLLM).toHaveBeenCalledTimes(outcome === 'partial' ? 4 : 2);
    expect(result.assessment?.outcome).toBe(outcome);
  },
);

it('does not reopen a notice candidate already read when another search returns it', async () => {
  const { run } = setup(
    [
      response([noticeCall('first', ['장학'])]),
      response([readNoticeCall('read', 42)]),
      response([noticeCall('second', ['선발'])]),
      response([
        {
          id: 'finish',
          type: 'function',
          function: {
            name: 'finish_research',
            arguments: JSON.stringify({
              outcome: 'complete',
              evidencePaths: ['ziggle-notice/42'],
              unresolvedQuestions: [],
              reason: '원문에서 기간과 자격을 확인함',
            }),
          },
        },
      ]),
    ],
    {
      config: { AGENT_MAX_ROUNDS: 6 },
      notices: [{ id: 42, title: '장학 선발', summary: null }],
      noticeBodies: { 42: '신청 기간과 지원 자격' },
    },
  );
  const result = await run({ enabledTools: ['search_notices', 'get_notice'] });
  expect(result.stopReason).toBe('ready');
  expect(result.rounds).toBe(4);
});

it('rejects nonexistent summary evidence and gives exact valid paths for correction', async () => {
  const finish = (path: string): LlmToolCall => ({
    id: 'finish-' + path,
    type: 'function',
    function: {
      name: 'finish_research',
      arguments: JSON.stringify({
        outcome: 'complete',
        evidencePaths: [path],
        unresolvedQuestions: [],
        reason: '원문 확인',
      }),
    },
  });
  const { run, callLLM } = setup(
    [
      response([noticeCall('search', ['장학'])]),
      response([readNoticeCall('read', 42)]),
      response([finish('ziggle-notice/42/summary')]),
      response([finish('ziggle-notice/42')]),
    ],
    {
      config: { AGENT_MAX_ROUNDS: 6 },
      notices: [{ id: 42, title: '장학', summary: null }],
      noticeBodies: { 42: '기간과 자격' },
    },
  );
  const result = await run({ enabledTools: ['search_notices', 'get_notice'] });
  expect(result.rounds).toBe(4);
  expect(result.stopReason).toBe('ready');
  const history = callLLM.mock.calls[3][0] as LlmMessage[];
  expect(history.find((m) => m.name === 'finish_research')?.content).toContain(
    '사용 가능한 evidencePaths: ["ziggle-notice/42"]',
  );
});

it('continues from a weak seed through a summaryless notice to its body', async () => {
  const { run, ziggle } = setup(
    [
      response([noticeCall('find', ['장학금'])]),
      response([readNoticeCall('read', 42)]),
    ],
    {
      notices: [{ id: 42, title: '장학금', summary: null }],
      noticeBodies: { 42: '신청 기간은 11월 5일까지' },
    },
  );
  const result = await run({
    seed: {
      documents: [{ path: 'weak', content: '무관한 문서' }],
      usedResources: [],
    },
    enabledTools: ['search_documents', 'search_notices', 'get_notice'],
  });
  expect(ziggle.getNoticeBody).toHaveBeenCalledWith(42, undefined);
  expect(result.documents.some((d) => d.path === 'ziggle-notice/42')).toBe(
    true,
  );
});

describe('validated assessment survives extra research', () => {
  const finish = (path = '문서/규정'): LlmToolCall => ({
    id: 'finish-' + path,
    type: 'function',
    function: {
      name: 'finish_research',
      arguments: JSON.stringify({
        outcome: 'partial',
        evidencePaths: [path],
        unresolvedQuestions: ['이용료'],
        reason: '요금 미확인',
      }),
    },
  });
  it.each(['max-rounds', 'llm-error', 'invalid-reassessment'])(
    'keeps selected evidence and unknowns on %s',
    async (ending) => {
      const responses = [
        response([toolCall('docs', '규정')]),
        response([finish()]),
      ];
      const { run } = setup(
        [
          ...responses,
          ...(ending === 'llm-error'
            ? [new Error('timeout')]
            : ending === 'invalid-reassessment'
              ? [response([finish('missing')])]
              : []),
        ],
        { config: { AGENT_MAX_ROUNDS: ending === 'max-rounds' ? 2 : 3 } },
      );
      const result = await run({
        enabledTools: ['search_documents', 'search_web'],
      });
      expect(result.stopReason).toBe(
        ending === 'llm-error' ? 'llm-error' : 'max-rounds',
      );
      expect(result.assessment).toMatchObject({
        outcome: 'partial',
        evidencePaths: ['문서/규정'],
        unresolvedQuestions: ['이용료'],
      });
    },
  );
  it('does not retain an invalid assessment without a previous valid one', async () => {
    const { run } = setup(
      [response([toolCall('docs', '규정')]), response([finish('missing')])],
      {
        config: { AGENT_MAX_ROUNDS: 2 },
      },
    );
    expect(
      (await run({ enabledTools: ['search_documents', 'search_web'] }))
        .assessment,
    ).toBeUndefined();
  });
});

describe('evidence collected after an assessment', () => {
  const finish = (
    outcome: 'partial' | 'complete' = 'partial',
  ): LlmToolCall => ({
    id: 'finish-' + outcome,
    type: 'function',
    function: {
      name: 'finish_research',
      arguments: JSON.stringify({
        outcome,
        evidencePaths: ['문서/규정'],
        unresolvedQuestions: outcome === 'partial' ? ['이용료'] : [],
        reason: '근거 평가',
      }),
    },
  });
  const web: LlmToolCall = {
    id: 'web',
    type: 'function',
    function: {
      name: 'search_web',
      arguments: JSON.stringify({ query: '이용료', reason: '요금 확인' }),
    },
  };
  const finding = {
    text: '학생 이용료는 27000원이다.',
    sources: [
      {
        url: 'https://gist.ac.kr/fee',
        domain: 'gist.ac.kr',
        official: true,
        resolved: true,
      },
    ],
  };
  const initial = () => [
    response([toolCall('docs', '규정')]),
    response([finish()]),
    response([web]),
  ];
  it.each(['max-rounds', 'llm-error', 'unassessed'] as const)(
    'retains new web evidence separately from the previous assessment on %s',
    async (ending) => {
      const { run } = setup(
        [
          ...initial(),
          ...(ending === 'llm-error'
            ? [new Error('timeout')]
            : ending === 'unassessed'
              ? [response(undefined, 'DONE')]
              : []),
        ],
        {
          config: { AGENT_MAX_ROUNDS: ending === 'max-rounds' ? 3 : 4 },
          webFindings: [finding],
        },
      );
      const result = await run({
        enabledTools: ['search_documents', 'search_web'],
        seed: {
          documents: [{ path: 'rejected', content: '이미 제외된 자료' }],
          usedResources: [],
        },
      });
      const webPath = result.documents.find((d) =>
        d.path.startsWith('web-search/'),
      )!.path;
      expect(result.stopReason).toBe(ending);
      expect(result.assessment?.evidencePaths).toEqual(['문서/규정']);
      expect(result.assessment?.unresolvedQuestions).toEqual(['이용료']);
      expect(result.postAssessmentPaths).toEqual([webPath]);
      expect(result.postAssessmentPaths).not.toContain('rejected');
    },
  );
  it('lets a new valid assessment exclude a new document again', async () => {
    const { run } = setup([...initial(), response([finish('complete')])], {
      config: { AGENT_MAX_ROUNDS: 4 },
      webFindings: [finding],
    });
    const result = await run({
      enabledTools: ['search_documents', 'search_web'],
    });
    expect(result.assessment?.outcome).toBe('complete');
    expect(result.assessment?.evidencePaths).toEqual(['문서/규정']);
    expect(result.postAssessmentPaths).toEqual([]);
  });
  it('does not treat an empty web result as additional evidence', async () => {
    const { run } = setup(initial(), { config: { AGENT_MAX_ROUNDS: 3 } });
    const result = await run({
      enabledTools: ['search_documents', 'search_web'],
    });
    expect(result.postAssessmentPaths).toEqual([]);
    expect(result.assessment?.unresolvedQuestions).toEqual(['이용료']);
  });
});
