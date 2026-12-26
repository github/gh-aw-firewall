'use strict';

const https = require('https');
const { getRecoveryAttempts, automaticRecoveryCount } = require('./recovery-state');
const {
  makeReq, makeRes, makeProxyReq, makeProxyRes, getStructuredLogs, flushPromises,
} = require('./test-helpers/server-mock-factories');

const envKeys = [
  'HTTPS_PROXY', 'AWF_FALLBACK_MODELS', 'AWF_MODEL_FALLBACK', 'AWF_ALLOWED_MODELS',
  'AWF_DISALLOWED_MODELS', 'AWF_MAX_MODEL_MULTIPLIER', 'AWF_MAX_AI_CREDITS',
  'AWF_MODEL_ALIASES', 'AWF_ENCLAVE_AGENT_MODEL_BUDGET_SECRET', 'AWF_ENCLAVE_AGENT_PROXY', 'AWF_MAX_RUNS',
];
const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
let proxyRequest, catalog, logs, requests, responses;

function record(id, overrides = {}) {
  return {
    id, supportedEndpoints: ['/chat/completions', '/responses'],
    supportedReasoningEfforts: ['low', 'high'],
    capabilities: { supports: { tool_calls: true, streaming: true } },
    ...overrides,
  };
}

function load(env = {}) {
  jest.resetModules();
  for (const key of envKeys) delete process.env[key];
  Object.assign(process.env, env);
  ({ proxyRequest } = require('./proxy-request'));
  catalog = require('./runtime-model-catalog');
}

beforeEach(() => {
  logs = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  requests = [];
  responses = [];
  jest.spyOn(https, 'request').mockImplementation((options, cb) => {
    const outgoing = makeProxyReq();
    requests.push({ options, outgoing });
    responses.push(cb);
    return outgoing;
  });
  load();
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

async function start(body = { model: 'gpt-5-codex', messages: [] }, provider = 'copilot', path = '/v1/chat/completions', options = {}) {
  const req = makeReq(path, options.headers);
  Object.assign(req, options.req || {});
  const res = makeRes();
  proxyRequest(req, res, options.host || 'api.githubcopilot.com', {}, provider, '', options.transform || null);
  const bytes = Buffer.from(JSON.stringify(body));
  req.emit('data', bytes);
  req.emit('end');
  await flushPromises();
  return { req, res, bytes };
}

function sent(index = 0) {
  return Buffer.concat(requests[index].outgoing.write.mock.calls.map(([chunk]) => chunk));
}

async function reject(index, status = 400, code = 'model_not_supported', message = code) {
  const response = makeProxyRes(status);
  responses[index](response);
  response.emit('data', Buffer.from(JSON.stringify({ error: { code, message } })));
  response.emit('end');
  await flushPromises();
}

test('recovers retired model using shared coding-tier order and warns without request contents', async () => {
  catalog.replaceRuntimeModels('copilot', [record('gpt-6-sol'), record('gpt-5.3-codex')]);
  const body = {
    model: 'copilot/gpt-5-codex', messages: [{ role: 'user', content: 'private prompt' }],
    tools: [{ type: 'function', function: { name: 'check' } }], reasoning_effort: 'high',
  };
  const { req } = await start(body);
  expect(JSON.parse(sent())).toEqual({ ...body, model: 'gpt-6-sol' });
  expect(requests[0].options.path).toBe('/v1/chat/completions');
  expect(requests[0].options.headers['content-length']).toBe(String(sent().length));
  expect(req.awfModelFallback).toMatchObject({ requested_model: body.model, model: 'gpt-6-sol', reason: 'retired_model' });
  const warnings = getStructuredLogs(logs, 'model_fallback');
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({
    level: 'warn', provider: 'copilot', requested_model: body.model,
    from_model: 'gpt-5-codex', to_model: 'gpt-6-sol', reason: 'retired_model',
  });
  expect(JSON.stringify(warnings)).not.toContain('private prompt');
  expect(getStructuredLogs(logs, 'model_substitution_deprecated')).toHaveLength(0);
});

test('translates Codex tool-call history before testing recovery compatibility', async () => {
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex')]);
  await start({
    model: 'copilot/gpt-5-codex',
    input: [
      { type: 'custom_tool_call', call_id: 'call_1', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch\n' },
      { type: 'custom_tool_call_output', call_id: 'call_1', output: 'Done' },
    ],
  }, 'copilot', '/v1/responses');
  expect(JSON.parse(sent())).toMatchObject({
    model: 'gpt-5.3-codex',
    input: [
      { type: 'function_call', arguments: JSON.stringify({ patch: '*** Begin Patch\n*** End Patch\n' }) },
      { type: 'function_call_output', output: 'Done' },
    ],
  });
});

test('uses deterministic coding-tier and wire-id order for catalog alternatives', async () => {
  catalog.replaceRuntimeModels('copilot', [record('model-2'), record('model-3'), record('model-1')]);
  await start();
  expect(JSON.parse(sent()).model).toBe('model-1');
});

test('ranks automatic recovery candidates by coding tier (standard > premium > unclassified > lightweight)', async () => {
  catalog.replaceRuntimeModels('copilot', [
    record('claude-haiku-4.5'),
    record('claude-opus-5.5'),
    record('unlisted-unclassified'),
    record('claude-sonnet-4.6'),
  ]);
  await start({ model: 'gpt-5-codex', messages: [] });
  expect(JSON.parse(sent()).model).toBe('claude-sonnet-4.6');
});

test('ranks Copilot automatic recovery candidates by recorded vendor priority within a coding tier', async () => {
  catalog.replaceRuntimeModels('copilot', [
    record('gemini-4-neon'),
    record('mai-code-2'),
    record('claude-sonnet-5.5'),
  ]);
  await start({ model: 'missing', messages: [] });
  expect(JSON.parse(sent(0)).model).toBe('claude-sonnet-5.5');

  catalog.replaceRuntimeModels('copilot', [
    record('mai-code-2'),
    record('gemini-4-neon'),
  ]);
  await start({ model: 'missing', messages: [] });
  expect(JSON.parse(sent(1)).model).toBe('gemini-4-neon');

  // Bundled gemini-4-hydrogen (2026-11-12) is older than mai-code-2-flash (2026-11-17),
  // so Google only wins via vendor bucket priority.
  catalog.replaceRuntimeModels('copilot', [
    record('mai-code-2-flash'),
    record('gemini-4-hydrogen'),
  ]);
  await start({ model: 'missing', messages: [] });
  expect(JSON.parse(sent(2)).model).toBe('gemini-4-hydrogen');
});

test('skips an incompatible suggestion rather than stripping the requested effort', async () => {
  catalog.replaceRuntimeModels('copilot', [
    record('gpt-5.3-codex', { supportedReasoningEfforts: ['low'] }), record('compatible'),
  ]);
  await start({ model: 'gpt-5-codex', messages: [], reasoning_effort: 'high' });
  expect(JSON.parse(sent())).toMatchObject({ model: 'compatible', reasoning_effort: 'high' });
});

test('recovers a concrete unavailable model but leaves valid requests byte-for-byte unchanged', async () => {
  catalog.replaceRuntimeModels('copilot', [record('available')]);
  const { bytes } = await start({ model: 'available', messages: [] });
  expect(sent()).toEqual(bytes);
  expect(getStructuredLogs(logs, 'model_fallback')).toHaveLength(0);
  await start({ model: 'missing', messages: [] });
  expect(JSON.parse(sent(1)).model).toBe('available');
  expect(getStructuredLogs(logs, 'model_fallback')[0].reason).toBe('model_unavailable');
});

test.each([
  ['wrong endpoint', { supportedEndpoints: ['/messages'] }, {}],
  ['utility-only endpoint', { supportedEndpoints: ['/v1/decisions'] }, {}],
  ['empty endpoint list', { supportedEndpoints: [] }, {}],
  ['effort', { supportedReasoningEfforts: ['low'] }, { reasoning_effort: 'high' }],
  ['tools', { capabilities: { supports: { tool_calls: false } } }, { tools: [{ type: 'function', function: { name: 'check' } }] }],
  ['native custom tools', {}, { tools: [{ type: 'custom', custom: { name: 'check' } }] }],
  ['streaming', { capabilities: { supports: {} } }, { stream: true }],
  ['hosted tools', {}, { tools: [{ type: 'web_search' }] }],
  ['structured output', {}, { response_format: { type: 'json_schema' } }],
  ['parallel tools', {}, { parallel_tool_calls: true }],
  ['images', {}, { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'private' } }] }] }],
  ['unknown feature', {}, { unsupported_feature: true }],
  ['picker disabled', { modelPickerEnabled: false }, {}],
  ['query parameters', {}, { model: 'gpt-5-codex?effort=high' }],
  ['output limit', { capabilities: { limits: { max_output_tokens: 10 } } }, { max_tokens: 100 }],
  ['unknown output limit', {}, { max_tokens: 100 }],
])('does not drop %s to recover a request', async (_name, metadata, extra) => {
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex', metadata)]);
  const { res } = await start({ model: 'gpt-5-codex', messages: [], ...extra });
  expect(requests).toHaveLength(0);
  expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
  expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('model_recovery_exhausted');
});

