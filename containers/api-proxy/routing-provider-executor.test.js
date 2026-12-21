'use strict';

const { buildRoutingCandidates } = require('./routing-candidates');
const { PURPOSE, runClassifierAttempts } = require('./routing-classifier-attempts');
const { VALID_CLASSIFICATION, classifierBody } = require('./routing-controller.helpers');
const { createSystemClock } = require('./routing-planner');
const { MAX_CLASSIFIER_RESPONSE_BYTES, createRoutingProviderExecutor } = require('./routing-provider-executor');

function createAdapter(overrides = {}) {
  return {
    name: 'copilot',
    isEnabled: () => true,
    getRoutingProviderIdentity: () => 'github-copilot',
    getTargetHost: () => 'api.githubcopilot.com',
    getAuthHeaders: () => ({ authorization: '******' }),
    getBasePath: () => '',
    getTargetScheme: () => 'https',
    ...overrides,
  };
}

function createExecutor({ proxyRequest, checkRateLimit = () => false, adapter = createAdapter(), getGuardChecks = () => [] } = {}) {
  return createRoutingProviderExecutor({
    getCopilotAdapter: () => adapter,
    proxyRequest,
    checkRateLimit,
    getGuardChecks,
  });
}

function respond(res, statusCode, body) {
  res.writeHead(statusCode, { 'content-type': 'application/json' });
  res.end(Buffer.from(body));
}

const request = { purpose: PURPOSE, classifierKind: 'generative', path: '/chat/completions', body: { model: 'gpt-5.4', messages: [] } };
const systemOneRequest = { ...request, classifierKind: 'decision', path: '/v1/systemone' };

