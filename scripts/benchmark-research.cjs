// Read-only production-service benchmark. No app bootstrap, workers or writes.
// node scripts/benchmark-research.cjs stats
// node scripts/benchmark-research.cjs live [question]
// node scripts/benchmark-research.cjs web [query]
// node scripts/benchmark-research.cjs models
// live/web make paid calls using configured providers. Outputs include generated
// answers and evidence paths; keep raw traces outside version control.
require('ts-node/register/transpile-only');
require('reflect-metadata');
const { readFileSync } = require('node:fs');
const { parseEnv } = require('node:util');
const postgres = require('postgres');
const { drizzle } = require('drizzle-orm/postgres-js');
const { ConfigService } = require('@nestjs/config');
const { HttpService } = require('@nestjs/axios');
const { Logger } = require('@nestjs/common');
const axios = require('axios');
const env = { ...parseEnv(readFileSync('.env', 'utf8')), ...process.env };
const { buildDatabaseSslOptions } = require('../src/db/ssl-options');
let client;
function createReadOnlyClient() {
  return postgres({
    host: env.DB_HOST,
    port: Number(env.DB_PORT),
    username: env.DB_USER,
    password: env.DB_PASSWORD,
    database: env.DB_NAME,
    ssl: buildDatabaseSslOptions(env.DB_SSL === 'true', env),
    max: 2,
    connect_timeout: 10,
    connection: {
      default_transaction_read_only: 'on',
      statement_timeout: '15000',
      application_name: 'chatbot-research-readonly-benchmark',
    },
  });
}
// Avoid logging application prompts, document content, endpoint URLs or credentials.
if (env.BENCHMARK_TIMING_LOGS === 'true') {
  Logger.overrideLogger({
    log: (message) => {
      try {
        const record = JSON.parse(String(message));
        if (['llm-attempt', 'agent-decision'].includes(record.event)) console.log(JSON.stringify(record));
      } catch { /* Do not emit application prompts or unstructured logs. */ }
    },
    error() {}, warn() {}, debug() {}, verbose() {}, fatal() {},
  });
} else Logger.overrideLogger(false);
let started;
const emit = (value) => console.log(JSON.stringify(value));
function instrument(object, name, label = name) {
  const original = object[name].bind(object);
  object[name] = async (...args) => {
    const start = performance.now();
    const event = { stage: label, startMs: Math.round(start - started) };
    try {
      const result = await original(...args);
      if (name === 'callLLM') {
        event.model = args[1];
        event.tools = result.choices?.[0]?.message?.tool_calls?.map(
          (c) => c.function.name,
        );
        event.finish = result.choices?.[0]?.message?.tool_calls
          ?.filter((c) => c.function.name === 'finish_research')
          .map((c) => {
            try {
              const a = JSON.parse(c.function.arguments);
              return {
                outcome: a.outcome,
                evidencePaths: a.evidencePaths,
                unresolvedQuestions: a.unresolvedQuestions,
                skippedCandidates: a.skippedCandidates,
              };
            } catch {
              return { invalidJson: true };
            }
          });
        event.finishFeedback = args[0]
          .filter((m) => m.role === 'tool' && m.name === 'finish_research')
          .map((m) => m.content);
        event.tokens = result.usage?.total_tokens;
      }
      if (name === 'search') event.findings = result.findings.length;
      if (name === 'searchNotices') event.count = result.length;
      if (name === 'fetchRelevantResourceContents') {
        event.count = result.documents.length;
        event.confident = result.confident;
      }
      if (name === 'run') {
        event.rounds = result.rounds;
        event.stopReason = result.stopReason;
      }
      event.ok = true;
      return result;
    } catch (error) {
      event.ok = false;
      event.error = error.name;
      throw error;
    } finally {
      event.ms = Math.round(performance.now() - start);
      emit({ event: 'stage', ...event });
    }
  };
}
async function stats() {
  const rows = await client`
    with recent as (
      select metadata->'evaluation' e, created_at from messages
      where role='assistant' and created_at > now() - interval '7 days'
      order by created_at desc limit 500
    )
    select e->>'route' route, e->>'stopReason' stop_reason, count(*)::int n,
      count(*) filter (where e is not null)::int with_diagnostics,
      percentile_cont(0.5) within group (order by (e->>'scopeMs')::numeric) scope_median_ms,
      percentile_cont(0.5) within group (order by (e->>'researchMs')::numeric) research_median_ms,
      percentile_cont(0.9) within group (order by (e->>'researchMs')::numeric) research_p90_ms,
      percentile_cont(0.5) within group (order by (e->>'totalMs')::numeric) total_median_ms,
      avg((e->>'rounds')::numeric) avg_rounds, min(created_at) since, max(created_at) until
    from recent group by 1,2`;
  emit({ event: 'historical-summary', rows });
}
function providerHttp(provider) {
  const instance = axios.create();
  instance.interceptors.request.use((request) => {
    const body =
      typeof request.data === 'string'
        ? JSON.parse(request.data)
        : request.data;
    // Explicit benchmark-only override, never changes the app configuration.
    const isWeb = body?.tools?.some(
      (tool) => tool.googleSearch || tool.type === 'web_search',
    );
    const isResponses = new URL(request.url, request.baseURL || 'https://benchmark.invalid').pathname.endsWith('/responses');
    if (isWeb && env.BENCHMARK_WEB_TOOL_STYLE === 'web-search-options') {
      if (isResponses)
        throw Object.assign(new Error('BENCHMARK_WEB_TOOL_STYLE=web-search-options is not supported for Responses'), { code: 'BENCHMARK_UNSUPPORTED_WEB_TOOL_STYLE' });
      delete body.tools;
      body.web_search_options = { search_context_size: 'medium' };
      request.data = body;
    }
    if (isWeb && env.BENCHMARK_WEB_OFFICIAL_FIRST === 'true') {
      const field = isResponses ? 'input' : 'messages';
      body[field] = body[field].map((message) =>
        message.role === 'system'
          ? {
              ...message,
              content:
                message.content +
                '\n먼저 site:gist.ac.kr 검색으로 학교 공식 안내를 찾아라. 질문의 숫자·기간·대상 조건이 명시된 원문을 우선하라. 공식 자료가 없으면 다른 출처를 확인하되, 다른 대학의 자료는 쓰지 마라.',
            }
          : message,
      );
      request.data = body;
    }
    if (isWeb && env.BENCHMARK_WEB_MAX_TOKENS) {
      body[isResponses ? 'max_output_tokens' : 'max_tokens'] = Number(env.BENCHMARK_WEB_MAX_TOKENS);
      request.data = body;
    }
    if (
      env.BENCHMARK_WEB_REASONING_EFFORT &&
      body?.tools?.some((tool) => tool.googleSearch)
    ) {
      body.reasoning_effort = env.BENCHMARK_WEB_REASONING_EFFORT;
      request.data = body;
    }
    if (
      env.BENCHMARK_WEB_TEMPERATURE === 'provider-default' &&
      body?.tools?.some((tool) => tool.googleSearch)
    ) {
      delete body.temperature;
      request.data = body;
    }
    request.benchmark = {
      start: performance.now(),
      provider,
      timeoutMs: request.timeout,
      model: body?.model,
      stream: body?.stream === true,
      isWeb,
    };
    return request;
  });
  const record = (config, error) => {
    const b = config?.benchmark;
    if (b)
      emit({
        event: 'http',
        provider: b.provider,
        timeoutMs: b.timeoutMs,
        model: b.model,
        stream: b.stream,
        ms: Math.round(performance.now() - b.start),
        code: error?.code,
        status: error?.response?.status,
      });
  };
  instance.interceptors.response.use(
    (response) => {
      record(response.config);
      if (response.config.benchmark?.isWeb) {
        const d = response.data;
        const meta = d.vertex_ai_grounding_metadata;
        emit({
          event: 'web-response-shape',
          keys: Object.keys(d),
          finishReason: d.choices?.[0]?.finish_reason,
          responseStatus: d.status,
          searchCalls: d.output?.filter(
            (item) => item.type === 'web_search_call',
          ).length,
          citations: d.output
            ?.filter((item) => item.type === 'message')
            .flatMap((item) => item.content ?? [])
            .flatMap((part) => part.annotations ?? [])
            .filter((a) => a.type === 'url_citation').length,
          messageKeys: Object.keys(d.choices?.[0]?.message ?? {}),
          content: d.choices?.[0]?.message?.content,
          usage: d.usage,
          grounding: (Array.isArray(meta) ? meta : [meta])
            .filter(Boolean)
            .map((m) => ({
              keys: Object.keys(m),
              queries: m.webSearchQueries,
              chunks: m.groundingChunks?.length,
              supports: m.groundingSupports?.length,
            })),
        });
      }
      return response;
    },
    (error) => {
      record(error.config, error);
      return Promise.reject(error);
    },
  );
  return new HttpService(instance);
}
function modelClient(config) {
  const { resolveLlmProviderName } = require('../src/chat/llm/llm-client.provider');
  const { LetsurLlmService } = require('../src/chat/llm/letsur-llm.service');
  const { OpenRouterLlmService } = require('../src/chat/llm/open-router-llm.service');
  const { FallbackLlmClient } = require('../src/chat/llm/fallback-llm.client');
  const openrouter = () => new OpenRouterLlmService(providerHttp('openrouter'), config);
  const llm = resolveLlmProviderName(config.get('LLM_PROVIDER')) === 'openrouter'
    ? openrouter()
    : (() => {
        const primary = new LetsurLlmService(providerHttp('letsur'), config);
        return config.get('OPEN_ROUTER_API_KEY')?.trim()
          ? new FallbackLlmClient(primary, openrouter())
          : primary;
      })();
  return { http: providerHttp('embedding'), llm };
}
async function webOnly() {
  const config = new ConfigService(env);
  const { llm } = modelClient(config);
  const {
    WebSearchClient,
  } = require('../src/chat/agent/tools/web/web-search.client');
  const web = new WebSearchClient(llm, config);
  instrument(llm, 'searchWithGoogle', 'web.grounded-generation');
  instrument(llm, 'searchWithWeb', 'web.responses-generation');
  instrument(web, 'search', 'web.total');
  started = performance.now();
  const question =
    process.argv.slice(3).join(' ') || 'GIST 도서관 학부생 대출 권수 기간';
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const result = await web.search(question, usage, AbortSignal.timeout(90000));
  emit({
    event: 'web-result',
    model: env.WEB_SEARCH_MODEL,
    totalMs: Math.round(performance.now() - started),
    usage,
    ...result,
    searchEntryPointHtml: undefined,
  });
}
async function models() {
  const response = await fetch(
    env.LETSUR_AI_GATEWAY_BASE_URL.replace(/\/+$/, '') + '/models',
    {
      headers: { Authorization: 'Bearer ' + env.LETSUR_AI_GATEWAY_API_KEY },
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!response.ok) throw new Error('Model listing failed');
  const value = await response.json();
  emit({
    event: 'available-search-models',
    models: value.data?.map((m) => m.id).filter((id) => /^gemini/.test(id)),
  });
}
function benchmarkWidgetKeyId() {
  // Explicit widget selection does not bypass either tool allow-list.
  const ids = (
    env.ZIGGLE_NOTICE_WIDGET_KEY_IDS ||
    env.WEB_SEARCH_WIDGET_KEY_IDS ||
    ''
  )
    .split(',')
    .map((s) => s.trim());
  return env.BENCHMARK_WIDGET_KEY_ID?.trim() || ids.find((s) => s && s !== '*');
}
async function live() {
  const config = new ConfigService(env);
  const { http, llm } = modelClient(config);
  const make = (path, name, ...args) =>
    new (require('../src/' + path)[name])(...args);
  const embedding = make(
    'embedding/embedding.service',
    'EmbeddingService',
    http,
    config,
  );
  const db = drizzle(client);
  const repository = make(
    'retrieval/retrieval.repository',
    'RetrievalRepository',
    db,
  );
  const retrieval = make(
    'retrieval/retrieval.service',
    'RetrievalService',
    repository,
  );
  const selection = make(
    'chat/services/resource-selection.service',
    'ResourceSelectionService',
    llm,
  );
  const vector = make(
    'chat/services/vector-chunk-selection.service',
    'VectorChunkSelectionService',
    embedding,
    retrieval,
    config,
  );
  const content = make(
    'chat/services/resource-content.service',
    'ResourceContentService',
    retrieval,
    selection,
    vector,
  );
  const notices = make(
    'chat/agent/tools/ziggle/ziggle-notice.client',
    'ZiggleNoticeClient',
    config,
  );
  const web = make(
    'chat/agent/tools/web/web-search.client',
    'WebSearchClient',
    llm,
    config,
  );
  const docsTool = make(
    'chat/agent/tools/search-documents.tool',
    'SearchDocumentsTool',
    content,
  );
  const noticesTool = make(
    'chat/agent/tools/ziggle/search-notices.tool',
    'SearchNoticesTool',
    notices,
  );
  const noticeTool = make(
    'chat/agent/tools/ziggle/get-notice.tool',
    'GetNoticeTool',
    notices,
  );
  const webTool = make(
    'chat/agent/tools/web/search-web.tool',
    'SearchWebTool',
    web,
  );
  const agent = make(
    'chat/agent/agent-loop.service',
    'AgentLoopService',
    llm,
    config,
    docsTool,
    noticesTool,
    noticeTool,
    webTool,
  );
  const transport = make(
    'chat/services/chat-stream.transport',
    'ChatStreamTransport',
    config,
  );
  const noWrites = new Proxy(
    {},
    {
      get: (_, name) => {
        if (name === 'getMessagesForContext') return async () => [];
        return () => {
          throw new Error('Benchmark forbids persistence');
        };
      },
    },
  );
  const orchestration = make(
    'chat/services/chat-orchestration.service',
    'ChatOrchestrationService',
    retrieval,
    llm,
    noWrites,
    noWrites,
    content,
    transport,
    noWrites,
    agent,
    notices,
    web,
  );
  for (const [object, method, label] of [
    [llm, 'callLLM', 'llm.decision'],
    [llm, 'searchWithGoogle', 'web.grounded-generation'],
    [llm, 'searchWithWeb', 'web.responses-generation'],
    [llm, 'generateFinalResponseStream', 'answer.stream-headers'],
    [embedding, 'embedText', 'retrieval.embedding'],
    [retrieval, 'listCatalog', 'retrieval.catalog'],
    [retrieval, 'searchChunksByEmbedding', 'retrieval.vector-sql'],
    [retrieval, 'getContentsByPaths', 'retrieval.contents-sql'],
    [content, 'fetchRelevantResourceContents', 'retrieval.total'],
    [notices, 'searchNotices', 'notices.search'],
    [notices, 'getNoticeBody', 'notices.body'],
    [web, 'search', 'web.total'],
    [agent, 'run', 'research.total'],
  ])
    instrument(object, method, label);
  const question =
    process.argv.slice(3).join(' ') ||
    'GIST 도서관에서 학부생은 책을 몇 권 며칠 빌릴 수 있어?';
  const widgetKeyId = benchmarkWidgetKeyId();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180000);
  started = performance.now();
  const diagnostics = { version: 1 };
  let firstContentMs;
  emit({
    event: 'start',
    question,
    agentEnabled: agent.isEnabled(),
    notices: notices.isEnabledFor(widgetKeyId),
    web: web.isEnabledFor(widgetKeyId),
    maxRounds: env.AGENT_MAX_ROUNDS,
  });
  try {
    const generated = await orchestration.processUserQuestionStream(
      'readonly-benchmark',
      question,
      {
        persistUserMessage: false,
        widgetKeyId,
        diagnostics,
        signal: controller.signal,
        onStep: (step) =>
          emit({
            event: 'step',
            atMs: Math.round(performance.now() - started),
            id: step.id,
            kind: step.kind,
            status: step.status,
            resultCount: step.resultCount,
          }),
      },
    );
    const { AnswerOutputFilter } = require('../src/chat/safety/answer-output');
    const filter = new AnswerOutputFilter(generated.sources);
    const result = await transport.consume(
      generated.stream,
      filter,
      async (delta) => {
        if (delta) firstContentMs ??= Math.round(performance.now() - started);
      },
      controller.signal,
    );
    const {
      maskPersonalInfo,
    } = require('../src/chat/agent/tools/ziggle/notice-text');
    emit({
      event: 'result',
      question,
      totalMs: Math.round(performance.now() - started),
      firstContentMs,
      diagnostics,
      usage: result.usage,
      sourceCount: filter.usedSources().length,
      documentCount: generated.referencedDocumentCount,
      answer: maskPersonalInfo(result.accumulatedContent),
    });
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
async function main() {
  try {
    const command = process.argv[2];
    if (!['stats', 'live', 'web', 'models'].includes(command))
      throw new Error('Expected stats, live, web or models');
    if (command === 'stats' || command === 'live') {
      client = createReadOnlyClient();
      const check = await client`show transaction_read_only`;
      if (check[0].transaction_read_only !== 'on')
        throw new Error('Database is not read-only');
    }
    if (command === 'stats') await stats();
    else if (command === 'live') await live();
    else if (command === 'web') await webOnly();
    else await models();
  } catch (error) {
    emit({ event: 'error', name: error.name, code: error.code });
    process.exitCode = 1;
  } finally {
    await client?.end({ timeout: 2 });
  }
}
if (require.main === module) void main();
module.exports = { main, providerHttp, modelClient, createReadOnlyClient, benchmarkWidgetKeyId };
