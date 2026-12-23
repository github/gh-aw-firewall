'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { once } = require('events');
const { createInterface } = require('readline');
const { setupServerTestEnv, getStructuredLogs } = require('./test-helpers/server-mock-factories');

let mockGithubBackend = false;
jest.mock('./providers/copilot-auth', () => {
  const actual = jest.requireActual('./providers/copilot-auth');
  return {
    ...actual,
    isGithubCopilotCatalogTarget: target => mockGithubBackend || actual.isGithubCopilotCatalogTarget(target),
  };
});

jest.mock('./model-reasoning', () => {
  const actual = jest.requireActual('./model-reasoning');
  return {
    ...actual,
    getReasoningScope(provider, targetHost, targetScheme, req) {
      if (mockGithubBackend && provider === 'copilot') {
        return actual.getReasoningScope(provider, 'api.githubcopilot.com', 'https', req);
      }
      return actual.getReasoningScope(provider, targetHost, targetScheme, req);
    },
  };
});

jest.mock('./otel', () => ({
  startRequestSpan: () => ({ setAttribute() {}, setAttributes() {}, addEvent() {} }),
  setTokenAttributes() {},
  setBudgetAttributes() {},
  endSpan() {},
  endSpanError() {},
}));

let OpenAI;
if (Number(process.versions.node.split('.')[0]) >= 22) {
  try {
    ({ OpenAI } = require('openai'));
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
  }
}
const hasDecisionsSdk = typeof OpenAI === 'function' &&
  typeof new OpenAI({ apiKey: 'awf-placeholder' }).decisions?.create === 'function';
const sdkTest = hasDecisionsSdk ? test : test.skip;
const routerTest = process.env.AWF_TEST_ROUTER ? test : test.skip;
const legacyRouterTest = process.env.AWF_TEST_LEGACY_ROUTER ? test : test.skip;

async function startFixtureRouter(binary, tables) {
  const listener = http.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));

  const child = spawn(binary, ['--routing-tables', tables, 'serve', '--bind', `127.0.0.1:${port}`, '--log-level', 'info'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, OTEL_SDK_DISABLED: 'true' },
  });
  const lines = createInterface({ input: child.stderr });
  let diagnostics = '';
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      lines.once('close', () => reject(new Error(`Fixture router did not start:\n${diagnostics}`)));
      lines.on('line', line => {
        diagnostics += `${line}\n`;
        if (line.includes('"msg":"listening"')) resolve();
      });
    });
  } catch (error) {
    child.kill();
    throw error;
  }
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, 'close');
      child.kill();
      await closed;
    },
  };
}

const questions = [
  { type: 'predicate', name: 'correct', instructions: 'Is the answer correct?' },
  { type: 'choice', name: 'route', instructions: 'Choose a route.', choices: [{ value: false }, { value: 'false' }] },
  { type: 'score', name: 'quality', instructions: 'Rate quality.', levels: [{ label: 'poor' }, { label: 'good' }] },
];
const decision = {
  model: 'gpt-6-luna',
  answers: [
    { type: 'predicate', name: 'correct', probability: 0.95 },
    { type: 'choice', name: 'route', choice: false, confidence: 0.9,
      probabilities: [{ value: false, probability: 0.9 }, { value: 'false', probability: 0.1 }] },
    { type: 'score', name: 'quality', score: 0.8, confidence: 0.8,
      probabilities: [{ label: 'poor', value: 0, probability: 0.2 }, { label: 'good', value: 1, probability: 0.8 }] },
  ],
  usage: {
    input_tokens: 1000, output_tokens: 50, total_tokens: 1050,
    input_tokens_details: { cached_tokens: 400, cache_write_tokens: 300 },
    output_tokens_details: { reasoning_tokens: 20 },
  },
};

