'use strict';

const { EventEmitter, once } = require('events');
const { PassThrough } = require('stream');
jest.mock('./reasoning-effort-validation');
const { validateReasoningEffort } = require('./reasoning-effort-validation');
const { redactCredentialText } = require('./credential-protection');
const { createDispatchUpstreamRequest } = require('./upstream-dispatch');

function setup() {
  const body = Buffer.from('{"model":"fixture","messages":[]}');
  const req = { method: 'POST', url: '/v1/chat/completions', headers: { authorization: 'invocation' } };
  const res = Object.assign(new EventEmitter(), {
    writeHead: jest.fn(), end: jest.fn(), destroy: jest.fn(),
  });
  const context = {
    body, req, res, targetHost: 'api.example.com', upstreamPath: req.url,
    provider: 'openai', requestId: 'dispatch-test', startTime: Date.now(), span: {},
    requestBytes: body.length,
  };
  const attempt = { allowed: true, settleMissing: jest.fn() };
  const proxyReq = Object.assign(new EventEmitter(), { write: jest.fn(), end: jest.fn() });
  const dependencies = {
    http: { request: jest.fn(() => proxyReq) },
    https: { request: jest.fn(() => proxyReq) },
    proxyAgent: {},
    modelBudget: { beginAttempt: jest.fn(() => attempt) },
    handleUpstreamResponse: jest.fn(), handleRequestError: jest.fn(),
    sendUpstreamRequest: jest.fn(), failBrokerAuth: jest.fn(), sleep: jest.fn(),
    getFallbackModels: jest.fn(() => []), logRequest: jest.fn(),
    getProviderAdapter: jest.fn(() => null),
    metrics: { gaugeDec: jest.fn(), increment: jest.fn(), observe: jest.fn() },
    otel: { endSpan: jest.fn(), endSpanError: jest.fn() },
  };
  return {
    context, attempt, proxyReq, ...dependencies,
    dispatch: createDispatchUpstreamRequest(dependencies),
  };
}

beforeEach(() => validateReasoningEffort.mockReset());

test.each([
  ['retired_model', 'retired_model', 'retired_model', 'retired_model'],
  ['unavailable', 'model_fallback_exhausted', 'model_recovery_exhausted', 'invalid_request_error'],
])('reports %s locally before budgeting or signing', (reason, event, code, type) => {
  const h = setup();
  const { req, res, span, requestId } = h.context;
  req.awfRouting = {};
  req.awfLocalFallbackState = { reason, model: 'fixture', suggestion: 'replacement' };
  const requestSigner = jest.fn();
  h.dispatch({}, { ...h.context, requestSigner });

  expect(req.awfLocalFallbackState).toBeUndefined();
  expect(req.awfRouting.localError).toEqual({ code, type });
  expect(h.logRequest).toHaveBeenCalledWith('warn', event, expect.objectContaining({
    request_id: requestId, model: 'fixture', status: 400,
  }));
  expect(h.metrics.gaugeDec).toHaveBeenCalledTimes(1);
  expect(h.otel.endSpan).toHaveBeenCalledWith(span, 400);
  expect(res.writeHead).toHaveBeenCalledWith(400, {
    'Content-Type': 'application/json', 'X-Request-ID': requestId,
  });
  expect(JSON.parse(res.end.mock.calls[0][0]).error).toMatchObject(
    reason === 'retired_model' ? { type, model: 'fixture', suggestion: 'replacement' } : { type, code },
  );
  expect(h.modelBudget.beginAttempt).not.toHaveBeenCalled();
  expect(requestSigner).not.toHaveBeenCalled();
  expect(h.https.request).not.toHaveBeenCalled();
});

test.each([
  ['/v1/responses', 'gpt-6-luna-decisions?effort=high'],
  ['/v1/responses/compact', 'gpt-6-luna-decisions'],
  ['/v1/embeddings', 'microsoft-decision-1-1'],
  ['/v1/completions', 'microsoft-decision-1-1'],
])('rejects incompatible retried requests to %s for %s', (upstreamPath, model) => {
  const h = setup();
  h.dispatch({}, {
    ...h.context,
    provider: 'copilot', targetHost: 'api.githubcopilot.com', upstreamPath,
    body: Buffer.from(JSON.stringify({ model })), hasRetried: true,
  });
  expect(h.https.request).not.toHaveBeenCalled();
  expect(JSON.parse(h.context.res.end.mock.calls[0][0])).toMatchObject({
    error: { code: 'unsupported_endpoint_for_model' },
  });
});

