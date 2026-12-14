'use strict';

const validation = require('./tier-selector-validation');
const ranking = require('./tier-selector-ranking');
const proxyAuto = require('./tier-selector-proxy-auto');
const { discoverSelectorCatalogue } = require('./tier-selector-discovery');
const { selectWithRouterFallback } = require('./tier-selector-router');
const { createRoutingError } = require('./routing-errors');
const { hasActiveAiCreditsBudget, hasVerifiedFallbackPricing } = require('./model-admission');

test('the selector facade preserves its public API and re-exports the extracted implementations', () => {
  expect(require('./tier-model-selector')).toEqual({
    MAX_CANDIDATE_MODEL_PATTERNS: validation.MAX_CANDIDATE_MODEL_PATTERNS,
    MAX_CANDIDATE_MODEL_PATTERN_LENGTH: validation.MAX_CANDIDATE_MODEL_PATTERN_LENGTH,
    MAX_SELECT_MODEL_BODY_BYTES: validation.MAX_SELECT_MODEL_BODY_BYTES,
    SELECTOR_OBJECTIVES: validation.SELECTOR_OBJECTIVES,
    SELECT_MODEL_BODY_READ_TIMEOUT_MS: validation.SELECT_MODEL_BODY_READ_TIMEOUT_MS,
    SELECT_MODEL_DISCOVERY_WAIT_MS: 5_000,
    SELECT_MODEL_ROUTER_MAX_CONCURRENCY: 4,
    SELECT_MODEL_ROUTER_TIMEOUT_MS: 1_500,
    SUPPORTED_SELECTOR_PROVIDERS: ['copilot', 'openai', 'anthropic', 'gemini'],
    SelectModelValidationError: validation.SelectModelValidationError,
    getSupportedSelectorProviders: expect.any(Function),
    hasActiveAiCreditsBudget,
    hasVerifiedFallbackPricing,
    isSupportedSelectorAdapter: expect.any(Function),
    passesStaticModelPreflight: ranking.passesStaticModelPreflight,
    rankTierFallbackPool: ranking.rankTierFallbackPool,
    resolveEffectiveFallbackObjective: ranking.resolveEffectiveFallbackObjective,
    rewriteProxyAutoBody: proxyAuto.rewriteProxyAutoBody,
    selectModelForManagement: expect.any(Function),
    selectProxyAutoCandidates: proxyAuto.selectProxyAutoCandidates,
    selectTierFallbackCandidates: ranking.selectTierFallbackCandidates,
    validateSelectModelRequest: validation.validateSelectModelRequest,
  });
});

test('discovery reuses the normalized snapshot until runtime metadata changes', async () => {
  const adapter = { getReflectionInfo: () => ({ models_cache_key: 'custom' }) };
  const cached = { custom: ['gpt-5'] };
  const metadata = { openai: [] };
  const discover = () => discoverSelectorCatalogue('openai', adapter, {
    getProviderDiscoveryState: () => 'ready',
    getCachedModels: () => cached,
    getRoutingModelMetadata: () => metadata,
  });
  const first = await discover();
  expect(first.status).toBe('ready');
  expect((await discover()).catalogue).toBe(first.catalogue);
  metadata.openai = [{ id: 'gpt-5' }];
  expect((await discover()).catalogue).not.toBe(first.catalogue);
});

test('cancellation during routing releases the slot without returning a fallback', async () => {
  const controller = new AbortController();
  const release = jest.fn();
  const choice = { id: 'one', model: 'openai/gpt-5', effort: 'medium' };
  const result = await selectWithRouterFallback({
    provider: 'openai',
    pool: {
      choices: [choice],
      byId: { one: { choice, provider: 'openai', wireModel: 'gpt-5', protocol: 'responses' } },
    },
    objective: 'balanced',
    signal: controller.signal,
    tryAcquireRouterSlot: () => release,
    routerClient: { route: async () => controller.abort() },
  });
  expect(result).toBeNull();
  expect(release).toHaveBeenCalledTimes(1);
});

