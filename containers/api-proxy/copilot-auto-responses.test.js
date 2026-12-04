'use strict';

const { createCopilotAdapter } = require('./providers/copilot');
const { buildNormalizedCatalogueSnapshot } = require('./routing-catalogue');
const { selectTierFallbackCandidates } = require('./tier-model-selector');
const {
  createTestServer,
  makeManagementHandlers,
  sendHttpRequest,
} = require('./tier-model-selector.test-helpers');

let makeModelBodyTransform;

describe('Copilot Responses auto routing', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.AWF_ALLOWED_MODELS;
    delete process.env.AWF_DISALLOWED_MODELS;
    delete process.env.AWF_MODEL_ALIASES;
    jest.isolateModules(() => {
      ({ makeModelBodyTransform } = require('./model-config'));
    });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  const models = {
    copilot: ['gpt-5.3-codex', 'gpt-5.4-codex', 'gpt-5.5-chat'],
  };
  const metadata = [
    { id: 'gpt-5.3-codex', supportedEndpoints: ['/responses'] },
    { id: 'gpt-5.4-codex', supportedEndpoints: ['/responses', '/chat/completions'] },
    { id: 'gpt-5.5-chat', supportedEndpoints: ['/chat/completions'] },
  ];

  function createTransform(overrides = {}) {
    return makeModelBodyTransform(
      'copilot',
      overrides.models || models,
      overrides.refresh || jest.fn(),
      () => new Set(['copilot']),
      overrides.getRuntimeModels || (() => metadata),
      overrides.isNativeCopilot ?? true,
    );
  }

  it('routes Responses auto in coding-tier order (standard before unclassified)', async () => {
    const transform = createTransform();
    const req = { method: 'POST', url: '/v1/responses?stream=true' };
    const body = Buffer.from(JSON.stringify({
      model: 'copilot/auto',
      input: 'Hello',
      tools: [{ type: 'custom' }],
    }));

    const result = await transform(body, req);

    expect(JSON.parse(result.toString('utf8'))).toEqual({
      model: 'gpt-5.3-codex',
      input: 'Hello',
      tools: [{ type: 'custom' }],
    });
    expect(req.awfModelCandidates).toEqual(['gpt-5.3-codex', 'gpt-5.4-codex']);
  });

  it('selects non-Codex-named Responses models such as gpt-6.2-sol and matches POST /select-model parity', async () => {
    const richRecords = [
      { id: 'gpt-6.2-sol', supportedEndpoints: ['/responses', '/chat/completions'], supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'gpt-5.3-codex', supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'gpt-5.5-chat', supportedEndpoints: ['/chat/completions'], supportedReasoningEfforts: ['medium'] },
    ];
    const richModels = { copilot: richRecords.map(r => r.id) };
    const transform = createTransform({ models: richModels, getRuntimeModels: () => richRecords });
    const req = { method: 'POST', url: '/responses' };

    const result = await transform(Buffer.from(JSON.stringify({ model: 'auto', input: 'Hello' })), req);
    expect(JSON.parse(result.toString('utf8'))).toEqual({
      model: 'gpt-6.2-sol',
      input: 'Hello',
      reasoning: { effort: 'medium' },
    });

    const catalogue = buildNormalizedCatalogueSnapshot({
      provider: 'copilot',
      discoveredModels: richModels.copilot,
      runtimeModels: richRecords,
    });
    const selectorRanked = selectTierFallbackCandidates({
      catalogue,
      endpoints: ['/responses'],
      allowNoEffort: true,
      objective: 'default',
    });
    expect(req.awfModelCandidates).toEqual(selectorRanked.map(entry => entry.wireModel));
    expect(req.awfModelCandidateEntries.map(entry => entry.effort)).toEqual(
      selectorRanked.map(entry => entry.effort),
    );
  });

  it('orders mixed-vendor Responses auto candidates by recorded vendor priority and matches POST /select-model', async () => {
    const efforts = ['low', 'medium', 'high'];
    const makeRecord = id => ({
      id,
      supportedEndpoints: ['/responses', '/chat/completions'],
      supportedReasoningEfforts: efforts,
    });
    const cases = [
      {
        ids: ['gemini-4-neon', 'mai-code-2', 'claude-sonnet-5.5', 'gpt-6.2-sol'],
        expectedOrder: ['gpt-6.2-sol', 'claude-sonnet-5.5', 'gemini-4-neon', 'mai-code-2'],
        expectedTier: 'standard',
      },
      {
        // Bundled gemini-4-hydrogen (2026-11-12) beats newer mai-code-2-flash (2026-11-17) via vendor bucket.
        ids: ['mai-code-2-flash', 'gemini-4-hydrogen'],
        expectedOrder: ['gemini-4-hydrogen', 'mai-code-2-flash'],
        expectedTier: 'lightweight',
      },
    ];

    const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
    for (const tc of cases) {
      const richRecords = tc.ids.map(makeRecord);
      const richModels = { copilot: tc.ids };
      const transform = createTransform({ models: richModels, getRuntimeModels: () => richRecords });
      const req = { method: 'POST', url: '/responses' };

      const result = await transform(Buffer.from(JSON.stringify({ model: 'auto', input: 'Hello' })), req);
      expect(JSON.parse(result.toString('utf8'))).toEqual({
        model: tc.expectedOrder[0],
        input: 'Hello',
        reasoning: { effort: 'medium' },
      });
      expect(req.awfModelCandidates).toEqual(tc.expectedOrder);

      const catalogue = buildNormalizedCatalogueSnapshot({
        provider: 'copilot',
        discoveredModels: richModels.copilot,
        runtimeModels: richRecords,
      });
      const selectorRanked = selectTierFallbackCandidates({
        catalogue,
        endpoints: ['/responses'],
        allowNoEffort: true,
        objective: 'default',
      });
      expect(req.awfModelCandidates).toEqual(selectorRanked.map(entry => entry.wireModel));
      expect(req.awfModelCandidateEntries.map(entry => entry.effort)).toEqual(
        selectorRanked.map(entry => entry.effort),
      );

      const handlers = makeManagementHandlers({
        adapters: [copilotAdapter],
        cachedModels: richModels,
        routingModelMetadata: { copilot: richRecords },
        discoveryStates: { copilot: 'ready' },
      });
      const srv = await createTestServer(handlers);
      try {
        const resp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            endpoints: ['/responses'],
            candidate_models: null,
            supported_efforts: efforts,
            allow_no_effort: true,
            effort_override: null,
            objective: 'default',
          },
        });
        expect(resp.statusCode).toBe(200);
        expect(resp.json).toEqual({
          status: 'selected',
          provider: 'copilot',
          wire_model: tc.expectedOrder[0],
          endpoint: '/responses',
          effort: 'medium',
          tier: tc.expectedTier,
          selection_source: 'tier_fallback',
        });
      } finally {
        await srv.close();
      }
    }
  });

  it.each(['auto?effort=high', 'copilot/auto?effort=high'])('supports parameterized %s on Responses and validates effort support', async model => {
    const richRecords = [
      { id: 'gpt-6.2-sol', supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['low', 'medium'] },
      { id: 'gpt-6.1-sol', supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
    ];
    const transform = createTransform({
      models: { copilot: richRecords.map(r => r.id) },
      getRuntimeModels: () => richRecords,
    });
    const req = { method: 'POST', url: '/v1/responses' };

    const result = await transform(Buffer.from(JSON.stringify({ model, input: 'Hello' })), req);
    expect(JSON.parse(result.toString('utf8'))).toEqual({
      model: 'gpt-6.1-sol?effort=high',
      input: 'Hello',
    });
    expect(req.awfModelCandidates).toEqual(['gpt-6.1-sol?effort=high']);
  });

  it.each([
    ['gpt-6-luna-decisions', ['/responses']],
    ['live-decision-model', ['/v1/systemone']],
  ])('skips decision-only %s in the Responses auto override without changing bare Chat Completions auto', async (decisionModel, supportedEndpoints) => {
    process.env.AWF_MODEL_ALIASES = JSON.stringify({
      models: { auto: [`copilot/${decisionModel}`, 'copilot/gpt-5.4-codex'] },
    });
    jest.isolateModules(() => {
      ({ makeModelBodyTransform } = require('./model-config'));
    });

    const transformWithAutoInInventory = createTransform({
      models: { copilot: ['auto', decisionModel, ...models.copilot] },
    });
    const responsesResult = await transformWithAutoInInventory(
      Buffer.from(JSON.stringify({ model: 'auto', input: 'Hello' })),
      {
        method: 'POST',
        url: '/responses',
        awfRuntimePricing: { copilot: [{ id: decisionModel, supportedEndpoints }] },
      },
    );
    expect(JSON.parse(responsesResult.toString('utf8')).model).toBe('gpt-5.4-codex');

    const chatWithAutoInInventory = await transformWithAutoInInventory(
      Buffer.from(JSON.stringify({ model: 'auto', messages: [] })),
      { method: 'POST', url: '/chat/completions' },
    );
    expect(JSON.parse(chatWithAutoInInventory.toString('utf8')).model).toBe('auto');

    const transform = createTransform();
    const chatResult = await transform(
      Buffer.from(JSON.stringify({ model: 'auto', messages: [] })),
      { method: 'POST', url: '/chat/completions' },
    );
    expect(chatResult).toBeNull();
  });

  it.each([
    ['unmatched Copilot override', { patterns: ['copilot/not-on-this-plan'], fallback: false }],
    ['provider-inapplicable override', { patterns: ['openai/gpt-5.4'], fallback: false }],
  ])('rejects locally when an explicit strict auto override (%s) has no match', async (_label, autoAlias) => {
    process.env.AWF_MODEL_ALIASES = JSON.stringify({
      models: { auto: autoAlias },
    });
    jest.isolateModules(() => {
      ({ makeModelBodyTransform } = require('./model-config'));
    });
    const transform = createTransform();

    await expect(transform(
      Buffer.from(JSON.stringify({ model: 'auto', input: 'Hello' })),
      { method: 'POST', url: '/responses' },
    )).rejects.toMatchObject({
      statusCode: 503,
      code: 'copilot_auto_responses_model_unavailable',
    });
  });

  it.each([
    ['conflicting query and body effort', { model: 'auto?effort=high', reasoning: { effort: 'low' }, input: 'Hello' }],
    ['unrecognized query effort', { model: 'auto?effort=turbo', input: 'Hello' }],
  ])('rejects %s with HTTP 400 without triggering inventory refresh', async (_label, payload) => {
    const refresh = jest.fn();
    const transform = createTransform({ refresh });

    await expect(transform(
      Buffer.from(JSON.stringify(payload)),
      { method: 'POST', url: '/responses' },
    )).rejects.toMatchObject({
      statusCode: 400,
      code: 'invalid_reasoning_effort',
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('reads refreshed runtime pricing snapshot on post-refresh Responses retry', async () => {
    process.env.AWF_MAX_AI_CREDITS = '10';
    let runtimeCatalog;
    let makeTransform;
    jest.isolateModules(() => {
      runtimeCatalog = require('./runtime-model-catalog');
      ({ makeModelBodyTransform: makeTransform } = require('./model-config'));
    });
    const unpriced = runtimeCatalog.parseProviderModelMetadata('copilot', {
      data: [{ id: 'custom-responses-model', supported_endpoints: ['/responses'] }],
    });
    const priced = runtimeCatalog.parseProviderModelMetadata('copilot', {
      data: [{
        id: 'custom-responses-model',
        supported_endpoints: ['/responses'],
        billing: {
          token_prices: {
            batch_size: 1_000_000,
            default: {
              input_price: 100,
              output_price: 600,
              cache_read_price: 10,
              cache_write_price: 20,
            },
          },
        },
      }],
    });
    runtimeCatalog.replaceRuntimeModels('copilot', unpriced);
    const cache = { copilot: ['custom-responses-model'] };
    const refresh = jest.fn(async () => {
      runtimeCatalog.replaceRuntimeModels('copilot', priced);
    });
    const transform = makeTransform(
      'copilot',
      cache,
      refresh,
      () => new Set(['copilot']),
      runtimeCatalog.getRuntimeModels,
      true,
    );
    const req = {
      method: 'POST',
      url: '/responses',
      awfRuntimePricing: runtimeCatalog.captureRuntimePricing(),
    };

    try {
      const result = await transform(Buffer.from(JSON.stringify({ model: 'auto', input: 'Hello' })), req);
      expect(JSON.parse(result.toString('utf8')).model).toBe('custom-responses-model');
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      runtimeCatalog.clearRuntimeModels();
      delete process.env.AWF_MAX_AI_CREDITS;
    }
  });

  it('still uses the shared Responses auto selector when apiProxy.models.auto delegates to copilot/auto', async () => {
    process.env.AWF_MODEL_ALIASES = JSON.stringify({
      models: {
        auto: ['copilot/auto', 'large'],
        large: ['copilot/gpt-5.5-chat'],
      },
    });
    jest.isolateModules(() => {
      ({ makeModelBodyTransform } = require('./model-config'));
    });
    const transform = createTransform();
    const req = { method: 'POST', url: '/responses' };

    const result = await transform(Buffer.from(JSON.stringify({ model: 'auto', input: 'Hello' })), req);
    expect(JSON.parse(result.toString('utf8')).model).toBe('gpt-5.3-codex');
  });

  it('skips a disabled higher-version Codex model', async () => {
    const transform = createTransform({
      getRuntimeModels: () => metadata.map(record => ({
        ...record,
        modelPickerEnabled: record.id !== 'gpt-5.4-codex',
      })),
    });
    const req = { method: 'POST', url: '/responses' };

    const result = await transform(Buffer.from('{"model":"auto"}'), req);

    expect(JSON.parse(result.toString('utf8')).model).toBe('gpt-5.3-codex');
    expect(req.awfModelCandidates).toEqual(['gpt-5.3-codex']);
  });

  it.each([
    ['AWF_ALLOWED_MODELS', ['copilot/gpt-5.3-codex']],
    ['AWF_DISALLOWED_MODELS', ['copilot/gpt-5.4-codex']],
  ])('routes auto using concrete-model policy from %s', async (key, patterns) => {
    process.env[key] = JSON.stringify(patterns);
    jest.isolateModules(() => {
      ({ makeModelBodyTransform } = require('./model-config'));
    });
    const refresh = jest.fn();
    const transform = createTransform({ refresh });
    const req = { method: 'POST', url: '/responses' };

    const result = await transform(Buffer.from('{"model":"copilot/auto"}'), req);

    expect(JSON.parse(result.toString('utf8')).model).toBe('gpt-5.3-codex');
    expect(req.awfModelCandidates).toEqual(['gpt-5.3-codex']);
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([
    ['AWF_ALLOWED_MODELS', ['gpt-5.5-chat']],
    ['AWF_DISALLOWED_MODELS', ['*codex*']],
  ])('fails closed after one refresh when %s excludes all compatible models', async (key, patterns) => {
    process.env[key] = JSON.stringify(patterns);
    jest.isolateModules(() => {
      ({ makeModelBodyTransform } = require('./model-config'));
    });
    const refresh = jest.fn();
    const transform = createTransform({ refresh });

    await expect(transform(
      Buffer.from('{"model":"auto"}'),
      { method: 'POST', url: '/responses' },
    )).rejects.toMatchObject({
      statusCode: 503,
      code: 'copilot_auto_responses_model_unavailable',
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith('copilot');
  });

  it('fails closed when all compatible models are disabled', async () => {
    const refresh = jest.fn();
    const transform = createTransform({
      getRuntimeModels: () => metadata.map(record => ({ ...record, modelPickerEnabled: false })),
      refresh,
    });

    await expect(transform(
      Buffer.from('{"model":"auto"}'),
      { method: 'POST', url: '/responses' },
    )).rejects.toMatchObject({
      statusCode: 503,
      code: 'copilot_auto_responses_model_unavailable',
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('leaves Chat Completions auto unchanged', async () => {
    const transform = createTransform();
    const body = Buffer.from(JSON.stringify({ model: 'auto', messages: [] }));

    await expect(transform(body, { method: 'POST', url: '/chat/completions' })).resolves.toBeNull();
  });

  it('refreshes the Copilot inventory before reporting no compatible model', async () => {
    const refreshedModels = { copilot: ['gpt-4o'] };
    const refresh = jest.fn(async () => {
      refreshedModels.copilot = ['gpt-5.3-codex'];
    });
    const transform = createTransform({
      models: refreshedModels,
      getRuntimeModels: () => metadata,
      refresh,
    });
    const req = { method: 'POST', url: '/responses' };
    const result = await transform(Buffer.from('{"model":"auto"}'), req);

    expect(refresh).toHaveBeenCalledWith('copilot');
    expect(JSON.parse(result.toString('utf8')).model).toBe('gpt-5.3-codex');
  });

  it('fails explicitly when the inventory has no Codex-compatible Responses model', async () => {
    const transform = createTransform({
      models: { copilot: ['gpt-5.5-chat'] },
      refresh: jest.fn(),
    });

    await expect(transform(
      Buffer.from('{"model":"auto"}'),
      { method: 'POST', url: '/responses' },
    )).rejects.toMatchObject({
      statusCode: 503,
      code: 'copilot_auto_responses_model_unavailable',
    });
  });

  it('does not route auto for custom Copilot targets', async () => {
    const transform = createTransform({ isNativeCopilot: false });

    const result = transform
      ? await transform(Buffer.from('{"model":"auto"}'), { method: 'POST', url: '/responses' })
      : null;
    expect(result).toBeNull();
  });
});
