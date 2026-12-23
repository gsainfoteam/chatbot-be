// Offline tests: all database and provider access is stubbed.
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const { parseEnv } = require('node:util');
require('ts-node/register/transpile-only');
const { buildDatabaseSslOptions } = require('../src/db/ssl-options');
const source = readFileSync(__dirname + '/benchmark-research.cjs', 'utf8');
function load({ env = {}, dotenv = '', command = 'models', readonly = 'on' } = {}) {
  const events = [], dbOptions = [], queries = [];
  let closed = 0, fetched = 0;
  class Pool {
    constructor(options) { dbOptions.push(options); }
    async query(query) {
      queries.push(query);
      const rows = query.startsWith('show ')
        ? [{ transaction_read_only: readonly }]
        : [{ route: 'research', n: 2 }];
      return { rows };
    }
    async end() { closed++; }
  }
  class ConfigService {
    constructor(values) { this.values = values; }
    get(key) { return this.values[key]; }
  }
  class Adapter {
    constructor(http) { this.http = http; }
    async searchWithWeb() {}
    async searchWithGoogle() {}
  }
  class Fallback {
    constructor(primary, fallback) { this.primary = primary; this.fallback = fallback; }
  }
  const mocks = {
    'ts-node/register/transpile-only': {}, 'reflect-metadata': {},
    'node:fs': { readFileSync: () => dotenv }, 'node:util': { parseEnv },
    pg: { Pool },
    'drizzle-orm/node-postgres': {},
    '@nestjs/config': { ConfigService },
    '@nestjs/common': { Logger: { overrideLogger() {} } },
    '@nestjs/axios': { HttpService: class { constructor(instance) { this.instance = instance; } } },
    axios: { create: () => {
      const instance = { interceptors: {
        request: { use: (fn) => { instance.request = fn; } },
        response: { use: (fn) => { instance.response = fn; } },
      } };
      return instance;
    } },
    '../src/db/ssl-options': { buildDatabaseSslOptions },
    '../src/chat/llm/llm-client.provider': { resolveLlmProviderName: (name) => name === 'openrouter' ? name : 'letsur' },
    '../src/chat/llm/letsur-llm.service': { LetsurLlmService: Adapter },
    '../src/chat/llm/open-router-llm.service': { OpenRouterLlmService: Adapter },
    '../src/chat/llm/fallback-llm.client': { FallbackLlmClient: Fallback },
    '../src/chat/agent/tools/web/web-search.client': {
      WebSearchClient: class { async search() { return { findings: [], queries: [] }; } },
    },
  };
  const process = { env: { LETSUR_AI_GATEWAY_BASE_URL: 'https://gateway.example/v1', ...env }, argv: ['node', 'benchmark', command] };
  const context = { module: { exports: {} }, process, URL, performance, AbortSignal,
    console: { log: (line) => events.push(JSON.parse(line)) },
    fetch: async () => { fetched++; return { ok: true, json: async () => ({ data: [] }) }; },
    require: (id) => { assert.ok(id in mocks, `Unexpected dependency: ${id}`); return mocks[id]; },
  };
  vm.runInNewContext(source, context);
  return { ...context.module.exports, events, dbOptions, queries, process, ConfigService,
    closed: () => closed, fetched: () => fetched };
}
function request(responses = true) {
  return {
    url: 'https://internal-proxy.example/v1/' + (responses ? 'responses' : 'chat/completions'),
    data: responses ? {
      input: [{ role: 'system', content: 'search' }],
      tools: [{ type: 'web_search', filters: { allowed_domains: ['gist.ac.kr'] } }],
      tool_choice: 'required', max_output_tokens: 1500,
    } : { messages: [{ role: 'system', content: 'search' }], tools: [{ googleSearch: {} }], max_tokens: 1500 },
  };
}
test('DB TLS honors dotenv CA and explicit process overrides', () => {
  const h = load({ dotenv: 'DB_SSL=true\nDB_SSL_CA=test-ca\n' });
  h.createReadOnlyClient();
  assert.equal(h.dbOptions[0].ssl.ca, 'test-ca');
  assert.equal(h.dbOptions[0].ssl.rejectUnauthorized, true);
  const override = load({ dotenv: 'DB_SSL=true\nDB_SSL_REJECT_UNAUTHORIZED=false\n', env: { DB_SSL_REJECT_UNAUTHORIZED: 'true' } });
  override.createReadOnlyClient();
  assert.equal(override.dbOptions[0].ssl.rejectUnauthorized, true);
});
test('rejects incompatible Responses style before deleting tools or domain policy', () => {
  const h = load({ env: { BENCHMARK_WEB_TOOL_STYLE: 'web-search-options' } });
  const r = request();
  assert.throws(() => h.providerHttp('letsur').instance.request(r), /not supported for Responses/);
  assert.deepEqual(r.data.tools[0].filters.allowed_domains, ['gist.ac.kr']);
  assert.equal(r.data.tool_choice, 'required');
  const google = h.providerHttp('letsur').instance.request(request(false));
  assert.equal(google.data.tools, undefined);
  assert.equal(google.data.web_search_options.search_context_size, 'medium');
});
for (const responses of [true, false]) test(`official-first and token overrides use ${responses ? 'Responses' : 'Chat Completions'} fields`, () => {
  const h = load({ env: { BENCHMARK_WEB_OFFICIAL_FIRST: 'true', BENCHMARK_WEB_MAX_TOKENS: '300' } });
  const r = h.providerHttp('letsur').instance.request(request(responses));
  assert.match(r.data[responses ? 'input' : 'messages'][0].content, /site:gist.ac.kr/);
  assert.equal(r.data[responses ? 'max_output_tokens' : 'max_tokens'], 300);
  assert.equal(r.data[responses ? 'max_tokens' : 'max_output_tokens'], undefined);
  if (responses) assert.deepEqual(r.data.tools[0].filters.allowed_domains, ['gist.ac.kr']);
});
test('provider identity follows adapters even when both use internal proxy URLs', () => {
  const h = load();
  const { llm } = h.modelClient(new h.ConfigService({ OPEN_ROUTER_API_KEY: 'test' }));
  for (const [adapter, provider] of [[llm.primary, 'letsur'], [llm.fallback, 'openrouter']]) {
    const instance = adapter.http.instance;
    const r = instance.request(request(false));
    instance.response({ config: r, data: {} });
    assert.equal(h.events.filter(event => event.event === 'http').at(-1).provider, provider);
  }
});
test('explicit web widget selection overrides notice default without changing allow lists', () => {
  const h = load({ env: { ZIGGLE_NOTICE_WIDGET_KEY_IDS: 'N', WEB_SEARCH_WIDGET_KEY_IDS: 'W', BENCHMARK_WIDGET_KEY_ID: ' W ' } });
  assert.equal(h.benchmarkWidgetKeyId(), 'W');
  assert.equal(h.process.env.ZIGGLE_NOTICE_WIDGET_KEY_IDS, 'N');
  assert.equal(h.process.env.WEB_SEARCH_WIDGET_KEY_IDS, 'W');
});
for (const command of ['models', 'web']) test(`${command} works without creating a DB connection`, async () => {
  const h = load({ command });
  await h.main();
  assert.equal(h.process.exitCode, undefined);
  assert.equal(h.dbOptions.length, 0);
  assert.equal(h.closed(), 0);
  assert.ok(h.events.some(e => e.event === (command === 'web' ? 'web-result' : 'available-search-models')));
});
for (const command of ['stats', 'live']) test(`${command} refuses a writable connection and closes it`, async () => {
  const h = load({ command, readonly: 'off' });
  await h.main();
  assert.equal(h.process.exitCode, 1);
  assert.deepEqual(h.queries, ['show transaction_read_only']);
  assert.equal(h.dbOptions[0].options, '-c default_transaction_read_only=on');
  assert.equal(h.dbOptions[0].statement_timeout, 15000);
  assert.equal(h.dbOptions[0].connectionTimeoutMillis, 10000);
  assert.equal(h.dbOptions[0].application_name, 'chatbot-research-readonly-benchmark');
  assert.equal(h.closed(), 1);
});
test('stats executes only after read-only confirmation', async () => {
  const h = load({ command: 'stats' });
  await h.main();
  assert.equal(h.process.exitCode, undefined);
  assert.equal(h.queries.length, 2);
  assert.match(h.queries[1], /with recent/);
  const summary = h.events.find(e => e.event === 'historical-summary');
  assert.deepEqual(summary?.rows, [{ route: 'research', n: 2 }]);
  assert.equal(h.closed(), 1);
});
