'use strict';

const { PassThrough } = require('stream');
const { EventEmitter } = require('events');
const management = require('./management');
const { createHealthResponse } = require('./management/health');
const { buildRoutingModelMetadata, createReflectEndpoints } = require('./management/reflection');
const { createSelectModelHandler } = require('./management/select-model-handler');

function response() {
  const res = new EventEmitter();
  res.writeHead = jest.fn();
  res.end = jest.fn();
  return res;
}

describe('standalone management modules', () => {
  it('keeps the existing facade exports and returned handlers', () => {
    expect(Object.keys(management).sort()).toEqual(['buildRoutingModelMetadata', 'createManagementHandlers']);
    expect(management.buildRoutingModelMetadata).toBe(buildRoutingModelMetadata);
    expect(Object.keys(management.createManagementHandlers({})).sort()).toEqual([
      'captureBaseline', 'handleManagementEndpoint', 'healthResponse', 'reflectEndpoints',
    ]);
  });

  it('builds health with only health dependencies and reads current provider readiness', () => {
    let ready = false;
    const healthResponse = createHealthResponse({
      getAdapters: () => [
        { name: 'openai', renewableAuth: true, isReady: () => ready },
        { name: 'anthropic', isEnabled: () => false },
      ],
      getKeyValidationState: () => ({ complete: true, results: {} }),
      getLimiter: () => ({ getAllStatus: () => ({ openai: { limited: false } }) }),
      isModelFetchComplete: () => true,
    });

    expect(healthResponse()).toMatchObject({
      status: 'unavailable',
      providers: { openai: false, anthropic: false },
      squid_proxy: 'not configured',
      key_validation: { complete: true, results: {} },
      models_fetch_complete: true,
      rate_limits: { openai: { limited: false } },
    });
    expect(healthResponse()).not.toHaveProperty('model_budget_enforcement');
    ready = true;
    expect(healthResponse()).toMatchObject({
      status: 'healthy', providers: { openai: true, anthropic: false },
    });
  });

  it('filters reflection catalogues while keeping private routing records out of model_metadata', () => {
    const publicRecord = { id: 'gpt-5.4' };
    const privateRecord = {
      id: 'gpt-5.4', supportedReasoningEfforts: ['high'], supportedEndpoints: ['responses'],
    };
    const reflectEndpoints = createReflectEndpoints({
      getAdapters: () => [{
        name: 'openai',
        getTargetHost: () => 'router.example.com',
        getTargetScheme: () => 'https',
        getReflectionInfo: () => ({
          provider: 'openai', configured: true, port: 10000, models_cache_key: 'openai',
        }),
      }],
      getCachedModels: () => ({ openai: ['gpt-5.4', 'gpt-5.4-mini'] }),
      getRuntimeModelMetadata: () => ({ openai: [publicRecord, { id: 'gpt-5.4-mini' }] }),
      getRoutingModelMetadata: () => ({ openai: [privateRecord, { id: 'gpt-5.4-mini' }] }),
      modelPolicy: { allowedModels: ['openai/gpt-5.4'] },
      isModelFetchComplete: () => true,
      getModelAliases: () => null,
      getModelFallback: () => null,
      getEffectiveModelFallback: () => ({}),
      getAiCreditsUsage: () => ({}),
      getMaxRunsUsage: () => ({}),
      getMaxCacheMissesUsage: () => ({}),
      getPermissionDeniedUsage: () => ({}),
    });

    const reflection = reflectEndpoints();
    expect(reflection.endpoints[0]).toMatchObject({
      models: ['gpt-5.4'],
      model_metadata: [publicRecord],
      routing_models: [{
        model_id: 'gpt-5.4', source: 'provider',
        supported_reasoning_efforts: null, supported_endpoints: ['responses'],
      }],
    });
    expect(reflection).toMatchObject({ time_steering: null, routing: null, model_aliases: null, baseline_pricing: true });
  });

  it.each([
    ['copilot', 'gpt-6.2-sol', '/chat/completions'],
    ['openai', 'gpt-6.1-sol', '/v1/responses?stream=true'],
    ['anthropic', 'claude-sonnet-5-5', '/messages'],
  ])('registers one live %s baseline without changing the selected model', async (provider, model, url) => {
    const selection = Object.freeze({ provider, model: 'routed' });
    const handlers = management.createManagementHandlers({
      getRoutingState: () => ({ status: 'selected', selection }),
      getCachedModels: () => ({ [provider]: [model, 'routed', 'denied', 'auto'], other: [model] }),
      modelPolicy: { disallowedModels: ['denied'] },
    });
    async function post(body) {
      const req = Object.assign(new PassThrough(), { method: 'POST', url: '/baseline-pricing' });
      const res = response();
      const finished = new Promise(resolve => res.end.mockImplementation(resolve));
      expect(handlers.handleManagementEndpoint(req, res)).toBe(true);
      req.end(JSON.stringify(body));
      await finished;
      return res.writeHead.mock.calls[0][0];
    }

    handlers.captureBaseline({ method: 'GET', url: '/models' });
    handlers.captureBaseline({ method: 'POST', url, awfRequestContext: { purpose: 'routing_classification' } });
    for (const body of [{ provider, model, cost: 0 }, { provider, model, input_tokens: 1 },
      { provider: 'other', model }, { provider, model: 'absent' }, { provider, model: 'denied' },
      { provider, model: 'auto' }]) {
      expect(await post(body)).toBe(400);
    }
    expect(await post({ provider, model })).toBe(204);
    expect(await post({ provider, model: 'routed' })).toBe(409);
    const req = { method: 'POST', url };
    handlers.captureBaseline(req);
    expect(req.awfBaseline).toEqual({ provider, model });
    expect(await post({ provider, model })).toBe(409);
  });

  it.each([false, true])('closes registration before an in-flight request completes (upgrade=%s)', async upgrade => {
    const handlers = management.createManagementHandlers({
      getRoutingState: () => ({ selection: { provider: 'openai' } }),
      getCachedModels: () => ({ openai: ['gpt-6.1-sol'] }),
    });
    const req = Object.assign(new PassThrough(), { method: 'POST', url: '/baseline-pricing' });
    const res = response();
    const finished = new Promise(resolve => res.end.mockImplementation(resolve));
    handlers.handleManagementEndpoint(req, res);
    req.write('{"provider":"openai",');
    handlers.captureBaseline({ method: upgrade ? 'GET' : 'POST', url: '/responses' }, upgrade);
    req.end('"model":"gpt-6.1-sol"}');
    await finished;
    expect(res.writeHead).toHaveBeenCalledWith(409, expect.any(Object));
  });

  it('selects with only selection dependencies', async () => {
    const handleSelectModel = createSelectModelHandler({ getAdapters: () => [] });
    const req = new PassThrough();
    const res = response();
    const handled = handleSelectModel(req, res);
    req.end(JSON.stringify({ provider: 'openai', supported_efforts: ['high'] }));
    await handled;

    expect(res.writeHead).toHaveBeenCalledWith(200, { 'Content-Type': 'application/json' });
    expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({
      status: 'unsupported_provider', provider: 'openai',
    });
  });

  it.each([
    [Buffer.from('{invalid'), 'Request body must be valid JSON'],
    [Buffer.from([0xff]), 'Request body must be valid UTF-8'],
    [Buffer.from('{}'), 'provider is required'],
  ])('maps malformed selection bodies to validation errors (%s)', async (body, message) => {
    const handleSelectModel = createSelectModelHandler({});
    const req = new PassThrough();
    const res = response();
    const handled = handleSelectModel(req, res);
    req.end(body);
    await handled;

    expect(res.writeHead).toHaveBeenCalledWith(400, { 'Content-Type': 'application/json' });
    expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({
      error: { type: 'invalid_request_error', message },
    });
    expect(req.listenerCount('data')).toBe(0);
  });

  it('retains the selection byte limit and closes the socket only after finishing the response', async () => {
    const handleSelectModel = createSelectModelHandler({ selectModelMaxBodyBytes: 4 });
    const req = new PassThrough();
    req.headers = { 'content-length': '5' };
    req.socket = { destroy: jest.fn() };
    const res = response();
    await handleSelectModel(req, res);

    expect(res.writeHead).toHaveBeenCalledWith(413, {
      'Content-Type': 'application/json', Connection: 'close',
    });
    expect(JSON.parse(res.end.mock.calls[0][0]).error.type).toBe('payload_too_large');
    expect(req.socket.destroy).not.toHaveBeenCalled();
    res.emit('finish');
    expect(req.socket.destroy).toHaveBeenCalledTimes(1);
  });

  it('does not expose unexpected selection exception details', async () => {
    const handleSelectModel = createSelectModelHandler({
      getAdapters: () => { throw new Error('private selection details'); },
    });
    const req = new PassThrough();
    const res = response();
    const handled = handleSelectModel(req, res);
    req.end(JSON.stringify({ provider: 'openai', supported_efforts: ['high'] }));
    await handled;

    expect(res.writeHead).toHaveBeenCalledWith(500, { 'Content-Type': 'application/json' });
    expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({
      error: { type: 'model_selection_error', message: 'Model selection failed' },
    });
  });
});