test.each([
  { AWF_ALLOWED_MODELS: '["allowed"]' },
  { AWF_DISALLOWED_MODELS: '["gpt-5.3-codex"]' },
])('filters replacement candidates through model policy %j', async env => {
  load(env);
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex'), record('allowed')]);
  await start();
  expect(JSON.parse(sent()).model).toBe('allowed');
});

test('does not bypass multiplier restrictions', async () => {
  load({ AWF_MAX_MODEL_MULTIPLIER: '0.5' });
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex')]);
  const { res } = await start();
  expect(requests).toHaveLength(0);
  expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('model_recovery_exhausted');
});

test('does not bypass missing credit pricing', async () => {
  load({ AWF_MAX_AI_CREDITS: '1' });
  catalog.replaceRuntimeModels('copilot', [record('unknown-unpriceable')]);
  const { res } = await start();
  expect(requests).toHaveLength(0);
  expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('model_recovery_exhausted');
});

test('allows recovery to a priceable model with a credit budget', async () => {
  load({ AWF_MAX_AI_CREDITS: '1' });
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex')]);
  await start();
  expect(requests).toHaveLength(1);
  expect(JSON.parse(sent()).model).toBe('gpt-5.3-codex');
});

test('skips pricing-error candidates while recovering to a priceable model', async () => {
  load({ AWF_MAX_AI_CREDITS: '1' });
  catalog.replaceRuntimeModels('copilot', [
    record('invalid-pricing', { pricingError: true }),
    record('gpt-5.3-codex'),
  ]);
  await start();
  expect(requests).toHaveLength(1);
  expect(JSON.parse(sent()).model).toBe('gpt-5.3-codex');
});

test.each([
  { AWF_MODEL_FALLBACK: '{"enabled":false}' },
  { AWF_MODEL_FALLBACK: '{"excludeEngines":["copilot"]}' },
])('respects disabled recovery %j', async env => {
  load(env);
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex')]);
  await start();
  expect(requests).toHaveLength(0);
  expect(getStructuredLogs(logs, 'model_fallback')).toHaveLength(0);
});

test.each([[400, 'model_not_supported'], [404, 'model_not_found']])(
  'recovers from upstream %s %s without an explicit chain', async (status, code) => {
    catalog.replaceRuntimeModels('copilot', [
      record('primary'), record('claude-haiku-4.5'), record('claude-sonnet-4.6'),
    ]);
    const { req } = await start({ model: 'primary', messages: [] });
    await reject(0, status, code);
    expect(requests).toHaveLength(2);
    expect(JSON.parse(sent(1)).model).toBe('claude-sonnet-4.6');
    expect(req.awfModelFallback).toMatchObject({
      requested_model: 'primary', model: 'claude-sonnet-4.6', provider: 'copilot', reason: 'model_not_supported',
    });
    expect(getStructuredLogs(logs, 'model_fallback')).toHaveLength(1);
  },
);

test('uses the fallback source selected for the failed attempt instead of rereading the chain', async () => {
  catalog.replaceRuntimeModels('copilot', [record('primary'), record('automatic-next')]);
  await start({ model: 'primary', messages: [] });
  process.env.AWF_FALLBACK_MODELS = 'explicit-next';
  await reject(0);
  expect(requests).toHaveLength(2);
  expect(JSON.parse(sent(1)).model).toBe('automatic-next');
});

test('treats explicit fallbackModels as exclusive without appending automatic alternatives', async () => {
  process.env.AWF_FALLBACK_MODELS = 'chosen-1,chosen-2';
  catalog.replaceRuntimeModels('copilot', [record('primary'), record('claude-sonnet-4.6')]);
  const { res } = await start({ model: 'primary', messages: [] });
  await reject(0);
  expect(JSON.parse(sent(1)).model).toBe('chosen-1');
  await reject(1);
  expect(JSON.parse(sent(2)).model).toBe('chosen-2');
  await reject(2);
  expect(requests).toHaveLength(3);
  expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
});

test('returns the upstream model rejection without substitution when no fallback source is enabled', async () => {
  load({ AWF_MODEL_FALLBACK: '{"enabled":false}' });
  catalog.replaceRuntimeModels('copilot', [record('primary'), record('claude-sonnet-4.6')]);
  const { req, res } = await start({ model: 'primary', messages: [] });
  await reject(0);
  expect(requests).toHaveLength(1);
  expect(req.awfModelFallback).toBeUndefined();
  expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
});

test.each([
  ['automatic recovery enabled', {}],
  ['automatic recovery disabled (gh-aw default with fallback-models)', { AWF_MODEL_FALLBACK: '{"enabled":false}' }],
])('uses explicit fallbackModels exclusively for pre-dispatch retired primary (%s)', async (_label, env) => {
  load({ AWF_FALLBACK_MODELS: 'chosen-1', ...env });
  catalog.replaceRuntimeModels('copilot', [record('gpt-6-sol'), record('chosen-1')]);
  const { req } = await start({ model: 'gpt-5-codex', messages: [] });
  expect(requests).toHaveLength(1);
  expect(JSON.parse(sent(0)).model).toBe('chosen-1');
  expect(req.awfModelFallback).toMatchObject({
    requested_model: 'gpt-5-codex', from_model: 'gpt-5-codex', model: 'chosen-1', reason: 'retired_model',
  });
});

test('returns retired_model with suggestion when explicit fallbackModels are exhausted pre-dispatch', async () => {
  load({ AWF_FALLBACK_MODELS: 'disallowed-fallback', AWF_DISALLOWED_MODELS: JSON.stringify(['disallowed-fallback']) });
  catalog.replaceRuntimeModels('copilot', [record('gpt-6-sol')]);
  const { res } = await start({ model: 'gpt-5-codex', messages: [] });
  expect(requests).toHaveLength(0);
  expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
  expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({
    error: expect.objectContaining({ type: 'retired_model', suggestion: 'gpt-5.3-codex' }),
  });
});

test('uses explicit fallbackModels exclusively for authoritative Copilot pre-dispatch unavailability', async () => {
  load({ AWF_FALLBACK_MODELS: 'chosen-1', AWF_MODEL_FALLBACK: '{"enabled":false}' });
  catalog.replaceRuntimeModels('copilot', [record('gpt-6-sol'), record('chosen-1')]);
  await start({ model: 'missing-model', messages: [] });
  expect(requests).toHaveLength(1);
  expect(JSON.parse(sent(0)).model).toBe('chosen-1');
});

test.each([{}, { store: false }])('recovers native OpenAI streaming tool requests with ID-only records and no injected effort (%j)', async (fields) => {
  catalog.replaceRuntimeModels('openai', [
    { id: 'unclassified-native' },
    { id: 'gpt-5.3-codex' },
    { id: 'gpt-6.2-sol' },
  ]);
  const body = {
    model: 'gpt-5.99',
    input: [{ role: 'user', content: 'Fix the bug' }],
    max_output_tokens: 4096,
    stream: true,
    tools: [{ type: 'function', name: 'read_file', parameters: {} }],
    ...fields,
  };
  await start(body, 'openai', '/v1/responses', { host: 'api.openai.com' });
  await reject(0, 404, 'model_not_found');
  expect(requests).toHaveLength(2);
  const retried = JSON.parse(sent(1));
  expect(retried.model).toBe('gpt-6.2-sol');
  expect(retried.reasoning).toBeUndefined();
  expect(retried.max_output_tokens).toBe(4096);
  expect(retried.stream).toBe(true);
  expect(retried.tools).toEqual(body.tools);
  expect(retried.store).toBe(fields.store);
});

