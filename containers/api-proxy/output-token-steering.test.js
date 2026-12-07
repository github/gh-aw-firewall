'use strict';

const { EventEmitter } = require('events');
require('./test-helpers/token-tracker-setup');

jest.mock('./guards/timeout-steering', () => ({
  hasCrossedTimeoutSteeringThreshold: jest.fn(() => false),
  getPendingTimeoutSteeringWarning: jest.fn(() => null),
  claimTimeoutSteeringWarning: jest.fn(),
}));
jest.mock('./guards/ai-credits-guard', () => ({
  hasCrossedAiCreditSteeringThreshold: jest.fn(() => false),
  getPendingAiCreditSteeringWarning: jest.fn(() => null),
  claimAiCreditSteeringWarning: jest.fn(),
}));
jest.mock('./logging', () => ({
  ...jest.requireActual('./logging'),
  logRequest: jest.fn(),
}));

const guard = require('./guards/output-token-steering');
const { logRequest } = require('./logging');
const timeout = require('./guards/timeout-steering');
const credits = require('./guards/ai-credits-guard');
const { injectRequestSteering } = require('./steering-injection');
const { setupTokenTracking } = require('./upstream-token');
const { trackTokenUsage } = require('./token-tracker-http');

const opening = { role: 'user', content: 'Work on this task' };
const initial = { model: 'test-model', max_tokens: 100, messages: [opening] };
const toolBody = { ...initial, messages: [opening, { role: 'assistant', content: null }, { role: 'tool', content: 'result' }] };
const body = value => Buffer.from(JSON.stringify(value));
const request = (purpose, url = '/v1/chat/completions') => ({ method: 'POST', url, awfRequestContext: { purpose } });

function deliver(response, { input = initial, purpose, streaming = false, provider = 'openai', url } = {}) {
  const req = request(purpose, url);
  injectRequestSteering(body(input), provider, req, 'source');
  const upstream = new EventEmitter();
  upstream.statusCode = 200;
  upstream.headers = { 'content-type': streaming ? 'text/event-stream' : 'application/json' };
  setupTokenTracking(upstream, body(input), {
    requestId: 'source', provider, req, startTime: Date.now(),
    trackTokenUsage: (stream, opts) => trackTokenUsage(stream, { ...opts, onUsage: undefined, onSpanEnd: undefined }),
    sanitizeForLog: value => value, metrics: { increment: jest.fn() }, otel: {}, logRequest: jest.fn(),
  });
  upstream.emit('data', Buffer.from(response));
  upstream.emit('end');
}

function inject(input = toolBody, purpose, provider = 'openai', url) {
  const req = request(purpose, url);
  const result = injectRequestSteering(body(input), provider, req, 'next');
  return { ...result, req };
}

beforeEach(() => {
  process.env.AWF_ENABLE_TOKEN_STEERING = 'true';
  guard.resetOutputTokenSteeringForTests();
  jest.clearAllMocks();
  timeout.getPendingTimeoutSteeringWarning.mockReturnValue(null);
  credits.getPendingAiCreditSteeringWarning.mockReturnValue(null);
});
afterEach(() => { delete process.env.AWF_ENABLE_TOKEN_STEERING; });
afterAll(async () => { await require('./token-tracker').closeLogStream(); });

test('a near miss warns only its own conversation, once per threshold after acknowledgement', () => {
  deliver(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 57 }, choices: [{ finish_reason: 'tool_calls' }] }));
  expect(inject({ ...toolBody, messages: [{ ...opening, content: 'Another task' }, ...toolBody.messages.slice(1)] }).steering).toBeNull();
  expect(inject(initial).steering).toBeNull();
  const first = inject();
  expect(first.steering).toMatchObject({ type: 'token', trigger: 'threshold', threshold: 50 });
  expect(first.body.toString()).toContain('57 of 100 output tokens');
  expect(inject().steering).toBeNull();
  first.req.awfSteeringDelivery.release();
  const retry = inject();
  retry.req.awfSteeringDelivery.acknowledge();
  expect(inject().steering).toBeNull();
  deliver(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 75 }, choices: [{ finish_reason: 'tool_calls' }] }));
  expect(inject().steering).toMatchObject({ type: 'token', threshold: 75 });
});

