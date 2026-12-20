const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const zlib = require('zlib');
const { createUpstreamResponseHandlers } = require('./upstream-response');
const { createRoutingObservation } = require('./routing-observation');
const { createCopilotAdapter } = require('./providers/copilot');
const { buildRequestHeaders } = require('./request-headers');

function createDependencies() {
  return {
    metrics: {
      statusClass: jest.fn(() => '5xx'),
      gaugeDec: jest.fn(),
      increment: jest.fn(),
      observe: jest.fn(),
    },
    logRequest: jest.fn(),
    sanitizeForLog: (value, maxLen = 200) => String(value || '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, maxLen),
    otel: { endSpan: jest.fn(), endSpanError: jest.fn(), setTokenAttributes: jest.fn(), setBudgetAttributes: jest.fn() },
    handleRequestError: jest.fn(),
    trackTokenUsage: jest.fn(),
    applyMaxRunsInvocation: jest.fn(),
    applyPermissionDenied: jest.fn(),
    extractBillingHeaders: jest.fn(() => null),
    parseDeprecatedHeaderFromBody: jest.fn(() => null),
    learnAndStripDeprecatedHeaderValue: jest.fn(() => false),
  };
}

function createProxyRes({ statusCode, headers }) {
  const proxyRes = new EventEmitter();
  proxyRes.statusCode = statusCode;
  proxyRes.headers = headers;
  proxyRes.pipe = jest.fn((dest) => {
    const chunks = [];
    proxyRes.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    proxyRes.on('end', () => dest.end(Buffer.concat(chunks)));
    return dest;
  });
  return proxyRes;
}

describe('upstream-response', () => {
  test.each([400, 503])('routing classifiers bypass retry buffering and error capture for %i', statusCode => {
    const deps = createDependencies();
    const proxyRes = createProxyRes({ statusCode, headers: {} });
    const onModelFallback = jest.fn();
    const res = { writeHead: jest.fn(), end: jest.fn() };
    createUpstreamResponseHandlers(deps).handleUpstreamResponse(proxyRes, {}, {
      provider: 'copilot', req: { method: 'POST', url: '/v1/responses', awfRequestContext: { purpose: 'routing_classification' } },
      body: Buffer.from('{}'), res, onModelFallback, startTime: Date.now(),
    });
    expect(proxyRes.pipe).toHaveBeenCalledWith(res);
    proxyRes.emit('end');
    expect(onModelFallback).not.toHaveBeenCalled();
    expect(deps.logRequest).not.toHaveBeenCalledWith('warn', 'upstream_error_response', expect.anything());
  });

  test('forwards oversized fallback errors but logs only the redacted buffered prefix', () => {
    const deps = createDependencies();
    const proxyRes = createProxyRes({ statusCode: 503, headers: { 'set-cookie': 'session=abc' } });
    const res = { writeHead: jest.fn(), write: jest.fn(() => true), end: jest.fn() };
    const prefix = Buffer.from('failure token=abc123');
    const overflow = Buffer.alloc(65536);
    const onModelFallback = jest.fn();
    createUpstreamResponseHandlers(deps).handleUpstreamResponse(proxyRes, {}, {
      provider: 'openai', req: { method: 'POST', url: '/v1/responses' }, requestId: 'local',
      body: Buffer.from('{}'), res, onModelFallback, startTime: Date.now(),
    });
    proxyRes.emit('data', prefix);
    proxyRes.emit('data', overflow);
    proxyRes.emit('end');

    expect(res.write).toHaveBeenNthCalledWith(1, prefix);
    expect(res.write).toHaveBeenNthCalledWith(2, overflow);
    expect(onModelFallback).not.toHaveBeenCalled();
    const fields = deps.logRequest.mock.calls.find(([, event]) => event === 'upstream_error_response')[2];
    expect(fields.response_headers['set-cookie']).toBeUndefined();
    expect(fields.response_body).toContain('[REDACTED]');
    expect(fields.response_body_bytes).toBe(prefix.length + overflow.length);
    expect(fields.response_body_captured_bytes).toBe(prefix.length);
    expect(fields.response_body_truncated).toBe(true);
    expect(deps.otel.endSpan).toHaveBeenCalledTimes(1);
  });

  test('preserves public exports and testing helpers after module extraction', () => {
    const response = require('./upstream-response');
    const classification = require('./upstream-error-classification');
    const logging = require('./upstream-error-logging');

    expect(Object.keys(response).sort()).toEqual([
      'MAX_MODEL_NOT_SUPPORTED_RETRIES',
      '_testing',
      'createUpstreamResponseHandlers',
      'parseModelEndpointBlockedFromBody',
      'parseModelNotSupportedFromBody',
    ]);
    expect(response.parseModelNotSupportedFromBody).toBe(classification.parseModelNotSupportedFromBody);
    expect(response.parseModelEndpointBlockedFromBody).toBe(classification.parseModelEndpointBlockedFromBody);
    expect(response.MAX_MODEL_NOT_SUPPORTED_RETRIES).toBe(2);
    expect(response._testing).toEqual({
      buildCopilotAuthErrorMessage: require('./upstream-log').buildCopilotAuthErrorMessage,
      extractRequestModel: logging.extractRequestModel,
      summarizeRequestTools: logging.summarizeRequestTools,
      shouldCaptureErrorBodyChunk: expect.any(Function),
    });
  });

  test.each([
    ['foundry', 'resource.services.ai.azure.com', 'https', '/providers/microsoft/v1/systemone', 1],
    ['copilot', 'api.githubcopilot.com', 'https', '/v1/systemone', 1],
    ['copilot', 'api.githubcopilot.com', 'http', '/v1/systemone', 0],
    ['copilot', 'deployment.example.com', 'https', '/v1/systemone', 0],
  ])('accounts for System One on %s at %s over %s by its resolved upstream path', (provider, targetHost, targetScheme, upstreamPath, calls) => {
    const deps = createDependencies();
    const { handleUpstreamResponse } = createUpstreamResponseHandlers(deps);
    const proxyRes = createProxyRes({
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
    });
    const req = { method: 'POST', url: '/systemone', headers: {} };
    const res = { writeHead: jest.fn(), end: jest.fn() };
    const body = Buffer.from('{}');

    handleUpstreamResponse(proxyRes, {}, {
      body,
      res,
      provider,
      requestId: 'system-one-decision',
      req,
      targetHost,
      targetScheme,
      upstreamPath,
      startTime: Date.now(),
      span: {},
      requestBytes: body.length,
    });
    proxyRes.emit('data', Buffer.from('{}'));
    proxyRes.emit('end');

    expect(deps.applyMaxRunsInvocation).toHaveBeenCalledTimes(calls);
  });

  test.each([false, true])('distinguishes upstream stream failure from downstream cancellation (client closes first: %s)', clientClosesFirst => {
    const deps = createDependencies();
    const failures = [];
    const records = [];
    const observation = createRoutingObservation({
      getSelection: () => ({
        provider: 'copilot', wire_model: 'test-model',
        choice: { id: 'choice-test', model: 'github-copilot/test-model' },
      }),
      recordFailure: code => failures.push(code),
      observer: { record: record => records.push(record) },
    });
    const req = { method: 'POST', url: '/chat/completions', headers: {} };
    const res = new EventEmitter();
    res.statusCode = 200;
    res.writableFinished = false;
    res.writeHead = jest.fn();
    res.write = jest.fn();
    res.end = jest.fn();
    res.destroy = jest.fn(() => {
      res.destroyed = true;
      res.emit('close');
    });
    observation.observeRequest(req, res, { name: 'copilot' });
    const body = Buffer.from('{"model":"test-model","stream":true}');
    req.awfRouting.bodyTransform(body);
    deps.handleRequestError.mockImplementation((_error, { onHeadersSent }) => onHeadersSent());
    const { handleUpstreamResponse } = createUpstreamResponseHandlers(deps);
    const proxyRes = createProxyRes({ statusCode: 200, headers: { 'content-type': 'text/event-stream' } });
    handleUpstreamResponse(proxyRes, {}, {
      req, res, body, provider: 'copilot', requestId: 'stream-failure',
      targetHost: 'unused', upstreamPath: '/chat/completions',
      startTime: Date.now(), span: {}, requestBytes: body.length,
    });
    if (clientClosesFirst) res.destroy();
    proxyRes.emit('aborted');
    proxyRes.emit('error', new Error('upstream reset'));
    expect(failures).toEqual(clientClosesFirst ? [] : ['provider_unavailable']);
    expect(records).toEqual([expect.objectContaining({ outcome: 'aborted', status: 200 })]);
  });

  test.each([200, 400, 401, 403])('retains real wire auth context and original response classification for %s', statusCode => {
    const deps = createDependencies();
    const { handleUpstreamResponse } = createUpstreamResponseHandlers(deps);
    const req = { method: 'POST', url: '/responses', headers: { 'copilot-integration-id': 'copilot-developer-cli' } };
    const adapter = createCopilotAdapter({
      AWF_ENCLAVE_PROXY_DIAGNOSTICS: '1',
      COPILOT_GITHUB_TOKEN: 'github_pat_SYNTHETIC_PRIVATE_CREDENTIAL',
    });
    const body = Buffer.from('{"model":"test","messages":[]}');
    const headers = buildRequestHeaders(body, body.length, req, {
      injectHeaders: adapter.getAuthHeaders(req), provider: 'copilot',
      targetHost: adapter.getTargetHost(req), requestId: 'synthetic-test',
    });
    const proxyRes = createProxyRes({ statusCode, headers: { 'content-type': 'application/json' } });
    const res = { writeHead: jest.fn(), end: jest.fn() };
    handleUpstreamResponse(proxyRes, headers, {
      body, res, provider: 'copilot', requestId: 'synthetic-test', req,
      targetHost: adapter.getTargetHost(req), upstreamPath: '/chat/completions',
      startTime: Date.now(), span: {}, requestBytes: body.length,
      hasRetried: true, modelNotSupportedRetryCount: 2,
    });
    const response = Buffer.from(statusCode === 200 ? '{}' : '{"error":{"code":"expired_token"}}');
    proxyRes.emit('data', response);
    proxyRes.emit('end');
    const auth = deps.logRequest.mock.calls.filter(([, event]) => event === 'copilot_auth_diagnostic');
    expect(auth).toHaveLength(1);
    expect(auth[0][2]).toMatchObject({
      status: statusCode, credential_source: 'github_token', credential_kind: 'fine_grained_pat',
      target: 'standard', target_match: 'yes', method: 'post', endpoint: 'chat_completions',
      authorization: 'bearer', authorization_match: 'yes', integration: 'cli', integration_match: 'no',
      error_class: statusCode === 200 ? 'none' : 'expired',
    });
    expect(JSON.stringify(auth)).not.toContain('SYNTHETIC_PRIVATE_CREDENTIAL');
    expect(res.end).toHaveBeenCalledWith(response);
  });

  test('translates a buffered upstream Chat Completions response back to Responses', () => {
    const deps = createDependencies();
    const { handleUpstreamResponse } = createUpstreamResponseHandlers(deps);
    const proxyRes = createProxyRes({
      statusCode: 200,
      headers: { 'content-type': 'application/json', 'content-length': '80' },
    });
    const res = { writeHead: jest.fn(), end: jest.fn() };
    const body = Buffer.from(JSON.stringify({
      model: 'claude-haiku-4.5',
      input: 'hello',
    }));
    const upstreamBody = Buffer.from(JSON.stringify({
      id: 'chatcmpl_1',
      model: 'claude-haiku-4.5',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    }));

    handleUpstreamResponse(proxyRes, {}, {
      body,
      res,
      provider: 'copilot',
      requestId: 'wire-api-req',
      req: { method: 'POST', url: '/responses' },
      targetHost: 'api.githubcopilot.com',
      startTime: Date.now() - 10,
      span: {},
      requestBytes: body.length,
      hasRetried: false,
      onRetry: jest.fn(),
      wireApiCompatibility: {
        requestedEndpoint: '/responses',
        upstreamEndpoint: '/chat/completions',
        direction: 'responses_to_chat',
      },
    });

    proxyRes.emit('data', upstreamBody);
    proxyRes.emit('end');

    expect(res.writeHead).toHaveBeenCalledWith(200, expect.not.objectContaining({
      'content-length': '80',
    }));
    expect(JSON.parse(res.end.mock.calls[0][0].toString('utf8'))).toMatchObject({
      object: 'response',
      output: [{
        type: 'message',
        content: [{ type: 'output_text', text: 'hello' }],
      }],
      usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
    });
  });

  test('pipes streaming compatibility transforms and removes the original content length', async () => {
    const deps = createDependencies();
    const { handleUpstreamResponse } = createUpstreamResponseHandlers(deps);
    const proxyRes = new PassThrough();
    proxyRes.statusCode = 200;
    proxyRes.headers = { 'content-type': 'text/event-stream', 'content-length': '123' };
    const res = new PassThrough();
    res.writeHead = jest.fn();
    const chunks = [];
    res.on('data', chunk => chunks.push(chunk));
    const completed = new Promise((resolve, reject) => {
      res.on('end', resolve);
      res.on('error', reject);
    });

    handleUpstreamResponse(proxyRes, {}, {
      body: Buffer.from('{"model":"test","stream":true}'), res, provider: 'copilot',
      requestId: 'stream-compat', req: { method: 'POST', url: '/responses' },
      targetHost: 'api.githubcopilot.com', startTime: Date.now(), span: {}, requestBytes: 30,
      wireApiCompatibility: {
        requestedEndpoint: '/responses', upstreamEndpoint: '/chat/completions', direction: 'responses_to_chat',
      },
    });
    proxyRes.end('data: {"id":"chatcmpl_1","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}\n\n' +
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n');
    await completed;

    expect(res.writeHead).toHaveBeenCalledWith(200, {
      'content-type': 'text/event-stream', 'x-request-id': 'stream-compat',
    });
    expect(Buffer.concat(chunks).toString()).toContain('response.completed');
    expect(Buffer.concat(chunks).toString()).toContain('hello');
    expect(deps.trackTokenUsage).toHaveBeenCalledTimes(1);
  });

  test.each([
    [200, 'copilot', null, '{"unchanged":true}'],
    [200, 'copilot', 'gzip', 'encoded-body'],
    [200, 'openai', null, '{"unchanged":true}'],
    [429, 'copilot', null, '{"error":"rate limited"}'],
  ])('retains the body and content length for unchanged %i %s responses (encoding: %s)', (
    statusCode, provider, encoding, upstreamBody,
  ) => {
    const deps = createDependencies();
    const { handleUpstreamResponse } = createUpstreamResponseHandlers(deps);
    const responseBody = Buffer.from(upstreamBody);
    const headers = {
      'content-type': 'application/json', 'content-length': String(responseBody.length),
      ...(encoding ? { 'content-encoding': encoding } : {}),
    };
    const proxyRes = createProxyRes({ statusCode, headers });
    const res = { writeHead: jest.fn(), end: jest.fn() };
    handleUpstreamResponse(proxyRes, {}, {
      body: Buffer.from('{}'), res, provider, requestId: 'unchanged',
      req: { method: 'POST', url: '/responses' }, targetHost: 'unused',
      startTime: Date.now(), span: {}, requestBytes: 2,
      codexCompatibility: {},
    });
    proxyRes.emit('data', responseBody);
    proxyRes.emit('end');

    expect(res.writeHead).toHaveBeenCalledWith(statusCode, { ...headers, 'x-request-id': 'unchanged' });
    expect(res.end).toHaveBeenCalledWith(responseBody);
  });

  test.each([400, 404, 503])('forwards routing classifier %i errors without retries or body capture', statusCode => {
    const deps = createDependencies();
    const { handleUpstreamResponse } = createUpstreamResponseHandlers(deps);
    const proxyRes = createProxyRes({ statusCode, headers: { 'content-type': 'application/json' } });
    const res = { writeHead: jest.fn(), end: jest.fn() };
    const onModelFallback = jest.fn(() => true);
    const onRetry = jest.fn();
    const onModelNotSupportedRetry = jest.fn();
    handleUpstreamResponse(proxyRes, {}, {
      body: Buffer.from('{}'), res, provider: 'copilot', requestId: 'classifier',
      req: { method: 'POST', url: '/chat/completions', awfRequestContext: { purpose: 'routing_classification' } },
      targetHost: 'api.githubcopilot.com', startTime: Date.now(), span: {}, requestBytes: 2,
      onModelFallback, onRetry, onModelNotSupportedRetry,
    });
    expect(proxyRes.pipe).toHaveBeenCalledWith(res);
    const responseBody = Buffer.from('{"error":{"message":"model not supported"}}');
    proxyRes.emit('data', responseBody);
    proxyRes.emit('end');

    expect(res.end).toHaveBeenCalledWith(responseBody);
    expect(onModelFallback).not.toHaveBeenCalled();
    expect(onRetry).not.toHaveBeenCalled();
    expect(onModelNotSupportedRetry).not.toHaveBeenCalled();
    expect(deps.logRequest.mock.calls.some(([, event]) => event === 'upstream_error_response')).toBe(false);
  });

  test('captures non-2xx upstream body/headers without altering plain-text response', () => {
    const deps = createDependencies();
    const { handleUpstreamResponse } = createUpstreamResponseHandlers(deps);
    const proxyRes = createProxyRes({
      statusCode: 500,
      headers: {
        'content-type': 'text/plain',
        'x-request-id': 'upstream-req-1',
        'set-cookie': 'session=abc',
      },
    });
    const res = { writeHead: jest.fn(), end: jest.fn() };
    const body = Buffer.from('{"model":"gpt-5.4"}');
    const upstreamBody = Buffer.from('upstream failure token=abc123');

    handleUpstreamResponse(proxyRes, {}, {
      body,
      res,
      provider: 'openai',
      requestId: 'local-req-1',
      req: { method: 'POST', url: '/v1/responses' },
      targetHost: 'api.openai.com',
      startTime: Date.now() - 10,
      span: {},
      requestBytes: body.length,
      hasRetried: false,
      onRetry: jest.fn(),
    });

    proxyRes.emit('data', upstreamBody);
    proxyRes.emit('end');

    expect(res.writeHead).toHaveBeenCalledWith(500, expect.objectContaining({
      'x-request-id': 'local-req-1',
      'content-type': 'text/plain',
    }));
    expect(res.end).toHaveBeenCalledWith(upstreamBody);
    expect(deps.logRequest).toHaveBeenCalledWith('warn', 'upstream_error_response', expect.objectContaining({
      request_id: 'local-req-1',
      status: 500,
      upstream_request_ids: { 'x-request-id': 'upstream-req-1' },
      response_streaming: false,
      response_content_type: 'text/plain',
    }));
    const logFields = deps.logRequest.mock.calls.find(([, event]) => event === 'upstream_error_response')[2];
    expect(logFields.response_headers['set-cookie']).toBeUndefined();
    expect(logFields.response_body).toContain('[REDACTED]');
  });

  test('summarises the request tool surface on an error response', () => {
    const deps = createDependencies();
    const { handleUpstreamResponse } = createUpstreamResponseHandlers(deps);
    const proxyRes = createProxyRes({ statusCode: 400, headers: { 'content-type': 'application/json' } });
    const res = { writeHead: jest.fn(), end: jest.fn() };
    const body = Buffer.from(JSON.stringify({
      model: 'gpt-5.6-sol',
      tools: [
        { type: 'function', function: { name: 'github-list_issues' } },
        { type: 'function', name: 'safeoutputs-create_issue' },
        { type: 'function' },
        { type: 'function', function: { name: '   ' } },
        { type: 'function', name: '' },
      ],
    }));

    handleUpstreamResponse(proxyRes, {}, {
      body,
      res,
      provider: 'openai',
      requestId: 'local-req-3',
      req: { method: 'POST', url: '/v1/chat/completions' },
      targetHost: 'api.openai.com',
      startTime: Date.now() - 10,
      span: {},
      requestBytes: body.length,
      hasRetried: false,
      onRetry: jest.fn(),
    });

    proxyRes.emit('data', Buffer.from('{"error":"bad request"}'));
    proxyRes.emit('end');

    expect(deps.logRequest).toHaveBeenCalledWith('warn', 'upstream_error_response', expect.objectContaining({
      model: 'gpt-5.6-sol',
      request_tool_count: 5,
      request_tool_names: ['github-list_issues', 'safeoutputs-create_issue'],
      request_unnamed_tool_count: 3,
    }));
  });

  test('omits tool fields when the request carries no tool surface', () => {
    const { _testing } = require('./upstream-response');
    expect(_testing.summarizeRequestTools(Buffer.from('{"model":"gpt-5.6-sol"}'))).toBeNull();
    expect(_testing.summarizeRequestTools(Buffer.from('not json'))).toBeNull();
    expect(_testing.summarizeRequestTools(Buffer.alloc(0))).toBeNull();
  });

  test('captures streaming error payload diagnostics while forwarding payload unchanged', () => {
    const deps = createDependencies();
    const { handleUpstreamResponse } = createUpstreamResponseHandlers(deps);
    const proxyRes = createProxyRes({
      statusCode: 429,
      headers: {
        'content-type': 'text/event-stream',
        'x-correlation-id': 'corr-123',
      },
    });
    const res = { writeHead: jest.fn(), end: jest.fn() };
    const chunkA = Buffer.from('data: {"error":"rate');
    const chunkB = Buffer.from(' limited"}\n\n');

    handleUpstreamResponse(proxyRes, {}, {
      body: Buffer.from('{"model":"gpt-5.4"}'),
      res,
      provider: 'copilot',
      requestId: 'local-req-2',
      req: { method: 'POST', url: '/v1/responses' },
      targetHost: 'api.githubcopilot.com',
      startTime: Date.now() - 10,
      span: {},
      requestBytes: 20,
      hasRetried: false,
      onRetry: jest.fn(),
    });

    proxyRes.emit('data', chunkA);
    proxyRes.emit('data', chunkB);
    proxyRes.emit('end');

    expect(res.end).toHaveBeenCalledWith(Buffer.concat([chunkA, chunkB]));
    expect(deps.logRequest).toHaveBeenCalledWith('warn', 'upstream_error_response', expect.objectContaining({
      request_id: 'local-req-2',
      status: 429,
      response_streaming: true,
      upstream_request_ids: { 'x-correlation-id': 'corr-123' },
    }));
  });

  test.each([400, 503])('streams oversized %i fallback errors without inspecting the full response', (statusCode) => {
    const deps = createDependencies();
    const { handleUpstreamResponse } = createUpstreamResponseHandlers(deps);
    const proxyRes = createProxyRes({
      statusCode,
      headers: { 'content-type': 'application/json', 'content-length': '65547' },
    });
    const res = { writeHead: jest.fn(), write: jest.fn(() => true), end: jest.fn(), once: jest.fn() };
    const prefix = Buffer.alloc(64 * 1024, 'a');
    const overflow = Buffer.from('overflow');
    const tail = Buffer.from('tail');
    const onModelFallback = jest.fn(() => true);

    handleUpstreamResponse(proxyRes, {}, {
      body: Buffer.from('{"model":"gpt-5.4"}'),
      res,
      provider: 'openai',
      requestId: 'local-req-4',
      req: { method: 'POST', url: '/v1/chat/completions' },
      targetHost: 'api.openai.com',
      startTime: Date.now() - 10,
      span: {},
      requestBytes: 20,
      hasRetried: false,
      onRetry: jest.fn(),
      onModelFallback,
    });

    proxyRes.emit('data', prefix);
    proxyRes.emit('data', overflow);
    proxyRes.emit('data', tail);
    proxyRes.emit('end');

    expect(onModelFallback).not.toHaveBeenCalled();
    expect(res.writeHead).toHaveBeenCalledWith(statusCode, expect.objectContaining({
      'x-request-id': 'local-req-4',
      'content-length': '65547',
    }));
    expect(res.write).toHaveBeenNthCalledWith(1, prefix);
    expect(res.write).toHaveBeenNthCalledWith(2, overflow);
    expect(proxyRes.pipe).toHaveBeenCalledWith(res);
    expect(deps.logRequest).toHaveBeenCalledWith('warn', 'upstream_error_response', expect.objectContaining({
      response_body_bytes: prefix.length + overflow.length + tail.length,
      response_body_truncated: true,
    }));
  });

  // Recorded verbatim from github/gh-aw run 38327292581 (upstream-errors.jsonl).
  const INVALID_REASONING_EFFORT_BODY = '{"error":{"message":"output_config.effort \\"high\\" was provided, but model claude-haiku-4.5 does not support reasoning effort","code":"invalid_reasoning_effort"}}';

  test.each([
    ['gzip', zlib.gzipSync, 'copilot'],
    ['gzip', zlib.gzipSync, 'openai'],
    ['br', zlib.brotliCompressSync, 'copilot'],
    ['deflate', zlib.deflateSync, 'openai'],
  ])('records error fields from a %s-encoded 400 forwarded by %s unchanged', (encoding, compress, provider) => {
    const deps = createDependencies();
    const { handleUpstreamResponse } = createUpstreamResponseHandlers(deps);
    const records = [];
    const observation = createRoutingObservation({
      getSelection: () => ({
        provider,
        endpoint: '/v1/messages',
        choice: { effort: 'high' },
        wire_model: 'claude-haiku-4.5',
      }),
      recordFailure: jest.fn(),
      observer: { record: record => records.push(record) },
      generateRequestId: () => 'local-req-5',
    });
    const chunks = [];
    const res = new EventEmitter();
    res.statusCode = 200;
    res.writableFinished = false;
    res.writeHead = jest.fn(function(statusCode) { this.statusCode = statusCode; });
    res.write = jest.fn(chunk => { chunks.push(Buffer.from(chunk)); return true; });
    res.end = jest.fn(function(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk));
      this.writableFinished = true;
      this.emit('finish');
    });
    const req = { method: 'POST', url: '/v1/messages', headers: {} };
    observation.observeRequest(req, res, { name: provider });
    const upstreamBody = compress(Buffer.from(INVALID_REASONING_EFFORT_BODY));
    const proxyRes = createProxyRes({
      statusCode: 400,
      headers: { 'content-type': 'application/json', 'content-encoding': encoding },
    });
    const body = Buffer.from('{"model":"claude-haiku-4.5","output_config":{"effort":"high"}}');

    handleUpstreamResponse(proxyRes, {}, {
      body,
      res,
      provider,
      requestId: 'local-req-5',
      req,
      targetHost: 'api.example.com',
      startTime: Date.now() - 10,
      span: {},
      requestBytes: body.length,
      hasRetried: false,
      onRetry: jest.fn(),
    });
    proxyRes.emit('data', upstreamBody);
    proxyRes.emit('end');

    expect(res.writeHead).toHaveBeenCalledWith(400, expect.objectContaining({ 'content-encoding': encoding }));
    expect(Buffer.concat(chunks).equals(upstreamBody)).toBe(true);
    expect(records).toEqual([expect.objectContaining({
      request_id: 'local-req-5',
      outcome: 'failed',
      status: 400,
      error_code: 'invalid_reasoning_effort',
      error_source: 'upstream',
    })]);
    expect(records[0]).not.toHaveProperty('error_type');
    expect(JSON.stringify(records[0])).not.toContain('does not support');
  });
});