describe('native OpenAI Codex recovery', () => {
  const body = {
    model: 'gpt-5.3-codex',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix the bug' }] }],
    tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' }, strict: false }],
    tool_choice: 'auto',
    parallel_tool_calls: true,
    reasoning: { effort: 'high', summary: 'auto' },
    text: { verbosity: 'low' },
    store: false,
    stream: true,
    include: ['reasoning.encrypted_content'],
    prompt_cache_key: 'test-session',
    client_metadata: { session_id: 'test-session', 'x-codex-installation-id': 'test-installation' },
  };

  beforeEach(() => {
    catalog.replaceRuntimeModels('openai', [{ id: 'gpt-6.2-sol' }]);
  });

  test('retries a stateless turn on the same endpoint, changing only the model', async () => {
    const { bytes } = await start(body, 'openai', '/v1/responses', { host: 'api.openai.com' });
    expect(sent()).toEqual(bytes);

    await reject(0, 404, 'model_not_found');

    expect(requests).toHaveLength(2);
    expect(requests[1].options.path).toBe('/v1/responses');
    expect(JSON.parse(sent(1))).toEqual({ ...body, model: 'gpt-6.2-sol' });
  });

  test('requires model-specific evidence for the summary and verbosity options', () => {
    const { isRecoveryCompatible } = require('./model-recovery');
    const { reasoning, text, ...base } = body;
    const request = { ...base, model: 'gpt-5.99', reasoning: { effort: reasoning.effort } };
    const candidate = { id: 'gpt-5.4-mini' };
    const req = { awfFallbackTarget: { targetHost: 'api.openai.com', targetScheme: 'https' } };
    expect(isRecoveryCompatible(candidate, 'openai', request, '/v1/responses', undefined, req)).toBe(true);
    for (const options of [{ reasoning }, { text }]) {
      expect(isRecoveryCompatible(candidate, 'openai', { ...request, ...options },
        '/v1/responses', undefined, req)).toBe(false);
    }
  });

  test.each([
    ['stored response', { previous_response_id: 'resp_1' }],
    ['stored conversation', { conversation: 'conv_1' }],
    ['item reference', { input: [...body.input, { type: 'item_reference', id: 'msg_1' }] }],
    ['untyped item reference', { input: [...body.input, { id: 'msg_1' }] }],
    ['Codex parent response metadata', { client_metadata: { ...body.client_metadata, parent_response_id: 'resp_1' } }],
    ['Codex turn state header', {}, { headers: { 'x-codex-turn-state': 'opaque' } }],
    ['encrypted reasoning input', {
      input: [...body.input, { type: 'reasoning', summary: [], encrypted_content: 'opaque' }],
    }],
    ['encrypted assistant message', {
      input: [...body.input, { type: 'message', role: 'assistant', content: [], encrypted_content: 'opaque' }],
    }],
    ['unverified response include', { include: [...body.include, 'output.encrypted_content'] }],
    ['unverified reasoning summary mode', { reasoning: { ...body.reasoning, summary: 'future' } }],
    ['unverified text verbosity', { text: { verbosity: 'future' } }],
  ])('does not retry a request with %s on a different model', async (_label, fields, options = {}) => {
    const { res } = await start({ ...body, ...fields }, 'openai', '/v1/responses', { host: 'api.openai.com', ...options });
    await reject(0, 404, 'model_not_found');

    expect(requests).toHaveLength(1);
    expect(res.writeHead).toHaveBeenCalledWith(502, expect.any(Object));
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('model_fallback_exhausted');
  });
});

test('recovers streaming function-tool requests on native Anthropic using ID-only /v1/models records with required max_tokens in coding-tier order', async () => {
  catalog.replaceRuntimeModels('anthropic', [
    { id: 'claude-haiku-4-5-20251001' },
    { id: 'claude-sonnet-4-6' },
  ]);
  const body = {
    model: 'claude-missing',
    messages: [{ role: 'user', content: 'Fix the bug' }],
    max_tokens: 4096,
    stream: true,
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
  };
  await start(body, 'anthropic', '/v1/messages', { host: 'api.anthropic.com' });
  await reject(0, 404, 'model_not_found');
  expect(requests).toHaveLength(2);
  const retried = JSON.parse(sent(1));
  expect(retried.model).toBe('claude-sonnet-4-6');
  expect(retried.max_tokens).toBe(4096);
  expect(retried.output_config).toBeUndefined();
});

test('fails closed on native OpenAI/Anthropic ID-only records for unverified models, excessive max_tokens, and unsupported exotic content', async () => {
  const { isRecoveryCompatible } = require('./model-recovery');
  const nativeOpenAiReq = { awfFallbackTarget: { targetHost: 'api.openai.com', targetScheme: 'https' } };
  expect(isRecoveryCompatible(
    { id: 'unclassified-native' },
    'openai',
    { model: 'gpt-5.99', input: 'hi', stream: true },
    '/v1/responses',
    undefined,
    nativeOpenAiReq,
  )).toBe(false);
  expect(isRecoveryCompatible(
    { id: 'gpt-6.2-sol' },
    'openai',
    { model: 'gpt-5.99', input: 'hi', max_output_tokens: 5_000_000, stream: true },
    '/v1/responses',
    undefined,
    nativeOpenAiReq,
  )).toBe(false);
  expect(isRecoveryCompatible(
    { id: 'gpt-6.2-sol' },
    'openai',
    { model: 'gpt-5.99', input: [{ type: 'input_audio', data: 'abc' }], stream: true },
    '/v1/responses',
    undefined,
    nativeOpenAiReq,
  )).toBe(false);
  // Native OpenAI Chat Completions tool recovery follows the exact reviewed features.tool_calls fact
  // while always permitting plain streaming Chat recovery on supported models.
  const { lookupExactModelProtocolToolCalls } = require('./model-api-mapping');
  for (const id of ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra']) {
    const expectedTools = lookupExactModelProtocolToolCalls(id, 'openai', 'chat-completions') === 'supported';
    expect(isRecoveryCompatible(
      { id },
      'openai',
      { model: 'gpt-5.99', messages: [], stream: true, tools: [{ type: 'function', function: { name: 'read_file' } }] },
      '/v1/chat/completions',
      undefined,
      nativeOpenAiReq,
    )).toBe(expectedTools);
    expect(isRecoveryCompatible(
      { id },
      'openai',
      { model: 'gpt-5.99', messages: [{ role: 'user', content: 'hi' }], stream: true },
      '/v1/chat/completions',
      undefined,
      nativeOpenAiReq,
    )).toBe(true);
  }
  // Missing capacity metadata fails closed when a max_tokens limit is requested.
  expect(isRecoveryCompatible(
    { id: 'claude-haiku-4-5-20251001' },
    'anthropic',
    { model: 'claude-missing', messages: [], max_tokens: 5_000_000, stream: true },
    '/v1/messages',
    undefined,
    { awfFallbackTarget: { targetHost: 'api.anthropic.com', targetScheme: 'https' } },
  )).toBe(false);
});

test('toggles native OpenAI Chat Completions tool recovery directly from exact reviewed features.tool_calls state', () => {
  const nativeOpenAiReq = { awfFallbackTarget: { targetHost: 'api.openai.com', targetScheme: 'https' } };
  const toolBody = { model: 'gpt-5.99', messages: [], stream: true, tools: [{ type: 'function', function: { name: 'read_file' } }] };
  for (const [state, expected] of [['unsupported', false], ['conditional', false], ['supported', true]]) {
    jest.isolateModules(() => {
      const { getModelApiMapping } = require('./model-api-mapping');
      const chatProto = getModelApiMapping().providers.openai.modelProtocols['gpt-6.2-sol']
        .find(item => item.protocol === 'chat_completions');
      chatProto.features = {
        tool_calls: state === 'conditional'
          ? { state, condition: 'reasoning_effort=none' }
          : { state },
      };
      const { isRecoveryCompatible } = require('./model-recovery');
      expect(isRecoveryCompatible(
        { id: 'gpt-6.2-sol' },
        'openai',
        toolBody,
        '/v1/chat/completions',
        undefined,
        nativeOpenAiReq,
      )).toBe(expected);
    });
  }
});