test.each([
  ['chat length', { usage: { prompt_tokens: 1, completion_tokens: 2 }, choices: [{ finish_reason: 'length' }] }],
  ['chat null at cap', { usage: { prompt_tokens: 1, completion_tokens: 100 }, choices: [{ finish_reason: null }] }],
  ['messages max_tokens', { usage: { input_tokens: 1, output_tokens: 2 }, stop_reason: 'max_tokens' }],
  ['responses incomplete', { usage: { input_tokens: 1, output_tokens: 2 }, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }],
  ['Gemini max tokens', { usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2 }, candidates: [{ finishReason: 'MAX_TOKENS' }] }],
])('detects hard hit from %s', (_name, response) => {
  deliver(JSON.stringify(response));
  expect(inject().steering).toMatchObject({ type: 'token', trigger: 'hit', threshold: null });
});

test.each([
  {
    provider: 'anthropic', url: '/v1/messages',
    input: { max_tokens: 100, messages: [opening] },
    next: { max_tokens: 100, messages: [opening, { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-1', name: 'read', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'result' }] }] },
    response: { usage: { input_tokens: 1, output_tokens: 100 }, stop_reason: 'max_tokens' },
  },
  {
    provider: 'openai', url: '/v1/responses',
    input: { max_output_tokens: 100, input: [opening] },
    next: { max_output_tokens: 100, input: [opening, { type: 'function_call', call_id: 'call-1', name: 'read', arguments: '{}' }, { type: 'function_call_output', call_id: 'call-1', output: 'result' }] },
    response: { usage: { input_tokens: 1, output_tokens: 100 }, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
  },
])('delivers an output hit on the next $url tool result', ({ provider, url, input, next, response }) => {
  deliver(JSON.stringify(response), { provider, url, input });
  const result = inject(next, undefined, provider, url);
  expect(result.steering).toMatchObject({ type: 'token', trigger: 'hit' });
  expect(result.body.toString()).toContain('[AWF OUTPUT TOKEN WARNING]');
});

test.each([
  ['chat', 'data: {"choices":[{"finish_reason":"length"}]}\n\ndata: {"usage":{"prompt_tokens":1,"completion_tokens":100}}\n\n'],
  ['messages', 'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":100}}\n\n'],
  ['responses', 'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":1,"output_tokens":100}}}'],
  ['Gemini', 'data: {"candidates":[{"finishReason":"MAX_TOKENS"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":100}}\n\n'],
])('tracks %s streamed finish events, including the final partial line', (_name, response) => {
  deliver(response, { streaming: true });
  const warning = inject();
  expect(warning.steering).toMatchObject({ type: 'token', trigger: 'hit' });
  expect(warning.body.toString()).toContain('100 of 100 output tokens');
});

test.each([
  ['stop', true, 'threshold'],
  ['tool_calls', false, 'threshold'],
  ['stop', false, 'hit'],
])('tracks terminal %s (newline=%s) without losing earlier limit hits', (finish, newline, trigger) => {
  const firstFinish = trigger === 'hit' ? 'length' : null;
  const sse = value => `data: ${JSON.stringify(value)}`;
  deliver([
    sse({ choices: [{ finish_reason: firstFinish }] }),
    sse({ choices: [{ finish_reason: null }, { finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 100 } }),
  ].join('\n\n') + (newline ? '\n\n' : ''), { streaming: true });
  expect(inject().steering).toMatchObject({ type: 'token', trigger, threshold: trigger === 'hit' ? null : 75 });
});

test('classification and disabled steering neither create nor receive warnings', () => {
  deliver(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 75 } }), { purpose: 'routing_classification' });
  expect(inject().steering).toBeNull();
  process.env.AWF_ENABLE_TOKEN_STEERING = 'false';
  deliver(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 75 } }));
  process.env.AWF_ENABLE_TOKEN_STEERING = 'true';
  expect(inject().steering).toBeNull();
  deliver(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 75 } }));
  expect(inject(toolBody, 'routing_classification').steering).toBeNull();
  expect(inject().steering.type).toBe('token');
});

test.each(['timeout', 'ai_credit'])('ranks a %s little-left notice between hard hits and near misses', type => {
  const delivery = { acknowledge: () => true, release: () => {}, legacyThreshold: () => null };
  const notice = { rank: 0.5, trigger: 'little_left', threshold: null, message: 'little left' };
  timeout.claimTimeoutSteeringWarning.mockReturnValue(delivery);
  credits.claimAiCreditSteeringWarning.mockReturnValue(delivery);
  const [pending, claim] = type === 'timeout'
    ? [timeout.getPendingTimeoutSteeringWarning, timeout.claimTimeoutSteeringWarning]
    : [credits.getPendingAiCreditSteeringWarning, credits.claimAiCreditSteeringWarning];
  pending.mockReturnValue(notice);
  deliver(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 75 } }));
  expect(inject().steering.type).toBe(type);
  expect(claim).toHaveBeenCalledWith(0.5, expect.any(String));
  deliver(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 100 }, choices: [{ finish_reason: null }] }));
  expect(inject().steering.type).toBe('token');
});