test.each(['/v1/decisions', '/v1/responses'])('keeps native OpenAI Luna dual-use on %s', upstreamPath => {
  const h = setup();
  h.dispatch({}, {
    ...h.context, upstreamPath, targetHost: 'api.openai.com',
    body: Buffer.from('{"model":"gpt-6-luna"}'),
  });
  expect(h.https.request).toHaveBeenCalledTimes(1);
});

test('does not apply native Copilot protocol evidence to a cleartext deployment', () => {
  const h = setup();
  h.dispatch({}, {
    ...h.context,
    provider: 'copilot', targetHost: 'api.githubcopilot.com', targetScheme: 'http',
    upstreamPath: '/v1/systemone', body: Buffer.from('{"model":"deployment-model"}'),
  });
  expect(h.http.request).toHaveBeenCalledTimes(1);
});

test('rechecks trace propagation for each outbound attempt before signing', () => {
  const saved = process.env.OPENAI_API_TARGET;
  process.env.OPENAI_API_TARGET = 'https://api.example.com';
  try {
    const h = setup();
    const traceparent = '00-aabbccddeeff00112233445566778899-1122334455667788-01';
    h.otel.getRequestTraceHeaders = jest.fn(() => ({ traceparent }));
    const requestSigner = jest.fn(request => request.headers);
    h.dispatch({ baggage: 'private=value', tracestate: 'caller=value' }, {
      ...h.context, requestSigner,
    });
    expect(h.otel.getRequestTraceHeaders).toHaveBeenCalledWith(h.context.span);
    expect(requestSigner.mock.calls[0][0].headers).toEqual({ traceparent });
    expect(h.https.request.mock.calls[0][0].headers).toEqual({ traceparent });

    const retryHeaders = { ...h.https.request.mock.calls[0][0].headers };
    h.dispatch(retryHeaders, { ...h.context, targetHost: 'other.example.com' });
    expect(h.https.request.mock.calls[1][0].headers).toEqual({});
    expect(retryHeaders).toEqual({ traceparent });
  } finally {
    if (saved === undefined) delete process.env.OPENAI_API_TARGET;
    else process.env.OPENAI_API_TARGET = saved;
  }
});

test.each([
  ['invalid_capability', 'capabilityFailure', 'missing', 'capability_missing'],
  ['invalid_capability', 'capabilityFailure', 'scheme', 'capability_scheme'],
  ['invalid_capability', 'capabilityFailure', 'format', 'capability_format'],
  ['invalid_capability', 'capabilityFailure', 'signature', 'capability_signature'],
  ['invalid_capability', 'capabilityFailure', 'claims', 'capability_claims'],
  ['invalid_capability', 'capabilityFailure', 'claims_changed', 'capability_claims_changed'],
  ['token_limit', 'tokenFailure', 'body_missing', 'token_body_missing'],
  ['token_limit', 'tokenFailure', 'input_reservation', 'token_input_reservation'],
  ['token_limit', 'tokenFailure', 'request_json', 'token_request_json'],
  ['token_limit', 'tokenFailure', 'request_shape', 'token_request_shape'],
  ['token_limit', 'tokenFailure', 'output_conflict', 'token_output_conflict'],
  ['token_limit', 'tokenFailure', 'output_shape', 'token_output_shape'],
  ['token_limit', 'tokenFailure', 'stream_options', 'token_stream_options'],
  ['token_limit', 'tokenFailure', 'budget_exhausted', 'token_budget_exhausted'],
  ['request_limit', null, null, null],
  ['invalid_capability', 'capabilityFailure', 'unknown', null],
  ['token_limit', 'tokenFailure', 'unknown', null],
])('rejects %s/%s/%s before signing or transport', (reason, field, failure, event) => {
  const h = setup();
  const requestSigner = jest.fn();
  h.modelBudget.beginAttempt.mockReturnValue({ allowed: false, reason, [field]: failure });
  const status = reason === 'invalid_capability' ? 403 : 429;

  h.dispatch({}, { ...h.context, requestSigner });

  expect(h.modelBudget.beginAttempt).toHaveBeenCalledWith({
    authorization: 'invocation', method: 'POST', path: h.context.upstreamPath, body: h.context.body,
  });
  expect(requestSigner).not.toHaveBeenCalled();
  expect(h.https.request).not.toHaveBeenCalled();
  expect(h.http.request).not.toHaveBeenCalled();
  expect(h.metrics.gaugeDec).toHaveBeenCalledTimes(1);
  expect(h.metrics.gaugeDec).toHaveBeenCalledWith('active_requests', { provider: 'openai' });
  expect(h.metrics.increment).toHaveBeenCalledWith('requests_total', {
    provider: 'openai', method: 'POST', status_class: '4xx',
  });
  expect(h.otel.endSpan).toHaveBeenCalledWith(h.context.span, status);
  expect(h.logRequest).toHaveBeenCalledWith('warn', 'enclave_model_budget_rejected', {
    request_id: 'dispatch-test', provider: 'openai', reason,
  });
  if (reason === 'token_limit') {
    expect(h.logRequest).toHaveBeenCalledWith('warn', 'enclave_model_token_limit', { status });
  }
  if (event) {
    expect(h.logRequest).toHaveBeenCalledWith('warn', `enclave_model_${event}`, { status });
  }
  expect(h.logRequest).toHaveBeenCalledTimes(1 + Number(reason === 'token_limit') + Number(Boolean(event)));
  expect(h.context.res.writeHead).toHaveBeenCalledWith(status, {
    'Content-Type': 'application/json', 'X-Request-ID': 'dispatch-test',
  });
  expect(JSON.parse(h.context.res.end.mock.calls[0][0])).toEqual({
    error: {
      message: 'Enclave model budget exhausted or invalid',
      type: 'awf_enclave_model_budget_error',
      code: `awf_enclave_model_budget_${reason}`,
    },
  });
});