test('forces accept-encoding: identity when deferred explicit fallback translates Copilot Chat to Responses', async () => {
  load({ AWF_FALLBACK_MODELS: 'responses-only', AWF_MODEL_FALLBACK: '{"enabled":false}' });
  catalog.replaceRuntimeModels('copilot', [
    record('responses-only', { supportedEndpoints: ['/responses'] }),
  ]);
  await start(
    { model: 'gpt-5-codex', messages: [{ role: 'user', content: 'hi' }] },
    'copilot',
    '/v1/chat/completions',
    { headers: { 'accept-encoding': 'gzip' } },
  );
  expect(requests).toHaveLength(1);
  expect(requests[0].options.path).toBe('/v1/responses');
  expect(requests[0].options.headers['accept-encoding']).toBe('identity');
  expect(JSON.parse(sent(0)).model).toBe('responses-only');
});

test('defers primary model-policy guard so retired primary can reach permitted explicit fallbackModels', async () => {
  load({
    AWF_FALLBACK_MODELS: 'chosen-1',
    AWF_ALLOWED_MODELS: JSON.stringify(['chosen-1']),
    AWF_MODEL_FALLBACK: '{"enabled":false}',
  });
  catalog.replaceRuntimeModels('copilot', [record('chosen-1')]);
  await start({ model: 'gpt-5-codex', messages: [{ role: 'user', content: 'hi' }] });
  expect(requests).toHaveLength(1);
  expect(JSON.parse(sent(0)).model).toBe('chosen-1');
});

test('does not apply pre-dispatch explicit model fallback to Decisions', async () => {
  load({ AWF_FALLBACK_MODELS: 'chosen-1', AWF_MODEL_FALLBACK: '{"enabled":false}' });
  catalog.replaceRuntimeModels('copilot', [record('chosen-1')]);
  const { bytes } = await start(
    { model: 'gpt-6-luna-decisions', input: 'allow?' },
    'copilot',
    '/v1/decisions',
  );
  expect(requests).toHaveLength(1);
  expect(sent(0)).toEqual(bytes);
});

test('skips primary-specific Copilot wire translation when a retired primary hands off to an explicit Chat fallback', async () => {
  load({ AWF_FALLBACK_MODELS: 'chosen-chat', AWF_MODEL_FALLBACK: '{"enabled":false}' });
  catalog.replaceRuntimeModels('copilot', [
    record('gpt-5-codex', { supportedEndpoints: ['/responses'] }),
    record('chosen-chat', { supportedEndpoints: ['/chat/completions'] }),
  ]);
  await start({
    model: 'gpt-5-codex',
    messages: [{ role: 'user', content: 'hi' }],
    response_format: { type: 'text' },
  }, 'copilot', '/v1/chat/completions');
  expect(requests).toHaveLength(1);
  expect(requests[0].options.path).toBe('/v1/chat/completions');
  expect(JSON.parse(sent(0)).model).toBe('chosen-chat');
});

test('retries the next nested alias candidate on a blocked endpoint without automatic recovery', async () => {
  load({
    AWF_MODEL_FALLBACK: '{"enabled":false}',
    AWF_MODEL_ALIASES: JSON.stringify({ models: { coding: ['sonnet'], sonnet: ['copilot/*sonnet*'] } }),
  });
  const models = ['claude-sonnet-4.5', 'claude-sonnet-4.6'];
  catalog.replaceRuntimeModels('copilot', models.map(id => record(id, { supportedEndpoints: ['/chat/completions'] })));
  const transform = require('./model-config').makeModelBodyTransform(
    'copilot', { copilot: models }, async () => {}, null, catalog.getRuntimeModels,
  );
  const { req } = await start({ model: 'coding', messages: [] }, 'copilot', '/chat/completions', { transform });
  for (const [index, endpoint] of ['/chat/completions', '/responses'].entries()) {
    expect(requests[index].options.path).toBe(endpoint);
    expect(JSON.parse(sent(index)).model).toBe('claude-sonnet-4.6');
    await reject(index, 400, 'model_endpoint_incompatible',
      `model "claude-sonnet-4.6" is not accessible via the ${endpoint} endpoint`);
  }
  expect(requests).toHaveLength(3);
  expect(requests[2].options.path).toBe('/chat/completions');
  expect(JSON.parse(sent(2)).model).toBe('claude-sonnet-4.5');
  expect(automaticRecoveryCount(req)).toBe(0);
});

test('explicit fallbackModels owns Copilot endpoint-blocked retries ahead of alias-ranked candidates', async () => {
  load({ AWF_FALLBACK_MODELS: 'explicit' });
  catalog.replaceRuntimeModels('copilot', [
    record('primary', { supportedEndpoints: ['/chat/completions'] }),
    record('alias-next', { supportedEndpoints: ['/chat/completions'] }),
    record('explicit', { supportedEndpoints: ['/chat/completions'] }),
  ]);
  await start({ model: 'primary', messages: [] }, 'copilot', '/v1/chat/completions', {
    req: { awfModelCandidates: ['primary', 'alias-next'] },
  });
  await reject(0, 400, 'model_endpoint_incompatible');
  expect(requests).toHaveLength(2);
  expect(JSON.parse(sent(1)).model).toBe('explicit');
});

test.each([400, 404])('recovers on coded %s model_endpoint_incompatible upstream rejection', async status => {
  catalog.replaceRuntimeModels('copilot', [record('primary'), record('next')]);
  const { req } = await start({ model: 'primary', messages: [] });
  await reject(0, status, 'model_endpoint_incompatible');
  expect(requests).toHaveLength(2);
  expect(JSON.parse(sent(1)).model).toBe('next');
  expect(req.awfModelFallback).toMatchObject({
    requested_model: 'primary', model: 'next', reason: 'model_endpoint_incompatible',
  });
});

test.each([401, 403, 429, 500])('does not automatically switch on upstream %s', async status => {
  catalog.replaceRuntimeModels('copilot', [record('primary'), record('next')]);
  await start({ model: 'primary', messages: [] });
  await reject(0, status);
  expect(requests).toHaveLength(1);
});

test('bounds automatic attempts and reports exhaustion without repeating models', async () => {
  catalog.replaceRuntimeModels('copilot', ['primary', 'next-1', 'next-2', 'next-3', 'next-4'].map(id => record(id)));
  const { res } = await start({ model: 'primary', messages: [] });
  for (let index = 0; index < 4; index++) await reject(index);
  expect(requests).toHaveLength(4);
  expect(new Set(requests.map((_, index) => JSON.parse(sent(index)).model)).size).toBe(4);
  expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('model_fallback_exhausted');
});

test('counts a retired model replacement against the same automatic retry limit', async () => {
  catalog.replaceRuntimeModels('copilot', ['gpt-5.3-codex', 'next-1', 'next-2', 'next-3'].map(id => record(id)));
  const onModelFallback = jest.fn();
  const { res } = await start(undefined, 'copilot', '/v1/chat/completions', {
    req: { awfRouting: { onModelFallback } },
  });
  for (let index = 0; index < 3; index++) await reject(index);
  const models = requests.map((_, index) => JSON.parse(sent(index)).model);
  expect(models).toEqual(['gpt-5.3-codex', 'next-1', 'next-2']);
  expect(onModelFallback.mock.calls.map(([event]) => event.requested_model))
    .toEqual(['gpt-5-codex', 'gpt-5-codex', 'gpt-5-codex']);
  expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('model_fallback_exhausted');
});

test('fails clearly when an upstream rejection has no compatible replacement', async () => {
  catalog.replaceRuntimeModels('copilot', [record('primary'), record('next', { supportedReasoningEfforts: ['low'] })]);
  const { res } = await start({ model: 'primary', messages: [], reasoning_effort: 'high' });
  await reject(0);
  expect(requests).toHaveLength(1);
  expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('model_fallback_exhausted');
});

test('does not reduce the known context window when replacing an unavailable model', async () => {
  catalog.replaceRuntimeModels('copilot', [
    record('primary', { capabilities: { limits: { max_context_window_tokens: 100_000 } } }),
    record('next', { capabilities: { limits: { max_context_window_tokens: 50_000 } } }),
  ]);
  const { res } = await start({ model: 'primary', messages: [] });
  await reject(0);
  expect(requests).toHaveLength(1);
  expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('model_fallback_exhausted');
});