test('audits output notices once per acknowledged delivery, including later conversations', () => {
  const usage = JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 75 } });
  const audit = () => logRequest.mock.calls.filter(([, event]) => event === 'token_steering');
  deliver(usage);
  const failed = inject().req.awfSteeringDelivery;
  expect(audit()).toHaveLength(0);
  failed.release();
  failed.acknowledge();
  expect(audit()).toHaveLength(0);

  const retry = inject();
  retry.req.awfSteeringDelivery.acknowledge();
  retry.req.awfSteeringDelivery.acknowledge();
  expect(retry.steering.first).toBe(true);
  expect(audit()).toEqual([['info', 'token_steering', expect.objectContaining({
    request_id: 'next', trigger: 'threshold', threshold: 75, output_tokens: 75, output_cap: 100,
  })]]);

  const otherOpening = { ...opening, content: 'Another task' };
  deliver(usage, { input: { ...initial, messages: [otherOpening] } });
  const other = inject({ ...toolBody, messages: [otherOpening, ...toolBody.messages.slice(1)] });
  other.req.awfSteeringDelivery.acknowledge();
  expect(other.steering.first).toBe(false);
  expect(audit()).toHaveLength(2);
});

test('requires a valid explicit cap for a near miss, and accepts all request cap names', () => {
  for (const key of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    expect(guard.requestOutputCap(body({ [key]: 100 }))).toBe(100);
  }
  deliver(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 100 } }), { input: { ...initial, max_tokens: undefined } });
  expect(inject().steering).toBeNull();
});

test.each([50, 75])('uses the native Gemini output cap for a %i%% warning', output => {
  const url = '/v1beta/models/m:generateContent';
  const input = { generationConfig: { maxOutputTokens: 100 }, contents: [{ role: 'user', parts: [{ text: 'Work on this task' }] }] };
  const next = { ...input, contents: [...input.contents,
    { role: 'model', parts: [{ functionCall: { name: 'read', args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'read', response: {} } }] },
  ] };
  deliver(JSON.stringify({ usageMetadata: { promptTokenCount: 1, candidatesTokenCount: output }, candidates: [{ finishReason: 'STOP' }] }),
    { input, provider: 'gemini', url });
  const result = inject(next, undefined, 'gemini', url);
  expect(result.steering).toMatchObject({ type: 'token', trigger: 'threshold', threshold: output });
  expect(result.body.toString()).toContain(`${output} of 100 output tokens`);
});

test('links a string-input Responses request to its tool-result continuation', () => {
  const url = '/v1/responses';
  deliver(JSON.stringify({
    id: 'resp-string',
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    usage: { input_tokens: 1, output_tokens: 100 },
  }), { url, input: { input: opening.content, max_output_tokens: 100 } });
  const next = { input: [{ type: 'function_call_output', call_id: 'call-1', output: 'result' }] };
  expect(inject({ ...next, previous_response_id: 'unrelated' }, undefined, 'openai', url).steering).toBeNull();
  expect(inject({ ...next, previous_response_id: 'resp-string' }, undefined, 'openai', url).steering)
    .toMatchObject({ type: 'token', trigger: 'hit' });
});

test('links known stored Responses continuations without sharing warnings with unrelated ones', () => {
  const { STORED_RESPONSE_CONVERSATION } = require('./guards/steering-thresholds');
  const target = { conversation: STORED_RESPONSE_CONVERSATION };
  guard.recordOutputUsage('original', 100, 75, undefined, 'resp-1');
  expect(guard.outputConversation(target, body({ previous_response_id: 'resp-1' }))).toBe('original');
  expect(guard.outputConversation(target, body({ previous_response_id: 'other' }))).toBeNull();
  const one = guard.outputConversation(target, body({ conversation: 'conv-1' }));
  const two = guard.outputConversation(target, body({ conversation: 'conv-2' }));
  expect(one).not.toBe(two);
});