test('destroys an already-started response on budget rejection without writing headers', () => {
  const h = setup();
  h.context.res.headersSent = true;
  h.modelBudget.beginAttempt.mockReturnValue({ allowed: false, reason: 'request_limit' });
  h.dispatch({}, h.context);
  expect(h.context.res.destroy).toHaveBeenCalledTimes(1);
  expect(h.context.res.writeHead).not.toHaveBeenCalled();
  expect(h.context.res.end).not.toHaveBeenCalled();
  expect(h.otel.endSpan).toHaveBeenCalledWith(h.context.span, 429);
});

test('rejects unsupported reasoning effort before beginning a budget attempt', () => {
  const h = setup();
  const error = Object.assign(new Error('Unsupported effort'), { code: 'unsupported_reasoning_effort' });
  validateReasoningEffort.mockImplementation(() => { throw error; });
  h.context.req.awfRouting = {};
  h.dispatch({}, h.context);
  expect(validateReasoningEffort).toHaveBeenCalledWith(
    { model: 'fixture', messages: [] }, 'openai', h.context.upstreamPath, undefined, h.context.req,
    { targetHost: h.context.targetHost, targetScheme: 'https' },
  );
  expect(h.modelBudget.beginAttempt).not.toHaveBeenCalled();
  expect(h.https.request).not.toHaveBeenCalled();
  expect(h.context.req.awfRouting.localError).toEqual({
    code: error.code, type: 'invalid_request_error',
  });
  expect(h.otel.endSpan).toHaveBeenCalledWith(h.context.span, 400);
  expect(h.logRequest).toHaveBeenCalledWith('warn', 'request_validation_failed', expect.objectContaining({
    error_code: error.code, status: 400, path: h.context.req.url,
  }));
  expect(JSON.parse(h.context.res.end.mock.calls[0][0])).toEqual({
    error: { message: error.message, code: error.code, type: 'invalid_request_error' },
  });
});

test('does not swallow unrelated validation errors', () => {
  const h = setup();
  const error = new Error('unexpected validator failure');
  validateReasoningEffort.mockImplementation(() => { throw error; });
  expect(() => h.dispatch({}, h.context)).toThrow(error);
  expect(h.modelBudget.beginAttempt).not.toHaveBeenCalled();
  expect(h.context.res.end).not.toHaveBeenCalled();
});

test('signs the budget-rewritten body and remembers only credential-bearing signed headers', () => {
  const h = setup();
  const rewritten = Buffer.from('{"model":"fixture","messages":[],"max_tokens":12}');
  h.attempt.body = rewritten;
  const signed = {
    Authorization: ['Bearer', 'fixture-signed-value'].join(' '),
    'X-Amz-Security-Token': 'fixture-session-value',
    host: 'api.example.com',
  };
  const requestSigner = jest.fn(() => signed);
  h.dispatch({ 'Content-Length': '1', 'Transfer-Encoding': 'chunked', host: 'api.example.com' }, {
    ...h.context, requestSigner,
  });
  expect(requestSigner).toHaveBeenCalledWith({
    method: 'POST', path: h.context.upstreamPath, body: rewritten, targetHost: h.context.targetHost,
    headers: { host: 'api.example.com', 'content-length': String(rewritten.length) },
  });
  expect(h.https.request).toHaveBeenCalledWith(expect.objectContaining({ headers: signed }), expect.any(Function));
  expect(h.proxyReq.write).toHaveBeenCalledWith(rewritten);
  expect(h.proxyReq.end).toHaveBeenCalledTimes(1);
  expect(h.context.req.awfEnclaveModelBudgetAttempt).toBe(h.attempt);
  for (const value of ['fixture-signed-value', 'fixture-session-value']) {
    expect(redactCredentialText(h.context.req, value)).not.toContain(value);
  }
  expect(redactCredentialText(h.context.req, signed.host)).toBe(signed.host);
  expect(h.attempt.settleMissing).not.toHaveBeenCalled();
});