test.each([8192, undefined])(
  'does not reduce a known output ceiling when the request omits a cap (candidate limit: %s)',
  async outputLimit => {
    catalog.replaceRuntimeModels('copilot', [
      record('primary', { capabilities: { supports: { tool_calls: true }, limits: { max_output_tokens: 32_000 } } }),
      record('next', { capabilities: { supports: { tool_calls: true }, ...(outputLimit ? { limits: { max_output_tokens: outputLimit } } : {}) } }),
    ]);
    const { res } = await start({ model: 'primary', messages: [] });
    await reject(0);
    expect(requests).toHaveLength(1);
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('model_fallback_exhausted');
  },
);

test('ignores opaque tool arguments and image source metadata but checks nested tool-result images', () => {
  const { isRecoveryCompatible } = require('./model-recovery');
  const candidate = record('messages-model', {
    supportedEndpoints: ['/messages'],
    capabilities: { supports: { tool_calls: true, vision: true } },
  });
  const request = {
    model: 'original',
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', name: 'issue', input: { type: 'issue', title: 'Bug' } }] },
      { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'opaque' } }] }] },
    ],
  };
  expect(isRecoveryCompatible(candidate, 'anthropic', request, '/v1/messages')).toBe(true);
  expect(isRecoveryCompatible({
    ...candidate,
    capabilities: { supports: { tool_calls: true, vision: false } },
  }, 'anthropic', request, '/v1/messages')).toBe(false);
});

test('does not use maintained context limits when checking recovery on a custom target', () => {
  const { isRecoveryCompatible } = require('./model-recovery');
  const original = { id: 'gpt-5.4-mini' };
  const candidate = {
    id: 'replacement',
    supportedEndpoints: ['/responses'],
    capabilities: { limits: { max_context_window_tokens: 300_000 } },
  };
  const request = { model: original.id, input: 'check' };

  expect(isRecoveryCompatible(candidate, 'openai', request, '/v1/responses', original)).toBe(false);
  expect(isRecoveryCompatible(candidate, 'openai', request, '/v1/responses', original, {
    awfFallbackTarget: { targetHost: 'router.example.com', targetScheme: 'https' },
  })).toBe(true);
});

test('returns to the original endpoint when replacing a model rejected on both wire APIs', async () => {
  catalog.replaceRuntimeModels('copilot', [record('primary'), record('next')]);
  await start({ model: 'primary', messages: [] });
  for (const index of [0, 1]) {
    const response = makeProxyRes(400);
    responses[index](response);
    response.emit('data', Buffer.from(JSON.stringify({
      message: `model "primary" is not accessible via the ${index === 0 ? '/chat/completions' : '/responses'} endpoint`,
    })));
    response.emit('end');
    await flushPromises();
  }
  expect(JSON.parse(sent(2))).toMatchObject({ model: 'next', messages: [] });
  expect(requests.map(attempt => attempt.options.path))
    .toEqual(['/v1/chat/completions', '/v1/responses', '/v1/chat/completions']);
});

test('keeps the captured catalog and pricing stable across retries', async () => {
  catalog.replaceRuntimeModels('copilot', [record('primary'), record('next')]);
  const { req } = await start({ model: 'primary', messages: [] });
  const snapshot = structuredClone(req.awfRuntimePricing);
  catalog.replaceRuntimeModels('copilot', [record('newer')]);
  await reject(0);
  expect(JSON.parse(sent(1)).model).toBe('next');
  expect(req.awfRuntimePricing).toEqual(snapshot);
});

test('does not re-route a compatible replacement using metadata refreshed during the request', async () => {
  catalog.replaceRuntimeModels('copilot', [record('primary'), record('next')]);
  await start({ model: 'primary', input: 'check' }, 'copilot', '/v1/responses');
  catalog.replaceRuntimeModels('copilot', [record('next', { supportedEndpoints: ['/chat/completions'] })]);
  await reject(0);
  expect(JSON.parse(sent(1))).toMatchObject({ model: 'next', input: 'check' });
  expect(requests[1].options.path).toBe('/v1/responses');
});

test('keeps the original endpoint when metadata refreshes during body transformation', async () => {
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex')]);
  await start(
    { model: 'gpt-5-codex', input: 'check' },
    'copilot',
    '/v1/responses',
    { transform: async body => {
      catalog.replaceRuntimeModels('copilot', [
        record('gpt-5.3-codex', { supportedEndpoints: ['/chat/completions'] }),
      ]);
      return body;
    } },
  );
  expect(JSON.parse(sent())).toMatchObject({ model: 'gpt-5.3-codex', input: 'check' });
  expect(requests[0].options.path).toBe('/v1/responses');
});

test('uses the post-resolution catalogue generation for automatic retries', async () => {
  load({
    AWF_MODEL_ALIASES: JSON.stringify({
      models: { 'new-selector': { patterns: ['copilot/new-model'], fallback: true } },
    }),
  });
  catalog.replaceRuntimeModels('copilot', [record('old-model')]);
  const cachedModels = { copilot: ['old-model'] };
  const transform = require('./model-config').makeModelBodyTransform(
    'copilot',
    cachedModels,
    async () => {
      catalog.replaceRuntimeModels('copilot', [record('new-model'), record('next')]);
      cachedModels.copilot = ['new-model', 'next'];
    },
    undefined,
    () => catalog.getRuntimeModels('copilot'),
  );
  const { req } = await start(
    { model: 'new-selector', messages: [] },
    'copilot',
    '/v1/chat/completions',
    { transform },
  );
  expect(JSON.parse(sent()).model).toBe('new-model');
  expect(req.awfRuntimePricing.copilot.map(model => model.id)).toEqual(['new-model', 'next']);
  await reject(0);
  expect(JSON.parse(sent(1)).model).toBe('next');
});

test('does not infer Copilot BYOK deployment availability from catalogue absence', async () => {
  catalog.replaceRuntimeModels('copilot', [record('available')]);
  const { bytes } = await start({ model: 'deployment', messages: [] }, 'copilot', '/chat/completions', { host: 'custom.example.com' });
  expect(sent()).toEqual(bytes);
});

test.each([
  [
    'qualified alias selector',
    { strict: { patterns: ['copilot/primary'], fallback: false } },
    { model: 'strict (copilot)', messages: [] },
    'primary',
  ],
  [
    'explicit gpt-5 alias',
    { 'gpt-5': { patterns: ['copilot/gpt-5.3-codex'], fallback: false } },
    { model: 'gpt-5', messages: [] },
    'gpt-5.3-codex',
  ],
  [
    'default alias',
    { '': { patterns: ['copilot/primary'], fallback: false } },
    { messages: [] },
    'primary',
  ],
])('preserves strict alias fallback opt-out for %s', async (_name, aliases, body, model) => {
  load({ AWF_MODEL_ALIASES: JSON.stringify({ models: aliases }) });
  catalog.replaceRuntimeModels('copilot', [record('primary'), record('next'), record('gpt-5.3-codex')]);
  const transform = require('./model-config').makeModelBodyTransform(
    'copilot', { copilot: ['primary', 'next', 'gpt-5.3-codex'] }, async () => {},
  );
  const { req } = await start(body, 'copilot', '/chat/completions', { transform });
  expect(JSON.parse(sent()).model).toBe(model);
  expect(req.awfModelRecoveryDisabled).toBe(true);
  await reject(0, 404, 'model_not_found');
  expect(requests).toHaveLength(1);
});

test('does not dispatch uncharacterized replacement protocols even with explicit chains', async () => {
  catalog.replaceRuntimeModels('copilot', [record('primary'), record('next')]);
  const { res } = await start({ model: 'primary', input: 'query' }, 'copilot', '/v1/embeddings');
  await reject(0, 400, 'model_not_supported');
  expect(requests).toHaveLength(1);
  expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));

  load({ AWF_FALLBACK_MODELS: 'next' });
  requests = [];
  responses = [];
  catalog.replaceRuntimeModels('openai', [record('primary'), record('next')]);
  expect(require('./model-fallback-chain').getFallbackModels()).toEqual(['next']);
  const { req, res: explicitRes } = await start(
    { model: 'primary', input: 'query' },
    'openai',
    '/v1/embeddings',
    { host: 'api.openai.com' },
  );
  await reject(0, 400, 'model_not_supported');
  expect(requests).toHaveLength(1);
  expect(req.awfModelFallback).toBeUndefined();
  expect(explicitRes.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
});