test('standalone validation wraps routing errors but preserves unrelated errors', () => {
  const request = validation.validateSelectModelRequest({
    provider: 'openai',
    supported_efforts: ['medium'],
    candidate_models: [' gpt-* '],
  });
  expect(request).toMatchObject({ provider: 'openai', candidateModels: ['gpt-*'], objective: 'default', role: null });
  expect(Object.isFrozen(request)).toBe(true);
  expect(validation.validateSelectModelRequest({
    provider: 'openai',
    supported_efforts: ['medium'],
    role: 'failure-classifier',
  }).role).toBe('failure-classifier');
  expect(() => validation.validateSelectModelRequest({
    provider: 'openai', supported_efforts: ['medium'], role: 'main',
  })).toThrow(validation.SelectModelValidationError);
  expect(() => validation.validateSelectModelRequest({
    provider: 'openai', supported_efforts: ['invalid'],
  })).toThrow(validation.SelectModelValidationError);
  expect(() => validation.runRoutingValidator(() => {
    throw createRoutingError('no_route', 'No route');
  })).toThrow(validation.SelectModelValidationError);
  const error = new Error('unrelated');
  expect(() => validation.runRoutingValidator(() => { throw error; })).toThrow(error);
});

test.each([
  ['balanced', ['standard', 'premium', 'lightweight']],
  ['economy', ['lightweight', 'standard', 'premium']],
  ['robust', ['premium', 'standard', 'lightweight']],
])('standalone ranking resolves auto objectives to %s without HTTP fixtures', (mode, expected) => {
  const pool = {
    choices: ['premium', 'standard', 'lightweight'].map(model => ({ id: model, model, effort: 'medium' })),
    byId: Object.fromEntries(['premium', 'standard', 'lightweight'].map(model => [
      model, { provider: 'openai', wireModel: model, protocol: 'chat-completions' },
    ])),
  };
  for (const objective of [{ mode: 'auto' }, 'auto']) {
    const ranked = ranking.rankTierFallbackPool(pool, {
      codingTiers: {
        standard: { tier: 'standard' },
        premium: { tier: 'premium' },
        lightweight: { tier: 'lightweight' },
      },
      objective,
      classification: { mode },
      applyPreflight: false,
    });
    expect(ranked.map(entry => entry.wireModel)).toEqual(expected);
    expect(ranked.every(entry => entry.endpoint === '/chat/completions' && entry.effort === 'medium')).toBe(true);
    expect(Object.isFrozen(ranked)).toBe(true);
    expect(ranked.every(Object.isFrozen)).toBe(true);
  }
});

test('resolveEffectiveFallbackObjective keeps explicit string objectives and falls back on unknown/null auto classification', () => {
  expect(ranking.resolveEffectiveFallbackObjective('auto', null)).toBe('auto');
  expect(ranking.resolveEffectiveFallbackObjective('auto', { mode: 'unknown' })).toBe('auto');
  expect(ranking.resolveEffectiveFallbackObjective('economy', { mode: 'robust' })).toBe('economy');
  expect(ranking.resolveEffectiveFallbackObjective('default', { mode: 'economy' })).toBe('default');
});

test.each([
  [null, false],
  [{ tools: [], tool_choice: 'none' }, false],
  [{ tools: [{ type: 'function' }] }, true],
  [{ functions: [{ name: 'lookup' }] }, true],
  [{ messages: [{ role: 'tool' }] }, true],
  [{ input: [{ type: 'function_call_output' }] }, true],
])('standalone proxy-auto detects tool requirements in %j', (body, expected) => {
  expect(proxyAuto.requestRequiresTools(body)).toBe(expected);
});

test('proxy-auto and ranking share the frozen empty candidate result', () => {
  const ranked = ranking.selectTierFallbackCandidates({ catalogue: { discovery: 'complete', models: [] } });
  const automatic = proxyAuto.selectProxyAutoCandidates({ provider: 'openai', models: [] });
  expect(automatic).toBe(ranked);
  expect(automatic).toEqual([]);
  expect(Object.isFrozen(automatic)).toBe(true);
});