test('settles the attempt and reports signing failure without starting transport', () => {
  const h = setup();
  const error = new Error('signer unavailable');
  h.dispatch({}, { ...h.context, requestSigner: () => { throw error; } });
  expect(h.attempt.settleMissing).toHaveBeenCalledTimes(1);
  expect(h.otel.endSpanError).toHaveBeenCalledWith(h.context.span, error, 503);
  expect(h.handleRequestError).toHaveBeenCalledWith(error, expect.objectContaining({
    res: h.context.res, req: h.context.req, requestId: 'dispatch-test', provider: 'openai',
    targetHost: h.context.targetHost, startTime: h.context.startTime,
    statusCode: 503, clientMessage: 'AWS request signing unavailable',
  }));
  h.handleRequestError.mock.calls[0][1].extraMetrics();
  expect(h.metrics.increment).toHaveBeenCalledWith('requests_total', {
    provider: 'openai', method: 'POST', status_class: '5xx',
  });
  expect(h.https.request).not.toHaveBeenCalled();
  expect(h.http.request).not.toHaveBeenCalled();
});

test('settles an attempt cancelled during budget admission before signing', () => {
  const h = setup();
  const requestSigner = jest.fn();
  h.modelBudget.beginAttempt.mockImplementation(() => {
    h.context.req.awfUpstreamCancellation.cancel();
    return h.attempt;
  });
  h.dispatch({}, { ...h.context, requestSigner });
  expect(h.attempt.settleMissing).toHaveBeenCalledTimes(1);
  expect(requestSigner).not.toHaveBeenCalled();
  expect(h.https.request).not.toHaveBeenCalled();
});

test.each([
  ['https', 'api.example.com', 'api.example.com', 443, false],
  ['http', 'localhost', 'localhost', 80, false],
  ['https', '[::1]:8443', '::1', 8443, true],
  ['http', '[::1]:8080', '::1', 8080, false],
])('constructs unsigned %s transport options for %s', (targetScheme, targetHost, hostname, port, trusted) => {
  const h = setup();
  h.context.req.awfTrustedService = trusted;
  const headers = { host: targetHost };
  h.dispatch(headers, { ...h.context, targetScheme, targetHost });
  const transport = targetScheme === 'http' ? h.http : h.https;
  const otherTransport = targetScheme === 'http' ? h.https : h.http;
  expect(transport.request).toHaveBeenCalledWith({
    hostname, port, path: h.context.upstreamPath, method: 'POST', headers,
    agent: h.proxyAgent, signal: h.context.req.awfUpstreamCancellation.controller.signal,
    ...(trusted ? { rejectUnauthorized: true } : {}),
  }, expect.any(Function));
  expect(otherTransport.request).not.toHaveBeenCalled();
  expect(h.proxyReq.write).toHaveBeenCalledWith(h.context.body);
  expect(h.proxyReq.end).toHaveBeenCalledTimes(1);
});

test('destroys a late upstream response after cancellation without processing it', () => {
  const h = setup();
  h.dispatch({}, h.context);
  h.getProviderAdapter.mockClear();
  h.context.req.awfUpstreamCancellation.cancel();
  const proxyRes = { destroy: jest.fn() };
  h.https.request.mock.calls[0][1](proxyRes);
  expect(proxyRes.destroy).toHaveBeenCalledTimes(1);
  expect(h.getProviderAdapter).not.toHaveBeenCalled();
  expect(h.handleUpstreamResponse).not.toHaveBeenCalled();
  expect(h.attempt.settleMissing).toHaveBeenCalledTimes(1);
  expect(h.metrics.gaugeDec).toHaveBeenCalledTimes(1);
});