test('validates retry effort against the captured runtime catalogue', async () => {
  catalog.replaceRuntimeModels('copilot', [
    record('primary', { supportedReasoningEfforts: ['high'] }),
    record('next', { supportedReasoningEfforts: ['high'] }),
  ]);
  const { req } = await start({ model: 'primary', messages: [], reasoning_effort: 'high' });
  catalog.replaceRuntimeModels('copilot', [
    record('next', { supportedReasoningEfforts: ['low'] }),
  ]);
  await reject(0);
  expect(requests).toHaveLength(2);
  expect(JSON.parse(sent(1))).toMatchObject({ model: 'next', reasoning_effort: 'high' });
  expect(req.awfRuntimePricing.copilot.map(model => model.id)).toEqual(['primary', 'next']);
});

test('cannot bypass enclave capabilities during pre-dispatch replacement', async () => {
  load({ AWF_ENCLAVE_AGENT_MODEL_BUDGET_SECRET: 'a'.repeat(64) });
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex')]);
  const { res } = await start();
  expect(requests).toHaveLength(0);
  expect(res.writeHead).toHaveBeenCalledWith(403, expect.any(Object));
  expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('awf_enclave_model_budget_invalid_capability');
});

test('charges automatic retries to the same enclave invocation request budget', async () => {
  const secret = 'a'.repeat(64);
  load({ AWF_ENCLAVE_AGENT_MODEL_BUDGET_SECRET: secret });
  const payload = Buffer.from(JSON.stringify({
    v: 1, invocationId: 'invocation-model-recovery01', maxRequests: 1, maxTokens: null,
  })).toString('base64url');
  const signature = require('crypto').createHmac('sha256', Buffer.from(secret, 'hex')).update(payload).digest('base64url');
  catalog.replaceRuntimeModels('copilot', [record('primary'), record('next')]);
  const { res } = await start({ model: 'primary', messages: [] }, 'copilot', '/chat/completions', {
    headers: { authorization: `Bearer ${payload}.${signature}` },
  });
  await reject(0);
  expect(requests).toHaveLength(1);
  expect(res.writeHead).toHaveBeenCalledWith(429, expect.any(Object));
  expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('awf_enclave_model_budget_request_limit');
});

test('preserves invocation cap responses rather than hiding them as recovery failures', async () => {
  load({ AWF_MAX_RUNS: '1' });
  require('./guards/max-runs-guard').applyMaxRunsInvocation();
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex')]);
  const { res } = await start();
  expect(requests).toHaveLength(0);
  expect(res.writeHead).toHaveBeenCalledWith(429, expect.any(Object));
});

test('does not infer deployment unavailability from a custom provider catalog', async () => {
  catalog.replaceRuntimeModels('openai', [record('available')]);
  const { bytes } = await start({ model: 'custom-deployment', messages: [] }, 'openai');
  expect(sent()).toEqual(bytes);
  await reject(0, 404, 'model_not_found');
  expect(JSON.parse(sent(1)).model).toBe('available');
});

test.each(['unverified', 'incompatible'])('pre-dispatch recovery skips a shared %s reasoning decision and follows approved order', async status => {
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex'), record('compatible')]);
  const { resolveModelReasoning } = require('./model-reasoning');
  const awfReasoning = resolveModelReasoning('gpt-5.3-codex', 'copilot', {
    records: status === 'unverified' ? [] : [record('gpt-5.3-codex', { supportedReasoningEfforts: [] })],
    maintained: false,
  });
  const observe = jest.fn();
  const body = { model: 'gpt-5-codex', messages: [{ role: 'user', content: 'PRIVATE_PROMPT' }], reasoning_effort: 'high' };
  const { req } = await start(body, 'copilot', '/chat/completions', {
    req: { awfReasoning, awfObserveModelDecision: observe },
  });
  expect(requests).toHaveLength(1);
  expect(JSON.parse(sent())).toEqual({ ...body, model: 'compatible' });
  expect(observe.mock.calls.map(([r]) => [r.model, r.outcome, r.compatibility.status])).toEqual([
    ['gpt-5.3-codex', 'skipped', status], ['compatible', 'accepted', 'compatible'],
  ]);
  expect(observe.mock.calls[0][0]).toMatchObject({
    originProvider: 'copilot', originModel: 'gpt-5-codex', endpoint: '/chat/completions',
    eligibilityRevision: req.awfEligibility.revision, catalogueRevision: req.awfCatalogue?.revision,
  });
  expect(getRecoveryAttempts(req)).toEqual([
    { provider: 'copilot', model: 'gpt-5-codex' }, { provider: 'copilot', model: 'compatible' },
  ]);
  expect(JSON.stringify(observe.mock.calls)).not.toContain('PRIVATE_PROMPT');
});

test('pre-dispatch recovery exhausts future efforts without sending inference or changing its public error', async () => {
  catalog.replaceRuntimeModels('copilot', [
    record('gpt-5.3-codex', { supportedReasoningEfforts: ['future-effort'] }),
    record('compatible', { supportedReasoningEfforts: ['future-effort'] }),
  ]);
  const observe = jest.fn();
  const { req, res } = await start({
    model: 'gpt-5-codex', messages: [], reasoning_effort: 'future-effort',
  }, 'copilot', '/chat/completions', { req: { awfObserveModelDecision: observe } });
  expect(requests).toHaveLength(0);
  expect(observe.mock.calls.map(([r]) => [r.model, r.outcome])).toEqual([
    ['gpt-5.3-codex', 'skipped'], ['compatible', 'skipped'], [null, 'exhausted'],
  ]);
  expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
  expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('model_recovery_exhausted');
  expect(getRecoveryAttempts(req)).toBeUndefined();
  expect(req.awfModelFallback).toBeUndefined();
});

test('pre-dispatch recovery accepts unknown native reasoning omission but never emits for a valid direct request', async () => {
  const records = [record('gpt-5.3-codex', { supportedReasoningEfforts: undefined })];
  catalog.replaceRuntimeModels('copilot', records);
  const observe = jest.fn();
  await start({ model: 'gpt-5-codex', messages: [] }, 'copilot', '/chat/completions', {
    req: { awfObserveModelDecision: observe },
  });
  expect(JSON.parse(sent()).model).toBe('gpt-5.3-codex');
  expect(observe.mock.calls[0][0]).toMatchObject({
    outcome: 'accepted', reason: 'fallback_compatible', reasoning: { support: 'unknown' },
  });
  const directObserve = jest.fn();
  const { bytes } = await start({ model: 'gpt-5.3-codex', messages: [] }, 'copilot', '/chat/completions', {
    req: { awfObserveModelDecision: directObserve },
  });
  expect(sent(1)).toEqual(bytes);
  expect(directObserve).not.toHaveBeenCalled();
});

test('bounded assessment blocks deeply nested automatic replacement but leaves the same direct request untouched', async () => {
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex')]);
  let schema = { type: 'string' };
  for (let i = 0; i < 40; i++) schema = { type: 'object', properties: { next: schema } };
  const fields = { messages: [], tools: [{ type: 'function', function: { name: 'check', parameters: schema } }] };
  const observe = jest.fn();
  const { res } = await start({ model: 'gpt-5-codex', ...fields }, 'copilot', '/chat/completions', {
    req: { awfObserveModelDecision: observe },
  });
  expect(requests).toHaveLength(0);
  expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
  expect(observe.mock.calls.map(([r]) => r.outcome)).toEqual(['skipped', 'exhausted']);
  expect(observe.mock.calls[0][0].compatibility.reasons).toContainEqual({
    feature: 'unknown_fields', code: 'assessment_limit',
  });
  const { bytes } = await start({ model: 'gpt-5.3-codex', ...fields });
  expect(sent()).toEqual(bytes);
});

