'use strict';

describe('model body transform composition', () => {
  const originalEnv = { ...process.env };
  const encode = value => Buffer.from(JSON.stringify(value));
  const request = () => ({ method: 'POST', url: '/responses' });

  function load(models = {}) {
    process.env.AWF_MODEL_ALIASES = JSON.stringify({ models });
    let makeModelBodyTransform;
    jest.isolateModules(() => {
      ({ makeModelBodyTransform } = require('./model-config'));
    });
    return makeModelBodyTransform;
  }

  beforeEach(() => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('AWF_')) delete process.env[key];
    }
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('keeps alias refresh cooldowns local to each transform and retries at the boundary', async () => {
    const makeTransform = load({ friendly: ['openai/missing', 'copilot/missing'] });
    const refresh = jest.fn();
    const cache = { openai: [], copilot: [] };
    const first = makeTransform('openai', cache, refresh);
    const second = makeTransform('openai', cache, refresh);
    const copilot = makeTransform('copilot', cache, refresh);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    const body = encode({ model: 'friendly' });

    const firstMiss = first(body, request());
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await firstMiss).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
    now.mockReturnValue(30_999);
    expect(await first(body, request())).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);

    expect(await second(body, request())).toBeNull();
    expect(await copilot(body, request())).toBeNull();
    expect(refresh.mock.calls).toEqual([['openai'], ['openai'], ['copilot']]);

    now.mockReturnValue(31_000);
    expect(await first(body, request())).toBeNull();
    expect(refresh.mock.calls).toEqual([['openai'], ['openai'], ['copilot'], ['openai']]);
  });

  it('re-reads configured providers and cached models after alias refresh', async () => {
    const makeTransform = load({ friendly: ['openai/custom-model'] });
    const cache = { openai: [] };
    let configured = new Set();
    const getConfigured = jest.fn(() => configured);
    const refresh = jest.fn(async () => {
      cache.openai = ['custom-model'];
      configured = new Set(['openai']);
    });
    const transform = makeTransform('openai', cache, refresh, getConfigured);
    const body = encode({ model: 'friendly', input: 'Hello' });
    const req = request();

    expect(JSON.parse(await transform(body, req))).toEqual({
      model: 'custom-model', input: 'Hello',
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(getConfigured.mock.results.map(result => [...result.value])).toEqual([
      [], [], ['openai'],
    ]);
    expect(req.awfModelCandidates).toEqual(['custom-model']);
    expect(req.awfSelectedModelEligibility).toMatchObject({
      provider: 'openai', model: 'custom-model',
    });
    expect(Object.isFrozen(req.awfSelectedModelEligibility)).toBe(true);
    expect(req.awfModelIdentity).toBeDefined();
  });

  it('resolves scoped auto before an explicit Copilot Responses auto override', async () => {
    const makeTransform = load({ auto: ['copilot/override-model'] });
    const refresh = jest.fn();
    const transform = makeTransform(
      'copilot',
      { copilot: ['gpt-5.3-codex', 'override-model'] },
      refresh,
      null,
      () => [{ id: 'gpt-5.3-codex', supportedEndpoints: ['/responses'] }],
      true,
    );
    const req = request();
    const result = await transform(encode({
      model: 'auto', model_provider: 'openai', input: 'Hello',
    }), req);

    expect(JSON.parse(result).model).toBe('gpt-5.3-codex');
    expect(JSON.parse(result)).not.toHaveProperty('model_provider');
    expect(req.awfScopedAuto).toBe(true);
    expect(req.awfModelCandidates).toEqual(['gpt-5.3-codex']);
    expect(req.awfModelCandidateEntries).toEqual([
      expect.objectContaining({ model: 'gpt-5.3-codex' }),
    ]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('applies the Copilot Responses override before a catalog auto selector', async () => {
    const makeTransform = load({ auto: ['copilot/override-model'] });
    const refresh = jest.fn();
    const transform = makeTransform(
      'copilot', { copilot: ['auto', 'override-model', 'gpt-5.3-codex'] },
      refresh, null,
      () => [{ id: 'gpt-5.3-codex', supportedEndpoints: ['/responses'] }], true,
    );

    const result = await transform(encode({ model: 'auto', input: 'Hello' }), request());

    expect(JSON.parse(result).model).toBe('override-model');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('resolves explicit catalog IDs before ordinary aliases', async () => {
    const makeTransform = load({ 'custom-model': ['openai/other-model'] });
    const refresh = jest.fn();
    const onModelSelectorResolution = jest.fn();
    const transform = makeTransform(
      'openai', { openai: ['custom-model', 'other-model'] }, refresh,
    );
    const req = { ...request(), awfRouting: { onModelSelectorResolution } };
    const result = await transform(encode({ model: 'custom-model' }), req);

    expect(JSON.parse(result).model).toBe('custom-model');
    expect(onModelSelectorResolution).toHaveBeenCalledWith(result);
    expect(req.awfModelCandidates).toEqual(['custom-model']);
    expect(refresh).not.toHaveBeenCalled();
  });
});