test('rejects trusted-service redirects before auth readiness and response forwarding', () => {
  const h = setup();
  h.context.req.awfTrustedService = true;
  h.dispatch({}, h.context);
  h.getProviderAdapter.mockClear();
  const proxyRes = Object.assign(new EventEmitter(), { statusCode: 302, destroy: jest.fn() });
  h.https.request.mock.calls[0][1](proxyRes);
  proxyRes.emit('error', new Error('redirect stream closed'));
  expect(proxyRes.destroy).toHaveBeenCalledTimes(1);
  expect(h.context.req.awfUpstreamCancellation.cancelled).toBe(true);
  expect(h.context.req.awfUpstreamCancellation.finalized).toBe(true);
  expect(h.attempt.settleMissing).toHaveBeenCalledTimes(1);
  expect(h.metrics.gaugeDec).toHaveBeenCalledTimes(1);
  expect(h.otel.endSpan).toHaveBeenCalledWith(h.context.span, 502);
  expect(h.context.res.writeHead).toHaveBeenCalledWith(502, { 'Content-Type': 'application/json' });
  expect(JSON.parse(h.context.res.end.mock.calls[0][0]).error.code).toBe('trusted_service_redirect');
  expect(h.getProviderAdapter).not.toHaveBeenCalled();
  expect(h.handleUpstreamResponse).not.toHaveBeenCalled();
});

test.each([
  [200, true, true], [299, true, true], [401, true, false], [403, true, false],
  [302, true, null], [500, true, null], [200, false, null],
])('records auth readiness for status %i only with renewable auth %s', (statusCode, renewableAuth, ready) => {
  const h = setup();
  const recordAuthReadiness = jest.fn();
  h.getProviderAdapter.mockReturnValue({ renewableAuth, recordAuthReadiness });
  h.dispatch({}, h.context);
  const proxyRes = { statusCode, headers: {} };
  h.https.request.mock.calls[0][1](proxyRes);
  if (ready === null) expect(recordAuthReadiness).not.toHaveBeenCalled();
  else expect(recordAuthReadiness).toHaveBeenCalledWith(ready);
  expect(h.context.req.awfUpstreamCancellation.responseStarted).toBe(true);
  expect(h.handleUpstreamResponse).toHaveBeenCalledWith(proxyRes, {}, expect.objectContaining({
    body: h.context.body, req: h.context.req, res: h.context.res, provider: 'openai',
    onRetry: expect.any(Function), onModelNotSupportedRetry: expect.any(Function),
    onWireApiEndpointRetry: expect.any(Function), onModelEndpointBlockedRetry: expect.any(Function),
  }));
});

test('protects upstream headers and body before forwarding the response with signed headers', async () => {
  const h = setup();
  const credential = 'fixture-dispatch-credential';
  const outboundHeaders = { authorization: ['Bearer', credential].join(' ') };
  h.dispatch({}, { ...h.context, requestSigner: () => outboundHeaders });
  const proxyRes = Object.assign(new PassThrough(), {
    statusCode: 200, headers: { 'x-upstream-echo': credential },
  });
  h.https.request.mock.calls[0][1](proxyRes);
  const [protectedResponse, headers] = h.handleUpstreamResponse.mock.calls[0];
  expect(protectedResponse).not.toBe(proxyRes);
  expect(headers).toBe(outboundHeaders);
  expect(protectedResponse.headers['x-upstream-echo']).not.toContain(credential);
  let output = '';
  protectedResponse.on('data', chunk => { output += chunk; });
  const finished = once(protectedResponse, 'end');
  proxyRes.end(`{"echo":"${credential}","message":"safe"}`);
  await finished;
  expect(output).not.toContain(credential);
  expect(JSON.parse(output).message).toBe('safe');
  expect(h.attempt.settleMissing).not.toHaveBeenCalled();
});

test('fails closed and settles the attempt when response inspection is unsupported', () => {
  const h = setup();
  h.dispatch({}, {
    ...h.context, requestSigner: () => ({ authorization: ['Bearer', 'fixture-inspection-value'].join(' ') }),
  });
  const proxyRes = Object.assign(new EventEmitter(), {
    statusCode: 200, headers: { 'content-encoding': 'unsupported-fixture' }, destroy: jest.fn(),
  });
  h.https.request.mock.calls[0][1](proxyRes);
  expect(proxyRes.destroy).toHaveBeenCalledTimes(1);
  expect(h.attempt.settleMissing).toHaveBeenCalledTimes(1);
  expect(h.otel.endSpanError).toHaveBeenCalledWith(h.context.span, expect.any(Error), 502);
  expect(h.handleRequestError).toHaveBeenCalledWith(expect.any(Error), {
    res: h.context.res, requestId: 'dispatch-test', provider: 'openai', req: h.context.req,
    targetHost: h.context.targetHost, startTime: h.context.startTime,
    statusCode: 502, clientMessage: 'Upstream response could not be safely inspected',
  });
  expect(h.handleUpstreamResponse).not.toHaveBeenCalled();
});