test('pre-dispatch explicit fallback and later retry retain the same original native model identity', async () => {
  load({ AWF_FALLBACK_MODELS: 'first-fallback,other' });
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex'), record('first-fallback'), record('other')]);
  const observe = jest.fn();
  const { req } = await start({ model: 'copilot/gpt-5-codex', messages: [] }, 'copilot', '/chat/completions', {
    req: { awfObserveModelDecision: observe },
  });
  await reject(0, 503, 'overloaded');
  expect(automaticRecoveryCount(req)).toBe(0);
  expect(getRecoveryAttempts(req).map(a => a.model)).toEqual(['gpt-5-codex', 'first-fallback', 'other']);
  expect(requests).toHaveLength(2);
  expect(observe.mock.calls.map(([r]) => [r.model, r.originModel])).toEqual([
    ['first-fallback', 'gpt-5-codex'], ['other', 'gpt-5-codex'],
  ]);
});

test('pre-dispatch automatic recovery and later upstream recovery retain the same original native model identity', async () => {
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex'), record('other')]);
  const observe = jest.fn();
  await start({ model: 'copilot/gpt-5-codex', messages: [] }, 'copilot', '/chat/completions', {
    req: { awfObserveModelDecision: observe },
  });
  await reject(0, 400, 'model_not_supported');
  expect(requests).toHaveLength(2);
  expect(observe.mock.calls.map(([r]) => [r.model, r.originModel])).toEqual([
    ['gpt-5.3-codex', 'gpt-5-codex'], ['other', 'gpt-5-codex'],
  ]);
});

test('pre-dispatch recovery skips a known required omission using the shared pinned decision', async () => {
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex'), record('compatible')]);
  const { resolveReasoning } = require('./catalogue-contract/reasoning');
  const { identity } = require('./catalogue-contract/identity');
  const modelIdentity = identity('copilot', 'gpt-5.3-codex');
  const scope = { provider: 'copilot', channel: 'copilot-api' };
  const awfReasoning = resolveReasoning({
    identity: modelIdentity, scope, facts: [{
      identity: modelIdentity, scope, active: true, authority: 'provider',
      support: 'supported', mode: 'required', rawEfforts: ['high'],
    }],
  });
  const observe = jest.fn();
  await start({ model: 'gpt-5-codex', messages: [] }, 'copilot', '/chat/completions', {
    req: { awfReasoning, awfObserveModelDecision: observe },
  });
  expect(JSON.parse(sent()).model).toBe('compatible');
  expect(observe.mock.calls[0][0]).toMatchObject({
    outcome: 'skipped', reason: 'fallback_incompatible',
    compatibility: { reasoning: { support: 'supported', mode: 'required', code: 'reasoning_effort_required' } },
  });
});

test('pre-dispatch reasoning checks use the trusted concrete target scope instead of native defaults', async () => {
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex')]);
  const observe = jest.fn();
  const host = 'deployment.example.test';
  const { res } = await start({
    model: 'gpt-5-codex', messages: [], reasoning_effort: 'high',
  }, 'copilot', '/chat/completions', {
    host, req: { awfFallbackTarget: { targetHost: host, targetScheme: 'https' }, awfObserveModelDecision: observe },
  });
  expect(requests).toHaveLength(0);
  expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
  expect(observe.mock.calls[0][0]).toMatchObject({
    outcome: 'skipped', reason: 'fallback_unverified',
    reasoning: { scope: { deployment: `https://${host}` } },
  });
});

test('pre-dispatch recovery remains successful when optional observation throws', async () => {
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex')]);
  await start(undefined, 'copilot', '/chat/completions', {
    req: { awfObserveModelDecision: () => { throw new Error('diagnostics failed'); } },
  });
  expect(requests).toHaveLength(1);
  expect(JSON.parse(sent()).model).toBe('gpt-5.3-codex');
});

test('pre-dispatch native recovery honors Chat completion-limit precedence without weakening candidate limits', async () => {
  const boundedRecord = (id, maxOutput) => record(id, {
    capabilities: { supports: { tool_calls: true }, limits: { max_output_tokens: maxOutput } },
  });
  catalog.replaceRuntimeModels('copilot', [
    boundedRecord('gpt-5.3-codex', 50), boundedRecord('compatible', 150),
  ]);
  const body = { model: 'gpt-5-codex', messages: [], max_tokens: 10, max_completion_tokens: 100 };
  await start(body);
  expect(JSON.parse(sent())).toEqual({ ...body, model: 'compatible' });
});

test('pre-dispatch assessment retains runtime pins across an asynchronous transform and catalogue refresh', async () => {
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex', { supportedReasoningEfforts: ['high'] })]);
  const observe = jest.fn();
  const { req } = await start({
    model: 'gpt-5-codex', messages: [], reasoning_effort: 'high',
  }, 'copilot', '/chat/completions', {
    req: { awfObserveModelDecision: observe },
    transform: async body => {
      catalog.replaceRuntimeModels('copilot', [record('gpt-5.3-codex', { supportedReasoningEfforts: ['low'] })]);
      return body;
    },
  });
  expect(JSON.parse(sent())).toMatchObject({ model: 'gpt-5.3-codex', reasoning_effort: 'high' });
  expect(req.awfRuntimePricing.copilot[0].supportedReasoningEfforts).toEqual(['high']);
  expect(observe.mock.calls[0][0]).toMatchObject({
    outcome: 'accepted', reasoning: { supportedEfforts: ['high'] },
    compatibility: { pins: {
      eligibilityRevision: req.awfEligibility.revision, catalogueRevision: req.awfCatalogue?.revision ?? null,
    } },
  });
});

test('unavailable gpt-5.99 fails closed when modelFallback.enabled is false even with a gpt-5 alias installed', async () => {
  load({
    AWF_MODEL_FALLBACK: JSON.stringify({ enabled: false }),
    AWF_MODEL_ALIASES: JSON.stringify({ models: { 'gpt-5': ['copilot/gpt-5*'] } }),
  });
  catalog.replaceRuntimeModels('copilot', [
    record('gpt-5.2', { supportedEndpoints: ['/chat/completions'] }),
    record('gpt-5.4', { supportedEndpoints: ['/chat/completions'] }),
  ]);
  const transform = require('./model-config').makeModelBodyTransform(
    'copilot', { copilot: ['gpt-5.2', 'gpt-5.4'] }, async () => {}, null, catalog.getRuntimeModels, true,
  );
  const { res } = await start(
    { model: 'gpt-5.99', messages: [{ role: 'user', content: 'hi' }] },
    'copilot', '/chat/completions', { transform },
  );
  expect(requests).toHaveLength(1);
  expect(JSON.parse(sent(0)).model).toBe('gpt-5.99');
  await reject(0, 404, 'model_not_found');
  expect(requests).toHaveLength(1);
  expect(res.writeHead).toHaveBeenCalledWith(404, expect.any(Object));
});

test('unavailable gpt-5.99 recovers via coding-tier order when modelFallback.enabled is true even with a gpt-5 alias installed', async () => {
  load({
    AWF_MODEL_FALLBACK: JSON.stringify({ enabled: true, strategy: 'middle_power' }),
    AWF_MODEL_ALIASES: JSON.stringify({ models: { 'gpt-5': ['copilot/gpt-5*'] } }),
  });
  // gpt-5.2 is the only gpt-5.* model, while claude-sonnet-4.6 is a newer standard-tier
  // model and gpt-4.1 would have been the legacy middle_power median. 08a coding-tier
  // recovery should select claude-sonnet-4.6 rather than rewriting via the gpt-5 alias
  // or legacy middle_power median.
  catalog.replaceRuntimeModels('copilot', [
    record('gpt-5.2', { supportedEndpoints: ['/chat/completions'] }),
    record('gpt-4.1', { supportedEndpoints: ['/chat/completions'] }),
    record('claude-sonnet-4.6', { supportedEndpoints: ['/chat/completions'] }),
  ]);
  const transform = require('./model-config').makeModelBodyTransform(
    'copilot', { copilot: ['gpt-5.2', 'gpt-4.1', 'claude-sonnet-4.6'] }, async () => {},
    null, catalog.getRuntimeModels, true,
  );
  const { req } = await start(
    { model: 'gpt-5.99', messages: [{ role: 'user', content: 'hi' }] },
    'copilot', '/chat/completions', { transform },
  );
  expect(requests).toHaveLength(1);
  expect(JSON.parse(sent(0)).model).toBe('claude-sonnet-4.6');
  expect(req.awfModelFallback).toMatchObject({
    requested_model: 'gpt-5.99',
    from_model: 'gpt-5.99',
    model: 'claude-sonnet-4.6',
    reason: 'model_unavailable',
  });
});