describe('OpenAI Decisions HTTP conformance', () => {
  const envKeys = ['AWF_ALLOWED_MODELS', 'AWF_DISALLOWED_MODELS', 'AWF_TOKEN_LOG_DIR', 'AWF_MAX_AI_CREDITS', 'AWF_MAX_RUNS', 'AWF_DEFAULT_AI_CREDITS_PRICING', 'HTTP_PROXY'];
  const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  let proxy;
  let upstream;
  let baseURL;
  let requests;
  let respond;
  let proxyCore;
  let closeLogStream;
  let tokenLogDir;
  let runtimeCatalogue;

  setupServerTestEnv(() => {
    delete process.env.HTTP_PROXY;
    process.env.AWF_ALLOWED_MODELS = JSON.stringify([
      'openai/gpt-6-luna', 'openai/gpt-6-sol', 'copilot/gpt-6-luna', 'copilot/gpt-6-luna-decisions', 'copilot/private-model',
      'copilot/microsoft-decision-1-1', 'copilot/gpt-5.4-mini', 'copilot/gpt-5.4',
    ]);
    process.env.AWF_DISALLOWED_MODELS = JSON.stringify(['openai/gpt-6-sol']);
    tokenLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-decisions-'));
    process.env.AWF_TOKEN_LOG_DIR = tokenLogDir;
    proxyCore = require('./proxy-request');
    runtimeCatalogue = require('./runtime-model-catalog');
    ({ closeLogStream } = require('./token-tracker'));
  });

  function listen(server) {
    return new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  }

  beforeEach(async () => {
    delete process.env.AWF_MAX_AI_CREDITS;
    delete process.env.AWF_MAX_RUNS;
    delete process.env.AWF_DEFAULT_AI_CREDITS_PRICING;
    mockGithubBackend = false;
    runtimeCatalogue.clearRuntimeModels();
    proxyCore.resetAiCreditsGuardForTests();
    proxyCore.resetMaxRunsGuardForTests();
    requests = [];
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(decision));
    };
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        requests.push({ url: req.url, headers: req.headers, body });
        respond(req, res);
      });
    });
    await listen(upstream);
    await startProxy();
  });

  async function startProxy(env = {}) {
    const { createOpenAIAdapter } = require('./providers/openai');
    const { rewriteModelInBody } = require('./model-body-rewriter');
    const adapter = createOpenAIAdapter({
      OPENAI_API_KEY: 'trusted-sidecar-placeholder',
      OPENAI_API_TARGET: `http://127.0.0.1:${upstream.address().port}`,
      OPENAI_API_BASE_PATH: '/v1',
      ...env,
    }, {
      bodyTransform: body => rewriteModelInBody(body, 'openai',
        { grader: ['openai/gpt-6-luna'] }, { openai: ['gpt-6-luna'] }, { enabled: false })?.body || null,
    });
    await startProviderProxy(adapter);
  }

  async function startCopilotProxy(token, githubBackend = false, purpose) {
    await new Promise(resolve => proxy.close(resolve));
    mockGithubBackend = githubBackend;
    const { createCopilotAdapter } = require('./providers/copilot');
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: token,
      COPILOT_API_TARGET: `http://127.0.0.1:${upstream.address().port}`,
    });
    await startProviderProxy(adapter, purpose);
    return adapter;
  }

  async function startProviderProxy(adapter, purpose) {
    const { createProviderServer } = require('./server-factory');
    proxy = createProviderServer(adapter, {
      handleManagementEndpoint: () => false,
      checkRateLimit: proxyCore.checkRateLimit,
      proxyRequest(req, ...args) {
        if (purpose) req.awfRequestContext = { purpose };
        return proxyCore.proxyRequest(req, ...args);
      },
      proxyWebSocket: proxyCore.proxyWebSocket,
    });
    await listen(proxy);
    baseURL = `http://127.0.0.1:${proxy.address().port}/v1`;
  }

  async function post(endpoint, body, { headers = {}, query, signal } = {}) {
    const url = new URL(baseURL + endpoint);
    for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, value);
    const response = await fetch(url, {
      method: 'POST', body: JSON.stringify(body), signal,
      headers: { 'content-type': 'application/json', authorization: ['Bearer', 'agent-placeholder'].join(' '), ...headers },
    });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error('Proxy rejected request'), { status: response.status, error: result.error });
    return result;
  }

  afterEach(async () => {
    for (const server of [proxy, upstream]) {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    await closeLogStream();
    jest.restoreAllMocks();
  });

  afterAll(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    fs.rmSync(tokenLogDir, { recursive: true, force: true });
  });

  sdkTest('client.decisions.create preserves typed questions and the native response', async () => {
    const client = new OpenAI({ baseURL, apiKey: 'agent-placeholder', maxRetries: 0 });
    expect(await client.decisions.create({ model: 'gpt-6-luna', input: 'Evidence', questions })).toEqual(decision);
    expect(requests[0].url).toBe('/v1/decisions');
    expect(JSON.parse(requests[0].body).questions).toEqual(questions);
    expect(requests[0].headers.authorization).toBe(['Bearer', 'trusted-sidecar-placeholder'].join(' '));
  });

  test('preserves a single predicate and injects only sidecar credentials', async () => {
    const result = { ...decision, answers: [decision.answers[0]] };
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    };
    const body = { model: 'gpt-6-luna', input: 'Evidence', questions: [questions[0]] };
    expect(await post('/decisions', body, {
      headers: { 'api-key': 'untrusted-placeholder', 'x-api-key': 'untrusted-placeholder' },
    })).toEqual(result);
    expect(requests[0].url).toBe('/v1/decisions');
    expect(JSON.parse(requests[0].body)).toEqual(body);
    expect(requests[0].headers.authorization).toBe(['Bearer', 'trusted-sidecar-placeholder'].join(' '));
    expect(requests[0].headers['api-key']).toBeUndefined();
    expect(requests[0].headers['x-api-key']).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('trusted-sidecar-placeholder');
  });

  test.each(['github_pat_', 'gho_', 'ghs_'])('Copilot Decisions forwards the configured %s token without exchanging it', async prefix => {
    const token = prefix + 'sidecar-placeholder';
    await startCopilotProxy(token);
    const logs = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const body = { model: 'gpt-6-luna', input: 'Private evaluation evidence', questions };
    expect(await post('/decisions', body, {
      headers: { 'api-key': 'untrusted-placeholder', 'x-api-key': 'untrusted-placeholder' },
    })).toEqual(decision);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('/v1/decisions');
    expect(JSON.parse(requests[0].body)).toEqual(body);
    expect(requests[0].headers.authorization).toBe(['Bearer', token].join(' '));
    expect(requests[0].headers['api-key']).toBeUndefined();
    expect(requests[0].headers['x-api-key']).toBeUndefined();
    expect(logs.mock.calls.map(([line]) => line).join('')).not.toMatch(/sidecar-placeholder|Private evaluation evidence/);
  });

  test.each([400, 401, 403, 422, 429])('Copilot Decisions preserves plain-text upstream %s and logs a safe PAT reason', async status => {
    const token = 'github_pat_' + 'sidecar-placeholder';
    await startCopilotProxy(token);
    const logs = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const rejection = 'checking third-party user token: bad request: Personal Access Tokens are not supported for this endpoint';
    const errorBody = [rejection, ['authorization', ['Bearer', 'upstream-placeholder'].join(' ')].join('=')].join('\n');
    respond = (_req, res) => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'retry-after': '2' });
      res.write(errorBody.slice(0, 50));
      res.end(errorBody.slice(50));
    };
    const response = await fetch(`${baseURL}/decisions`, {
      method: 'POST', body: JSON.stringify({ model: 'gpt-6-luna', input: 'Evidence', questions }),
      headers: { authorization: ['Bearer', 'agent-placeholder'].join(' ') },
    });
    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('retry-after')).toBe('2');
    expect(await response.text()).toBe(errorBody);
    expect(requests).toHaveLength(1);
    expect(requests[0].headers.authorization).toBe(['Bearer', token].join(' '));
    const errors = getStructuredLogs(logs, 'upstream_error_response');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      level: 'warn', provider: 'copilot', endpoint: '/v1/decisions', status,
      reason_code: 'pat_unsupported', response_transformed: false,
    });
    expect(errors[0].response_body).toContain('Personal Access Tokens are not supported for this endpoint');
    expect(errors[0].response_body).toContain('[REDACTED]');
    expect(logs.mock.calls.map(([line]) => line).join('')).not.toMatch(/sidecar-placeholder|upstream-placeholder/);
  });

  test('preserves typed questions, conversation history, JSON, images, and cache metadata', async () => {
    const body = {
      model: 'gpt-6-luna',
      input: [
        { role: 'system', content: 'Evaluate the evidence.' },
        { role: 'assistant', content: 'Previous answer.' },
        { role: 'user', content: [
          { type: 'input_text', text: 'Private evaluation evidence', prompt_cache_breakpoint: { mode: 'explicit' } },
          { type: 'input_json', json: { correct: true, nested: [1, false] } },
          { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=', detail: 'low' },
        ] },
        { type: 'function_call', name: 'lookup', arguments: '{}', call_id: 'call-1' },
        { type: 'function_call_output', call_id: 'call-1', output: 'Evidence from lookup' },
      ],
      questions,
      prompt_cache_key: 'private-cache-partition',
      prompt_cache_options: { mode: 'explicit', ttl: '30m' },
    };
    const logs = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await post('/decisions', body)).toEqual(decision);
    expect(JSON.parse(requests[0].body)).toEqual(body);
    expect(logs.mock.calls.map(([line]) => line).join('')).not.toMatch(/Private evaluation evidence|private-cache-partition|trusted-sidecar-placeholder/);
    await closeLogStream();
    const records = fs.readFileSync(path.join(tokenLogDir, 'token-usage.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    expect(records.at(-1)).toEqual(expect.objectContaining({
      provider: 'openai', model: 'gpt-6-luna', input_tokens: 1000,
      output_tokens: 50, cache_read_tokens: 400, cache_write_tokens: 300,
    }));
  });

  test('honors an Azure-compatible base path, query string, and configured api-key injection', async () => {
    await new Promise(resolve => proxy.close(resolve));
    await startProxy({ OPENAI_API_BASE_PATH: '/openai/v1', AWF_OPENAI_AUTH_HEADER: 'api-key' });
    baseURL = baseURL.replace(/\/v1$/, '');
    await post('/decisions', { model: 'gpt-6-luna', input: 'Evidence', questions }, {
      query: { 'api-version': 'test' },
      headers: { 'api-key': 'untrusted-placeholder' },
    });
    expect(requests[0].url).toBe('/openai/v1/decisions?api-version=test');
    expect(requests[0].headers['api-key']).toBe('trusted-sidecar-placeholder');
    expect(requests[0].headers.authorization).toBeUndefined();
  });

  test('forwards the maximum 400-question batch without splitting or dropping answers', async () => {
    const batch = Array.from({ length: 400 }, (_, index) => ({ ...questions[0], name: `q-${index}` }));
    const answers = batch.map(question => ({ ...decision.answers[0], name: question.name }));
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...decision, answers }));
    };
    expect((await post('/decisions', { model: 'gpt-6-luna', input: 'Evidence', questions: batch })).answers).toEqual(answers);
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0].body).questions).toEqual(batch);
  });

  test.each(['gpt-5.4', 'gpt-6-sol', 'anthropic/gpt-6-luna'])('rejects policy-disallowed model %s before forwarding', async model => {
    await expect(post('/decisions', { model, input: 'Evidence', questions }))
      .rejects.toMatchObject({ status: 403, error: { type: 'model_policy_violation' } });
    expect(requests).toHaveLength(0);
  });

  test.each(['grader', 'openai/gpt-6-luna'])('uses existing alias/prefix resolution for %s', async model => {
    await post('/decisions', { model, input: 'Evidence', questions });
    expect(JSON.parse(requests[0].body).model).toBe('gpt-6-luna');
  });

  test('accounts for all token classes once and enforces the shared AI-credit budget', async () => {
    process.env.AWF_MAX_AI_CREDITS = '0.009';
    const logs = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await post('/decisions', { model: 'gpt-6-luna', input: 'Evidence', questions });
    expect(getStructuredLogs(logs, 'token_budget_usage')).toEqual([
      expect.objectContaining({ ai_credits_this_response: 0.00965, ai_credits_total: 0.00965 }),
    ]);
    await expect(post('/decisions', { model: 'gpt-6-luna', input: 'Evidence', questions }))
      .rejects.toMatchObject({ status: 403, error: { type: 'ai_credits_limit_exceeded' } });
    expect(requests).toHaveLength(1);
  });

  test('Copilot Decisions returning ordinary Luna remains visibly unpriced, not free', async () => {
    await startCopilotProxy('gho_' + 'sidecar-placeholder', true);
    const logs = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await post('/decisions', {
      model: 'gpt-6-luna-decisions', input: 'Private evaluation evidence', questions,
    })).toEqual(decision);
    expect(getStructuredLogs(logs, 'unsupported_endpoint_ai_credits_pricing')).toEqual([
      expect.objectContaining({
        provider: 'copilot', endpoint: 'decisions', reason: 'no_supported_scoped_tariff',
      }),
    ]);
    expect(getStructuredLogs(logs, 'token_budget_usage')).toEqual([]);
    await closeLogStream();
    const records = fs.readFileSync(path.join(tokenLogDir, 'token-usage.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const record = records.at(-1);
    expect(record).toMatchObject({
      provider: 'copilot', model: 'gpt-6-luna', input_tokens: 1000, output_tokens: 50,
      cache_read_tokens: 400, cache_write_tokens: 300, path: '/v1/decisions',
    });
    expect(record).not.toHaveProperty('ai_credits_this_response');
    expect(logs.mock.calls.map(([line]) => line).join('')).not.toMatch(/Private evaluation evidence/);
    expect(proxyCore.getAiCreditsReflectState().total).toBe(0);
  });

  test('GitHub Decisions preflight warns for the dedicated model even without response usage', async () => {
    await startCopilotProxy('gho_' + 'sidecar-placeholder', true);
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'gpt-6-luna' }));
    };
    const logs = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await post('/decisions', { model: 'gpt-6-luna-decisions', input: 'Evidence', questions });
    expect(getStructuredLogs(logs, 'unsupported_endpoint_ai_credits_pricing')).toHaveLength(1);
    expect(getStructuredLogs(logs, 'token_budget_usage')).toEqual([]);
  });

  test.each([
    ['decisions', 'gpt-6-luna-decisions', 'gpt-6-luna', 50, 'routing_classification'],
    ['systemone', 'microsoft-decision-1-1', 'microsoft-decision-1.1', 4, undefined],
  ])('keeps unpriced %s usage separate from zero-priced classification', async (endpoint, model, echo, output, purpose) => {
    process.env.AWF_DEFAULT_AI_CREDITS_PRICING = JSON.stringify({ input: 2, cachedInput: 0, cacheWrite: 0, output: 4 });
    await startCopilotProxy('gho_' + 'sidecar-placeholder', true, purpose);
    const logs = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: echo, usage: { input_tokens: 100, output_tokens: output } }));
    };

    await post(`/${endpoint}`, { model });
    expect(requests[0].url).toBe(`/v1/${endpoint}`);
    expect(getStructuredLogs(logs, 'unsupported_endpoint_ai_credits_pricing')).toEqual([
      expect.objectContaining({ provider: 'copilot', endpoint, reason: 'no_supported_scoped_tariff' }),
    ]);
    expect(getStructuredLogs(logs, 'token_budget_usage')).toEqual([]);
    await closeLogStream();
    const records = fs.readFileSync(path.join(tokenLogDir, 'token-usage.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const record = records.at(-1);
    expect(record).toMatchObject({
      provider: 'copilot', model: purpose ? model : echo, input_tokens: 100, output_tokens: output,
      path: `/v1/${endpoint}`,
    });
    expect(record).not.toHaveProperty('ai_credits_this_response');
  });

  test('records an explicit zero for guarded System One classification, even with prior agent usage', async () => {
    process.env.AWF_MAX_AI_CREDITS = '1';
    const adapter = await startCopilotProxy('ghs_' + 'offline-placeholder', true);
    const executor = require('./routing-provider-executor').createRoutingProviderExecutor({
      getAdapter: () => adapter, proxyRequest: proxyCore.proxyRequest, checkRateLimit: proxyCore.checkRateLimit,
    });
    let agentInput = 100;
    respond = (req, res) => {
      const body = req.url === '/v1/systemone'
        ? { model: 'microsoft-decision-1.1', usage: { input_tokens: 10000, output_tokens: 4 } }
        : { model: 'gpt-5.4-mini', usage: { input_tokens: agentInput, output_tokens: 10 } };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    };
    const runClassifier = () => executor.execute({
      provider: 'copilot', purpose: 'routing_classification', path: '/v1/systemone',
      body: { model: 'microsoft-decision-1-1' },
    });
    await post('/responses', { model: 'gpt-5.4-mini' });
    const before = proxyCore.getAiCreditsReflectState().total;
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(1);
    await expect(runClassifier()).resolves.toMatchObject({ statusCode: 200 });
    expect(proxyCore.getAiCreditsReflectState().total).toBe(before);
    await closeLogStream();
    const record = fs.readFileSync(path.join(tokenLogDir, 'token-usage.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).at(-1);
    expect(record).toMatchObject({
      provider: 'copilot', model: 'microsoft-decision-1-1', path: '/v1/systemone', purpose: 'routing_classification',
      input_tokens: 10000, output_tokens: 4, ai_credits_this_response: 0, ai_credits_total: before,
      ai_credits_pricing_source: 'endpoint_policy', ai_credits_fallback_pricing_used: false,
    });

    agentInput = 1_000_000;
    await post('/responses', { model: 'gpt-5.4-mini' });
    expect(proxyCore.getAiCreditsReflectState().total).toBeGreaterThan(1);
    const blocked = await runClassifier();
    expect(blocked.statusCode).toBe(403);
    expect(JSON.parse(blocked.body).error.type).toBe('ai_credits_limit_exceeded');
    expect(requests.map(({ url }) => url)).toEqual(['/v1/responses', '/v1/systemone', '/v1/responses']);
  });

  routerTest.each([
    'success', 'refusal', 'rate limit', 'endpoint rejection', 'string endpoint rejection', 'oversized response', 'v3 empty decision order',
    'Copilot Luna', 'Copilot Luna endpoint rejection', 'native Luna refusal',
  ])('routes offline through the Go router and guarded proxy with %s', assertOfflineRouting, 15_000);
  legacyRouterTest('routes offline through the Go router and guarded proxy with v2 tables',
    () => assertOfflineRouting('v2 tables'), 15_000);

  async function assertOfflineRouting(outcome) {
    const { createRoutingController } = require('./routing-controller');
    const { createRoutingCatalogue } = require('./routing-catalogue');
    const { createRoutingProviderExecutor } = require('./routing-provider-executor');
    const { createRoutingRouterClient } = require('./routing-router-client');
    const { createOpenAIAdapter } = require('./providers/openai');
    const { rankings } = require('../router/routing/cost-balanced.json');
    const legacy = outcome === 'v2 tables';
    const eligible = !legacy && outcome !== 'v3 empty decision order';
    const native = outcome === 'native Luna refusal';
    const luna = native || outcome.startsWith('Copilot Luna');
    const endpointRejection = outcome === 'endpoint rejection' || outcome === 'Copilot Luna endpoint rejection';
    const metered = eligible && outcome !== 'rate limit';
    const provider = native ? 'openai' : 'copilot';
    const canonical = native ? 'openai' : 'github-copilot';
    const wireModel = native ? 'gpt-6-luna' : luna ? 'gpt-6-luna-decisions' : 'microsoft-decision-1-1';
    const decisionPath = luna ? '/v1/decisions' : '/v1/systemone';
    const decisionOrder = eligible ? [`${canonical}/${wireModel}`] : [];
    if (eligible && !luna) decisionOrder.push('github-copilot/gpt-6-luna-decisions');
    const executable = legacy
      ? process.env.AWF_TEST_LEGACY_ROUTER
      : process.env.AWF_TEST_ROUTER;
    const models = native ? [wireModel] : ['gpt-5.4-mini', 'gpt-5.4'];
    const efforts = native ? ['low', 'medium'] : ['low'];
    const classifierOrder = models.flatMap(id => efforts.map(effort => `${canonical}/${id}:${effort}`));
    const scope = { provider, channel: native ? 'native-api' : 'copilot-api' };
    const success = outcome === 'success' || outcome === 'Copilot Luna';
    if (outcome === 'success') process.env.AWF_MAX_AI_CREDITS = '1';
    const adapter = native
      ? createOpenAIAdapter({ OPENAI_API_KEY: 'native-offline-placeholder' })
      : await startCopilotProxy('gho_' + 'offline-placeholder', true);
    const catalogue = createRoutingCatalogue({
      getAdapter: name => name === provider ? adapter : null,
      getDiscoveredModels: () => native ? models : [...models, 'microsoft-decision-1-1', 'gpt-6-luna-decisions'],
      getRuntimeModels: () => [...models.map(id => ({
        id, scope, ...(native ? {} : { supportedEndpoints: ['/responses'] }),
        supportedReasoningEfforts: efforts,
        capabilities: { limits: { max_context_window_tokens: 128_000 } },
      })), ...(luna && !native ? [{
        id: wireModel, scope, supportedEndpoints: ['/v1/decisions'],
        capabilities: { limits: { max_context_window_tokens: 1_000_000 } },
      }] : [])],
    });
    const executor = createRoutingProviderExecutor({
      getAdapter: name => name === provider ? adapter : null,
      proxyRequest: native ? (req, res, host, headers, name, basePath) => {
        expect(host).toBe('api.openai.com');
        return proxyCore.proxyRequest(req, res, `127.0.0.1:${upstream.address().port}`, headers, name, basePath, null, null, 'http');
      } : proxyCore.proxyRequest,
      checkRateLimit: proxyCore.checkRateLimit,
    });
    const classification = {
      labels: { task_type: 'fix', scope: 'local', task_complexity: 'easy' },
      mode: success ? 'robust' : 'balanced',
    };
    respond = (req, res) => {
      const headers = { 'content-type': 'application/json' };
      if (req.url !== decisionPath) {
        res.writeHead(200, headers).end(JSON.stringify({
          model: models[0], output_text: JSON.stringify(classification), usage: { input_tokens: 50, output_tokens: 10 },
        }));
        return;
      }
      const body = luna ? { model: decision.model, usage: decision.usage }
        : { model: 'microsoft-decision-1.1', usage: { input_tokens: 100, output_tokens: 4 } };
      if (outcome === 'rate limit') {
        res.writeHead(429, headers).end('{"message":"Too many requests"}');
      } else if (endpointRejection) {
        res.writeHead(404, headers).end(JSON.stringify({ ...body, error: { code: 'model_not_found' } }));
      } else if (outcome === 'string endpoint rejection') {
        res.writeHead(400, headers).end(JSON.stringify({ ...body, error: 'The requested model is not supported' }));
      } else if (outcome === 'oversized response') {
        res.writeHead(200, headers);
        res.write(`{"pad":"${'x'.repeat(1_048_576)}",`);
        setImmediate(() => res.end(JSON.stringify(body).slice(1)));
      } else if (luna) {
        const answers = Object.entries({ ...classification.labels, mode: classification.mode }).reverse()
          .map(([name, choice]) => native && name === 'task_type'
            ? { name, type: 'refusal' } : { name, type: 'choice', choice });
        res.writeHead(200, headers).end(JSON.stringify({ ...body, answers }));
      } else {
        const answers = success ? Object.fromEntries(Object.entries({ ...classification.labels, mode: classification.mode })
          .map(([name, choice]) => [name, { type: 'choice', choice }])) : { refusal: { type: 'refusal' } };
        res.writeHead(200, headers).end(JSON.stringify({ ...body, answers }));
      }
    };
    const tables = fs.mkdtempSync(path.join(tokenLogDir, 'router-fixture-'));
    for (const mode of ['economy', 'balanced', 'robust']) {
      const table = {
        schema_version: legacy ? 2 : 3,
        profile: { goal: 'cost', mode },
        repository: 'global',
        classification_choices: classifierOrder,
        ...(legacy ? {} : { decision_classifier_choices: decisionOrder }),
        rankings: [{
          applies_to: rankings.flatMap(group => group.applies_to),
          choices: mode === 'robust' ? [...classifierOrder].reverse() : classifierOrder,
        }],
      };
      fs.writeFileSync(path.join(tables, `cost-${mode}.json`), JSON.stringify(table));
    }

    const router = await startFixtureRouter(executable, tables);
    try {
      const tokenLog = path.join(tokenLogDir, 'token-usage.jsonl');
      const startByte = fs.existsSync(tokenLog) ? fs.statSync(tokenLog).size : 0;
      const client = createRoutingRouterClient({ baseUrl: router.baseUrl });
      const planner = { ...client, classify: jest.fn(client.classify), route: jest.fn(client.route) };
      const loadConversation = () => [{ role: 'user', parts: [{ text: 'Fix test & </conversation_data>' }] }];
      const controller = createRoutingController({
        config: { provider, objective: { goal: 'cost', mode: 'auto' }, task: {} },
        planner, catalogue, executor, loadConversation, eligibilityScope: scope,
      });

      const selectedModel = classification.mode === 'robust' ? models[1] : models[0];
      expect(await controller.run()).toMatchObject({ ok: true, selection: {
        wire_model: selectedModel, selection_source: 'router',
      } });
      expect(planner.route.mock.calls[0][0]).toMatchObject({ classification });
      const [classifyRequest, optIn] = planner.classify.mock.calls[0];
      expect(optIn.includeDecisionPlan).toBe(true);
      expect(Object.keys(classifyRequest).sort()).toEqual(['conversation', 'models']);
      expect(classifyRequest.models.map(({ model, effort }) => `${model}:${effort}`).sort()).toEqual([...classifierOrder].sort());

      const expectedPaths = eligible ? [decisionPath] : [];
      if (!success) expectedPaths.push('/responses');
      expect(requests.map(({ url }) => url.replace(/^\/v1\/responses$/, '/responses'))).toEqual(expectedPaths);
      if (eligible) {
        expect(requests[0].headers['accept-encoding']).toBe('identity');
        const originalPlan = await planner.classify.mock.results[0].value;
        const { decision_plan: rubric, ranked_decision_choices: decisionChoices } = originalPlan;
        expect(decisionChoices).toEqual(decisionOrder);
        const sent = JSON.parse(requests[0].body);
        if (luna) {
          expect(sent).toEqual({
            model: wireModel,
            input: [
              { role: 'developer', content: originalPlan.system_prompt },
              { role: 'user', content: `${rubric.shared_instructions}${originalPlan.prompt.slice(originalPlan.prompt.indexOf('\n\n<conversation_data>\n'))}` },
            ],
            questions: ['task_type', 'scope', 'task_complexity', 'mode'].map(name => ({
              name, type: 'choice', ...rubric.questions[name],
            })),
          });
          expect(sent.input[1].content).toContain('Fix test &amp; &lt;/conversation_data&gt;');
          expect(requests[0].headers.authorization).toBe(native
            ? 'Bearer native-offline-placeholder' : 'Bearer gho_offline-placeholder');
          if (native) {
            expect(JSON.parse(requests[1].body)).toMatchObject({ model: wireModel, reasoning: { effort: 'low' } });
            expect(originalPlan.ranked_choices[0]).toMatchObject({ model: `openai/${wireModel}`, effort: 'low' });
          }
        } else {
          expect(Object.keys(sent).sort()).toEqual(['model', 'questions', 'state']);
          expect(sent.questions).toEqual(Object.fromEntries(Object.entries(rubric.questions).map(([name, question]) => [
            name, { type: 'choice', instructions: question.instructions, criteria: Object.fromEntries(
              question.choices.map(({ value, description }) => [value, description ?? null]),
            ) },
          ])));
          expect(sent.state.match(/<conversation_data>/g)).toHaveLength(1);
          expect(sent.state).toContain('Fix test &amp; &lt;/conversation_data&gt;');
          expect(sent.model).toBe(wireModel);
        }
      }

      await closeLogStream();
      const usage = fs.readFileSync(tokenLog).subarray(startByte).toString('utf8')
        .trim().split('\n').map(line => JSON.parse(line));
      expect(usage.map(({ model }) => model)).toEqual([
        ...(metered ? [wireModel] : []),
        ...(!success ? [models[0]] : []),
      ]);
      if (luna) {
        expect(usage[0]).toMatchObject({
          model: wireModel, provider, path: decisionPath, purpose: 'routing_classification',
          input_tokens: 1000, output_tokens: 50, cache_read_tokens: 400, cache_write_tokens: 300, reasoning_tokens: 20,
          status: endpointRejection ? 404 : 200,
        });
        expect(usage[0]).not.toHaveProperty('ai_credits_this_response');
      } else if (metered) expect(usage[0]).toMatchObject({
        model: wireModel, provider, path: decisionPath,
        purpose: 'routing_classification', input_tokens: 100, output_tokens: 4,
        ai_credits_this_response: 0, ai_credits_total: 0, ai_credits_pricing_source: 'endpoint_policy',
      });
    } finally {
      await router.stop();
    }
  }

  test('does not track non-2xx usage on direct System One traffic', async () => {
    await startCopilotProxy('gho_' + 'offline-placeholder', true);
    const logs = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    respond = (_req, res) => res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
      error: { code: 'unsupported_api_for_model' }, usage: { input_tokens: 100, output_tokens: 4 },
    }));
    await expect(post('/systemone', { model: 'microsoft-decision-1-1' })).rejects.toMatchObject({ status: 400 });
    expect(requests.map(({ url }) => url)).toEqual(['/v1/systemone']);
    expect(getStructuredLogs(logs, 'token_usage')).toEqual([]);
  });

  test.each([
    ['/responses', 'microsoft-decision-1-1'],
    ['/messages', 'microsoft-decision-1-1'],
    ['/systemone', 'gpt-6-luna-decisions'],
    ['/decisions', 'gpt-6-luna'],
  ])('rejects unsupported GitHub Copilot pair %s / %s before dispatch', async (endpoint, model) => {
    await startCopilotProxy('gho_' + 'sidecar-placeholder', true);
    await expect(post(endpoint, { model })).rejects.toMatchObject({
      status: 400, error: { code: 'unsupported_endpoint_for_model' },
    });
    expect(requests).toHaveLength(0);
  });

  test('keeps the existing invocation limit behavior for custom System One deployments', async () => {
    process.env.AWF_MAX_RUNS = '1';
    await startCopilotProxy('gho_' + 'sidecar-placeholder');
    await post('/systemone', { model: 'private-model' });
    await post('/systemone', { model: 'private-model' });
    expect(requests.map(request => request.url)).toEqual(['/v1/systemone', '/v1/systemone']);
  });

  test('live Copilot discovery overrides maintained endpoint support but does not authorize agent use', async () => {
    await startCopilotProxy('gho_' + 'sidecar-placeholder', true);
    const model = 'microsoft-decision-1-1';
    const records = runtimeCatalogue.parseProviderModelMetadata('copilot', {
      data: [{ id: model, supported_endpoints: ['/responses'] }],
    }, { scope: { provider: 'copilot', channel: 'copilot-api' } });
    runtimeCatalogue.replaceRuntimeModels('copilot', records);
    for (const endpoint of ['/systemone', '/responses']) {
      await expect(post(endpoint, { model })).rejects.toMatchObject({
        status: 400, error: { code: 'unsupported_endpoint_for_model' },
      });
    }
    expect(requests).toHaveLength(0);
  });

  test('rejects a decision-only model identified by a Responses upgrade', async () => {
    await startCopilotProxy('gho_' + 'sidecar-placeholder', true);
    const result = await new Promise((resolve, reject) => {
      const req = http.get(`${baseURL}/responses?model=microsoft-decision-1-1`, {
        headers: { Connection: 'Upgrade', Upgrade: 'websocket' },
      }, res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
        res.on('error', reject);
      });
      req.on('error', reject);
    });
    expect(result).toMatchObject({ status: 400, body: { error: { code: 'unsupported_endpoint_for_model' } } });
    expect(requests).toHaveLength(0);
  });

  test('custom Copilot backend charges configured Decisions prices and enforces the budget', async () => {
    process.env.AWF_DEFAULT_AI_CREDITS_PRICING = JSON.stringify({
      input: 2, cachedInput: 0, cacheWrite: 0, output: 4,
    });
    process.env.AWF_MAX_AI_CREDITS = '0.001';
    await startCopilotProxy('gho_' + 'sidecar-placeholder');
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...decision, model: 'private-model' }));
    };
    const logs = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await post('/decisions', { model: 'private-model', input: 'Evidence', questions });
    expect(getStructuredLogs(logs, 'unsupported_endpoint_ai_credits_pricing')).toEqual([]);
    expect(getStructuredLogs(logs, 'token_budget_usage')).toHaveLength(1);
    expect(proxyCore.getAiCreditsReflectState().total).toBeGreaterThan(0);
    await expect(post('/decisions', { model: 'private-model', input: 'Evidence', questions }))
      .rejects.toMatchObject({ status: 403, error: { type: 'ai_credits_limit_exceeded' } });
  });

  test.each([
    '/v1/decisions',
    '/v1\\decisions',
    '/v1/./decisions',
    '/v1/decisions///?api-version=test',
  ])('Decisions at %s and existing endpoints share invocation limits', async requestPath => {
    process.env.AWF_MAX_RUNS = '1';
    const body = { model: 'gpt-6-luna', input: 'Evidence', questions };
    const status = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: proxy.address().port,
        path: requestPath, method: 'POST',
        headers: { 'content-type': 'application/json' },
      }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
    expect(status).toBe(200);
    const forwarded = new URL(requestPath, baseURL);
    expect(requests[0].url).toBe(forwarded.pathname + forwarded.search);
    await expect(post('/decisions', body))
      .rejects.toMatchObject({ status: 429, error: { type: 'max_runs_exceeded' } });
    await expect(post('/responses', { model: 'gpt-6-luna', input: 'Evidence' }))
      .rejects.toMatchObject({ status: 429, error: { type: 'max_runs_exceeded' } });
    expect(requests).toHaveLength(1);
  });

  test('applies shared request rate limits to Decisions', async () => {
    const limiter = proxyCore.limiter;
    const { enabled, rpm } = limiter;
    limiter.enabled = true;
    limiter.rpm = 1;
    limiter.providers.clear();
    try {
      await post('/decisions', { model: 'gpt-6-luna', input: 'Evidence', questions });
      await expect(post('/decisions', { model: 'gpt-6-luna', input: 'Evidence', questions }))
        .rejects.toMatchObject({ status: 429 });
      expect(requests).toHaveLength(1);
    } finally {
      limiter.enabled = enabled;
      limiter.rpm = rpm;
      limiter.providers.clear();
    }
  });

  test('rejects Decisions requests exceeding the shared 10 MB body limit', async () => {
    const response = await fetch(`${baseURL}/decisions`, {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6-luna', input: 'x'.repeat(10 * 1024 * 1024), questions }),
    });
    expect(response.status).toBe(413);
    expect(requests).toHaveLength(0);
  });

  test.each([400, 401, 403, 429, 500, 503])('passes through upstream status %s and native errors', async status => {
    const error = { error: { type: 'invalid_request_error', code: 'upstream_error', message: 'Provider rejected request' } };
    respond = (_req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'retry-after': '2' });
      res.end(JSON.stringify(error));
    };
    await expect(post('/decisions', { model: 'gpt-6-luna', input: 'Evidence', questions }))
      .rejects.toMatchObject({ status, error: error.error });
    expect(requests).toHaveLength(1);
  });

  const liveTest = process.env.AWF_TEST_LIVE_DECISIONS === '1' ? test : test.skip;
  liveTest('live Decisions conformance through the configured AWF sidecar', async () => {
    if (!hasDecisionsSdk) throw new Error('Live SDK conformance requires Node.js 22+ and an OpenAI SDK with client.decisions.create');
    const origin = process.env.AWF_API_PROXY_OPENAI_URL;
    if (!origin) throw new Error('Run inside AWF with AWF_API_PROXY_OPENAI_URL configured');
    const client = new OpenAI({ baseURL: `${origin.replace(/\/+$/, '')}/v1`, apiKey: 'awf-placeholder', maxRetries: 0 });
    const result = await client.decisions.create({ model: 'gpt-6-luna', input: 'The answer is 42.', questions });
    expect(result.model).toMatch(/^gpt-6-luna/);
    expect(result.answers).toHaveLength(questions.length);
    expect(result.usage.input_tokens).toEqual(expect.any(Number));
  }, 30000);

  test('rejects malformed JSON before dispatch when model policy is configured', async () => {
    const result = await fetch(`${baseURL}/decisions`, { method: 'POST', body: 'not-json' });
    expect(result.status).toBe(403);
    expect((await result.json()).error).toMatchObject({
      type: 'model_policy_violation', reason: 'model_unverifiable',
    });
    expect(requests).toHaveLength(0);
  });

  test('preserves an invalid inference schema with an identifiable model for upstream validation', async () => {
    const body = '{"model":"gpt-6-luna","questions":[]}';
    respond = (_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end('{"error":{"type":"invalid_request_error","message":"Malformed request"}}');
    };
    const result = await fetch(`${baseURL}/decisions`, { method: 'POST', body });
    expect(result.status).toBe(400);
    expect(requests[0].body).toBe(body);
  });

  test('returns the shared gateway error on an upstream connection failure', async () => {
    respond = req => req.socket.destroy();
    await expect(post('/decisions', { model: 'gpt-6-luna', input: 'Evidence', questions }))
      .rejects.toMatchObject({ status: 502 });
    expect(requests).toHaveLength(1);
  });

  test('supports client timeouts without retrying Decisions requests', async () => {
    respond = () => {};
    await expect(post('/decisions', { model: 'gpt-6-luna', input: 'Evidence', questions }, { signal: AbortSignal.timeout(100) }))
      .rejects.toMatchObject({ name: 'TimeoutError' });
    expect(requests).toHaveLength(1);
  });

  test.each(['responses', 'chat/completions'])('keeps existing /v1/%s forwarding unchanged', async endpoint => {
    const body = endpoint === 'responses'
      ? { model: 'gpt-6-luna', input: 'Evidence' }
      : { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'Evidence' }] };
    const native = endpoint === 'responses'
      ? { model: 'gpt-6-luna', output: [], usage: decision.usage }
      : { model: 'gpt-6-luna', choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } };
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(native));
    };
    expect(await post(`/${endpoint}`, body)).toEqual(native);
    expect(requests[0].url).toBe(`/v1/${endpoint}`);
    expect(JSON.parse(requests[0].body)).toEqual(body);
  });
});