describe('routing provider executor', () => {
  it('requires a complete dependency set', () => {
    expect(() => createRoutingProviderExecutor({ proxyRequest: () => {}, checkRateLimit: () => false }))
      .toThrow(/provider executor is incomplete/);
  });

  it('rejects requests which do not carry the trusted routing purpose', async () => {
    const proxyRequest = jest.fn();
    const executor = createExecutor({ proxyRequest });
    await expect(executor.execute({ ...request, purpose: 'agent' }))
      .rejects.toMatchObject({ code: 'routing_configuration_error' });
    expect(proxyRequest).not.toHaveBeenCalled();
  });

  it('rejects execution when the Copilot provider is unavailable', async () => {
    const proxyRequest = jest.fn();
    for (const adapter of [
      null,
      createAdapter({ name: 'openai' }),
      createAdapter({ isEnabled: () => false }),
      createAdapter({ getRoutingProviderIdentity: () => 'other' }),
    ]) {
      const executor = createExecutor({ proxyRequest, adapter });
      await expect(executor.execute(request)).rejects.toMatchObject({ code: 'provider_unavailable' });
    }
    expect(proxyRequest).not.toHaveBeenCalled();
  });

  it('executes through the shared proxy with a trusted in-process request context', async () => {
    const controller = new AbortController();
    let captured = null;
    const proxyRequest = jest.fn((req, res, targetHost, authHeaders, provider) => {
      captured = { req, targetHost, authHeaders, provider };
      respond(res, 200, '{"ok":true}');
    });

    const executor = createExecutor({ proxyRequest });

    const result = await executor.execute(request, { signal: controller.signal });

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body.toString('utf8'))).toEqual({ ok: true });
    expect(result.terminal).toBeUndefined();
    expect(result.availabilityFailure).toBeUndefined();
    expect(captured.provider).toBe('copilot');
    expect(captured.targetHost).toBe('api.githubcopilot.com');
    expect(captured.authHeaders).toEqual({ authorization: '******' });
    expect(captured.req.method).toBe('POST');
    expect(captured.req.url).toBe('/chat/completions');
    expect(captured.req.headers['content-type']).toBe('application/json');
    expect(captured.req.awfRequestContext).toEqual({ purpose: 'routing_classification', signal: controller.signal });
    expect(Object.isFrozen(captured.req.awfRequestContext)).toBe(true);
  });

  it('classifier requests carry no x-awf-caller and record caller_source awf', async () => {
    const { setupTokenTracking } = require('./upstream-token');
    const { buildTokenUsageRecord } = require('./token-persistence');
    let captured = null;
    const proxyRequest = jest.fn((req, res) => {
      captured = req;
      respond(res, 200, '{"ok":true}');
    });
    await createExecutor({ proxyRequest }).execute(request);

    expect(Object.keys(captured.headers).map(name => name.toLowerCase())).not.toContain('x-awf-caller');
    expect(captured.awfCaller).toBeUndefined();

    const trackTokenUsage = jest.fn();
    setupTokenTracking({}, Buffer.from('{}'), {
      requestId: 'classifier-1',
      provider: 'copilot',
      req: captured,
      startTime: Date.now(),
      span: {},
      isStreaming: false,
      trackTokenUsage,
      sanitizeForLog: value => value,
      metrics: {},
      otel: {},
      logRequest: jest.fn(),
    });
    const { purpose, caller } = trackTokenUsage.mock.calls[0][1];
    const record = buildTokenUsageRecord(
      { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 },
      { requestId: 'classifier-1', provider: 'copilot', model: 'gpt-5.4', reqPath: '/chat/completions', status: 200, streaming: false, duration: 1, responseBytes: 1, purpose, caller },
    );
    expect(record).toMatchObject({ purpose: 'routing_classification', caller_source: 'awf' });
    expect(record).not.toHaveProperty('agent_name');
  });

  it('executes classifier requests only through the explicitly selected native provider', async () => {
    let capturedProvider;
    const adapter = {
      name: 'anthropic',
      isEnabled: () => true,
      getTargetHost: () => 'api.anthropic.com',
      getAuthHeaders: () => ({ 'x-api-key': '******', 'anthropic-version': '2023-06-01' }),
      getBasePath: () => '/v1',
      getTargetScheme: () => 'https',
    };
    const executor = createRoutingProviderExecutor({
      getAdapter: provider => provider === 'anthropic' ? adapter : null,
      proxyRequest: (req, res, _host, _headers, provider) => {
        capturedProvider = provider;
        expect(req.url).toBe('/v1/messages');
        respond(res, 200, '{"content":[{"type":"text","text":"ok"}]}');
      },
      checkRateLimit: () => false,
    });

    const result = await executor.execute({
      ...request,
      provider: 'anthropic',
      path: '/v1/messages',
      body: { model: 'claude-opus-5-5', messages: [] },
    });
    expect(result.statusCode).toBe(200);
    expect(capturedProvider).toBe('anthropic');
  });

  it('settles when the rate limiter answers the request without reaching the provider', async () => {
    const proxyRequest = jest.fn();
    const checkRateLimit = jest.fn((req, res) => {
      respond(res, 429, '{"error":{"code":"rate_limit_exceeded"}}');
      return true;
    });
    const executor = createExecutor({ proxyRequest, checkRateLimit });

    const result = await executor.execute(request);

    expect(proxyRequest).not.toHaveBeenCalled();
    expect(result.statusCode).toBe(429);
    expect(result.terminal).toEqual({
      code: 'rate_limit_exceeded',
      detail: 'Classifier execution was rejected with rate_limit_exceeded',
    });
  });

  it('raises blocked guards before any provider spend', () => {
    const executor = createExecutor({
      proxyRequest: jest.fn(),
      getGuardChecks: () => [{
        isBlocked: () => true,
        block: {},
        eventName: 'ai_credits_limit',
        buildError: () => ({ error: { type: 'ai_credits_exceeded', message: 'AI credit limit reached' } }),
      }],
    });

    expect(() => executor.checkBeforePrimary({ selection: { wire_model: 'gpt-5.4' } }))
      .toThrow('AI credit limit reached');
  });

  it('does not raise when no guard is blocked', () => {
    const executor = createExecutor({
      proxyRequest: jest.fn(),
      getGuardChecks: () => [{ isBlocked: () => false, block: {}, eventName: 'ai_credits_limit', buildError: () => ({}) }],
    });
    expect(() => executor.checkBeforePrimary({ selection: { wire_model: 'gpt-5.4' } })).not.toThrow();
  });

  it('forwards a pinned pricing catalogue snapshot and pricing cache to guard checks when provided', () => {
    const getGuardChecks = jest.fn(() => []);
    const executor = createExecutor({ proxyRequest: jest.fn(), getGuardChecks });
    const awfCatalogue = Object.freeze({ revision: 'pinned-rev' });
    const awfPricingCache = new Map();

    executor.checkBeforePrimary({ selection: { wire_model: 'gpt-5.4' }, awfCatalogue });
    expect(getGuardChecks).toHaveBeenCalledWith('gpt-5.4', 'copilot', { catalogue: awfCatalogue });

    executor.checkBeforePrimary({ selection: { wire_model: 'gpt-5.4' }, awfCatalogue, awfPricingCache });
    expect(getGuardChecks).toHaveBeenLastCalledWith('gpt-5.4', 'copilot', {
      catalogue: awfCatalogue,
      pricingCache: awfPricingCache,
    });

    executor.checkBeforePrimary({ selection: { wire_model: 'gpt-5.4' } });
    expect(getGuardChecks).toHaveBeenLastCalledWith('gpt-5.4', 'copilot', undefined);
  });

  it('normalizes provider availability failures and terminal provider errors', async () => {
    const cases = [
      { status: 500, body: '{"error":{"code":"server_error"}}', expected: { availabilityFailure: true } },
      { status: 400, body: '{"error":{"message":"the requested model is not supported"}}', expected: { availabilityFailure: true } },
      { status: 400, body: '{"error":{"message":"This model is not accessible via the responses endpoint"}}', expected: { availabilityFailure: true } },
      { status: 400, body: '{"error":{"code":"invalid_request"}}', expected: { terminal: { code: 'invalid_request', detail: 'Classifier execution was rejected with invalid_request' } } },
      { status: 403, body: '{"error":{"type":"forbidden"}}', expected: { terminal: { code: 'forbidden', detail: 'Classifier execution was rejected with forbidden' } } },
      { status: 402, body: 'not json', expected: { terminal: { code: 'provider_unavailable', detail: 'Classifier execution was rejected with provider_unavailable' } } },
    ];

    for (const { status, body, expected } of cases) {
      const executor = createExecutor({ proxyRequest: (req, res) => respond(res, status, body) });
      const result = await executor.execute(request);
      expect(result.statusCode).toBe(status);
      expect(result).toMatchObject(expected);
    }
  });

  it.each(['/chat/completions', '/v1/systemone'])('rejects oversized generative responses on %s', async path => {
    const executor = createExecutor({
      proxyRequest: (req, res) => {
        res.writeHead(200, {});
        res.end(Buffer.alloc(MAX_CLASSIFIER_RESPONSE_BYTES + 1, 0x61));
      },
    });
    await expect(executor.execute({ ...request, path })).rejects.toMatchObject({ code: 'routing_contract_error' });
  });

  it('falls back after an oversized decision response on an unfamiliar path', async () => {
    const pool = buildRoutingCandidates({ catalogue: {
      provider: 'copilot', configured: true, discovery: 'complete',
      models: [{ id: 'a-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 }],
    } });
    const proxyRequest = jest.fn()
      .mockImplementationOnce((_req, res) => respond(res, 200, Buffer.alloc(MAX_CLASSIFIER_RESPONSE_BYTES + 1)))
      .mockImplementationOnce((_req, res) => respond(res, 200, classifierBody(JSON.stringify(VALID_CLASSIFICATION))));
    const result = await runClassifierAttempts({
      classifierPlan: { system_prompt: 'classify', prompt: 'task', ranked_choices: pool.choices },
      decisionCandidate: {
        mapping: { choice: { model: 'github-copilot/test-decision' }, provider: 'copilot' },
        protocol: 'test-decision', request: { path: '/test-decision', body: { model: 'test-decision' } },
      },
      pool, executor: createExecutor({ proxyRequest }), observer: { record: jest.fn() }, eligibilityRequest: {},
      clock: createSystemClock(), deadline: Date.now() + 90_000, attemptTimeoutMs: 30_000, maxAttempts: 2, purpose: PURPOSE,
    });
    expect(proxyRequest.mock.calls.map(([req]) => req.url)).toEqual(['/test-decision', '/responses']);
    expect(result).toMatchObject({ actualAttempts: 2, classification: VALID_CLASSIFICATION, degradedReason: null });
  });

  it.each([
    [400, { code: 'unsupported_api_for_model' }, true],
    [400, 'The requested model is not supported', true],
    [404, { message: 'Model is not accessible via the /v1/systemone endpoint' }, true],
    [404, { code: 'model_not_found' }, true],
    [404, { code: 'not_found' }, false],
    [400, { code: 'invalid_request' }, false],
    [400, 'The request could not be processed', false],
    [400, { code: 'insufficient_quota', message: 'The requested model is not supported' }, false],
    [401, { message: 'The requested model is not supported' }, false],
    [403, { type: 'model_policy_violation' }, false],
    [403, { type: 'ai_credits_limit_exceeded' }, false],
    [429, { type: 'rate_limit_exceeded' }, false],
    [503, { code: 'service_unavailable' }, false],
  ])('admits only a model or endpoint rejection to System One fallback (%s, %p)', async (status, error, mayFallback) => {
    const executor = createExecutor({ proxyRequest: (_req, res) => respond(res, status, JSON.stringify({ error })) });
    const result = await executor.execute(systemOneRequest);
    if (mayFallback) expect(result).toMatchObject({ availabilityFailure: true });
    else expect(result).toMatchObject({ terminal: { code: error.code || error.type || 'provider_unavailable' } });
  });

  it.each([0, 1])('buffers a successful System One response at 1 MiB + %d bytes', async extra => {
    const limit = 1_048_576;
    const remaining = limit - Buffer.byteLength('{"pad":""}');
    const padding = '\\"'.repeat(Math.floor(remaining / 4)) + 'x'.repeat(remaining % 4);
    const body = JSON.stringify({ pad: padding + 'x'.repeat(extra) });
    expect(Buffer.byteLength(body)).toBe(limit + extra);
    const executor = createExecutor({ proxyRequest: (_req, res) => respond(res, 200, body) });
    const result = await executor.execute(systemOneRequest);
    if (extra === 0) expect(result.body.toString()).toBe(body);
    else expect(result).toEqual({ statusCode: 200, responseTooLarge: true });
  });

  it.each([
    { 'content-type': 'text/event-stream' },
    { 'content-type': 'application/json; profile="text/event-stream"' },
    { 'content-type': 'application/json', 'content-encoding': 'gzip' },
  ])('stops reading oversized System One replies outside the plain JSON contract (%p)', async headers => {
    const written = jest.fn();
    const executor = createExecutor({
      proxyRequest: (_req, res) => {
        res.writeHead(200, headers);
        res.write(Buffer.alloc(MAX_CLASSIFIER_RESPONSE_BYTES + 1), written);
      },
    });
    await expect(executor.execute(systemOneRequest))
      .resolves.toEqual({ statusCode: 200, responseTooLarge: true });
    expect(written).toHaveBeenCalledWith(expect.objectContaining({ code: 'routing_contract_error' }));
  });

  it('cancels execution when the caller aborts before or during the call', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const neverCalled = jest.fn();
    await expect(createExecutor({ proxyRequest: neverCalled }).execute(request, { signal: preAborted.signal }))
      .rejects.toMatchObject({ code: 'routing_cancelled' });
    expect(neverCalled).not.toHaveBeenCalled();

    const controller = new AbortController();
    const executor = createExecutor({ proxyRequest: () => { controller.abort(); } });
    await expect(executor.execute(request, { signal: controller.signal }))
      .rejects.toMatchObject({ code: 'routing_cancelled' });
  });

  it('propagates a synchronous proxy failure', async () => {
    const executor = createExecutor({
      proxyRequest: () => { throw new Error('proxy exploded'); },
    });
    await expect(executor.execute(request)).rejects.toThrow('proxy exploded');
  });
});