test('explicit gpt-5 alias still resolves through its alias when modelFallback.enabled is false', async () => {
  load({
    AWF_MODEL_FALLBACK: JSON.stringify({ enabled: false }),
    AWF_MODEL_ALIASES: JSON.stringify({ models: { 'gpt-5': ['copilot/gpt-5*'] } }),
  });
  catalog.replaceRuntimeModels('copilot', [
    record('gpt-5.2', { supportedEndpoints: ['/chat/completions'] }),
    record('gpt-5.4', { supportedEndpoints: ['/chat/completions'] }),
  ]);
  const transform = require('./model-config').makeModelBodyTransform(
    'copilot', { copilot: ['gpt-5.2', 'gpt-5.4'] }, async () => {}, null, catalog.getRuntimeModels, true,
  );
  const { req } = await start(
    { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] },
    'copilot', '/chat/completions', { transform },
  );
  expect(requests).toHaveLength(1);
  expect(JSON.parse(sent(0)).model).toBe('gpt-5.4');
  expect(req.awfModelFallback).toBeUndefined();
});

test('model-less custom gateway requests resolve via apiProxy.models[""] when modelFallback.enabled is false', async () => {
  load({
    AWF_MODEL_FALLBACK: JSON.stringify({ enabled: false }),
    AWF_MODEL_ALIASES: JSON.stringify({ models: { '': ['openai/gateway-model'] } }),
  });
  catalog.replaceRuntimeModels('openai', [record('gateway-model', { supportedEndpoints: ['/chat/completions'] })]);
  const transform = require('./model-config').makeModelBodyTransform(
    'openai', { openai: ['gateway-model'] }, async () => {}, null, catalog.getRuntimeModels,
  );
  await start(
    { messages: [{ role: 'user', content: 'hi' }] },
    'openai', '/chat/completions', { transform, host: 'gateway.example.com' },
  );
  expect(requests).toHaveLength(1);
  expect(JSON.parse(sent(0)).model).toBe('gateway-model');
});

test('unresolved strict alias with fallback: false still disables automatic runtime recovery', async () => {
  load({
    AWF_MODEL_ALIASES: JSON.stringify({
      models: { strict: { patterns: ['gpt-5.99'], fallback: false } },
    }),
  });
  catalog.replaceRuntimeModels('copilot', [
    record('claude-sonnet-4.6', { supportedEndpoints: ['/chat/completions'] }),
  ]);
  const transform = require('./model-config').makeModelBodyTransform(
    'copilot', { copilot: ['claude-sonnet-4.6'] }, async () => {}, null, catalog.getRuntimeModels, true,
  );
  const { req, res } = await start(
    { model: 'strict', messages: [{ role: 'user', content: 'hi' }] },
    'copilot', '/chat/completions', { transform },
  );
  expect(req.awfModelRecoveryDisabled).toBe(true);
  expect(requests).toHaveLength(1);
  expect(JSON.parse(sent(0)).model).toBe('strict');
  await reject(0, 404, 'model_not_found');
  expect(requests).toHaveLength(1);
  expect(res.writeHead).toHaveBeenCalledWith(404, expect.any(Object));
});

test.each([false, true])('Copilot Chat auto honors policy without inheriting an unused alias fallback flag (opt-in=%s)', async allowAuto => {
  load({
    ...(allowAuto ? { AWF_ALLOWED_MODELS: '["auto"]' } : {}),
    AWF_MODEL_ALIASES: JSON.stringify({
      models: { auto: { patterns: ['copilot/gpt-5.4'], fallback: false } },
    }),
  });
  catalog.replaceRuntimeModels('copilot', [
    record('gpt-5.4', { supportedEndpoints: ['/chat/completions'] }),
  ]);
  const transform = require('./model-config').makeModelBodyTransform(
    'copilot', { copilot: ['gpt-5.4'] }, async () => {}, null, catalog.getRuntimeModels, true,
  );
  const { req, res } = await start(
    { model: 'auto', messages: [{ role: 'user', content: 'hi' }] },
    'copilot', '/chat/completions', { transform, host: 'custom.example.com' },
  );
  expect(req.awfModelRecoveryDisabled).toBeUndefined();
  if (allowAuto) {
    expect(requests).toHaveLength(1);
    expect(JSON.parse(sent(0)).model).toBe('auto');
  } else {
    expect(requests).toHaveLength(0);
    expect(res.writeHead).toHaveBeenCalledWith(403, expect.any(Object));
    expect(JSON.parse(res.end.mock.calls[0][0]).error).toMatchObject({
      type: 'model_policy_violation', reason: 'dynamic_model_unverifiable',
    });
  }
});

test('concurrent alias misses both await the in-flight refresh before cooldown activates', async () => {
  load({
    AWF_MODEL_ALIASES: JSON.stringify({
      models: { strict: { patterns: ['copilot/gpt-5.4'], fallback: false } },
    }),
  });
  const cached = { copilot: [] };
  let finishRefresh;
  let pendingRefresh = null;
  const refresh = jest.fn(() => {
    if (!pendingRefresh) {
      pendingRefresh = new Promise(resolve => {
        finishRefresh = () => {
          cached.copilot = ['gpt-5.4'];
          catalog.replaceRuntimeModels('copilot', [record('gpt-5.4', { supportedEndpoints: ['/chat/completions'] })]);
          resolve();
        };
      });
    }
    return pendingRefresh;
  });
  const transform = require('./model-config').makeModelBodyTransform(
    'copilot', cached, refresh, null, catalog.getRuntimeModels, true,
  );
  const body = Buffer.from(JSON.stringify({ model: 'strict', messages: [] }));
  const first = transform(body, { method: 'POST', url: '/chat/completions' });
  const second = transform(body, { method: 'POST', url: '/chat/completions' });
  finishRefresh();
  const [res1, res2] = await Promise.all([first, second]);
  expect(JSON.parse(res1.toString('utf8')).model).toBe('gpt-5.4');
  expect(JSON.parse(res2.toString('utf8')).model).toBe('gpt-5.4');
});

test('sequential unavailable gpt-5.99 misses reuse the refreshed catalogue during cooldown instead of refetching every turn', async () => {
  load({
    AWF_MODEL_ALIASES: JSON.stringify({ models: { 'gpt-5': ['copilot/gpt-5*'] } }),
  });
  catalog.replaceRuntimeModels('copilot', [
    record('gpt-5.2', { supportedEndpoints: ['/chat/completions'] }),
    record('claude-sonnet-4.6', { supportedEndpoints: ['/chat/completions'] }),
  ]);
  const refresh = jest.fn(async () => {});
  const transform = require('./model-config').makeModelBodyTransform(
    'copilot', { copilot: ['gpt-5.2', 'claude-sonnet-4.6'] }, refresh, null, catalog.getRuntimeModels, true,
  );
  await start(
    { model: 'gpt-5.99', messages: [{ role: 'user', content: 'turn 1' }] },
    'copilot', '/chat/completions', { transform },
  );
  await start(
    { model: 'gpt-5.99', messages: [{ role: 'user', content: 'turn 2' }] },
    'copilot', '/chat/completions', { transform },
  );
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(requests).toHaveLength(2);
  expect(JSON.parse(sent(0)).model).toBe('claude-sonnet-4.6');
  expect(JSON.parse(sent(1)).model).toBe('claude-sonnet-4.6');
});

test('an explicitly authorized initial alias remains a direct primary request', async () => {
  load({ AWF_MODEL_ALIASES: JSON.stringify({ models: { outer: ['copilot/gpt-5.4'] } }) });
  catalog.replaceRuntimeModels('copilot', [record('gpt-5.4', { supportedEndpoints: ['/responses'] })]);
  const transform = require('./model-config').makeModelBodyTransform('copilot', { copilot: ['gpt-5.4'] },
    async () => {}, null, catalog.getRuntimeModels, true);
  const observe = jest.fn();
  await start({ model: 'outer', messages: [
    { role: 'developer', content: 'rule' }, { role: 'user', content: 'hello' },
  ] }, 'copilot', '/chat/completions', { transform, req: { awfObserveModelDecision: observe } });
  expect(requests).toHaveLength(1);
  expect(requests[0].options.path).toBe('/responses');
  expect(JSON.parse(sent()).instructions).toBe('rule');
  expect(observe).not.toHaveBeenCalled();
});
