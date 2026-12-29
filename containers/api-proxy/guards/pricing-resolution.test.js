'use strict';

jest.mock('../catalogue-contract/pricing-resolution', () => {
  const actual = jest.requireActual('../catalogue-contract/pricing-resolution');
  return { ...actual, resolvePricing: jest.fn(actual.resolvePricing) };
});
jest.mock('../catalogue-loader', () => ({
  getCatalogueLoader: jest.fn(() => ({ capture: mockCaptureLoader })),
}));
const mockCaptureLoader = jest.fn(() => null);
const { resolvePricing } = require('../catalogue-contract/pricing-resolution');
const actualResolver = jest.requireActual('../catalogue-contract/pricing-resolution').resolvePricing;
const { applyAiCreditsUsage, resetAiCreditsGuardForTests, getAiCreditsReflectState,
  getAiCreditsBlockState, isModelPriceable, checkModelPricing } = require('./ai-credits-guard');
const { buildCommonGuardChecks } = require('./common-guard-checks');
const { collectLogOutput } = require('../test-helpers/log-test-helpers');
const { clearRuntimeModels, replaceRuntimeModels, captureRuntimePricing,
  parseProviderModelMetadata } = require('../runtime-model-catalog');

const at = '2026-11-01T00:00:00Z';
const rates = { input: 2, cachedInput: 0, cacheWrite: null, output: 4 };
let logs;
let originalEnv;

function central({ model = 'fixture', price = '3', deployment, channel = 'copilot-api' } = {}) {
  const provenance = { at };
  return {
    time: Date.parse('2026-11-01T12:00:00Z'), maxAge: 86400000, source: 'fixture', revision: 'r1',
    snapshot: { models: [{
      identity: { provider: 'copilot', key: `copilot/${model}`, rawId: model, lookupId: model },
      provenance, tariffs: [{
        tier: 'default', unit: 'USD_PER_1M_TOKENS', provenance,
        scope: { provider: 'copilot', channel, deployment },
        components: Object.fromEntries(['input', 'cachedInput', 'cacheWrite', 'output']
          .map(field => [field, { price, provenance }])),
      }],
    }] },
  };
}

function runtime(pricing = rates, longContext, observedAt = at) {
  return { copilot: [{
    id: 'fixture', provider: 'copilot', source: 'provider', observedAt,
    pricing: { default: pricing, ...(longContext ? { longContext } : {}) },
  }] };
}

function charge(model = 'fixture', options = {}, provider = 'copilot', tokens = 1000000) {
  return applyAiCreditsUsage({ input_tokens: tokens }, model, provider, { catalogue: null, ...options });
}

beforeEach(() => {
  originalEnv = { ...process.env };
  for (const key of ['AWF_API_PROXY_PROVIDERS', 'AWF_MODEL_PRICING_CATALOG',
    'AWF_DEFAULT_AI_CREDITS_PRICING', 'AWF_MAX_AI_CREDITS', 'COPILOT_PROVIDER_API_KEY',
    'COPILOT_API_TARGET', 'GITHUB_SERVER_URL']) delete process.env[key];
  resetAiCreditsGuardForTests();
  clearRuntimeModels();
  mockCaptureLoader.mockClear();
  resolvePricing.mockReset().mockImplementation(actualResolver);
  logs = collectLogOutput();
});

afterEach(() => {
  if (!expect.getState().currentTestName.includes('injected')) {
    expect(logs.lines.filter(line => line.event === 'pricing_resolution_error')).toEqual([]);
    if (resolvePricing.mock.calls.length) {
      expect(resolvePricing.mock.results.every(result => result.type === 'return')).toBe(true);
    }
  }
  jest.restoreAllMocks();
  process.env = originalEnv;
  clearRuntimeModels();
});

test.each([199999, 200000, 200001])('operator tier %s short-circuits catalogue/provider initialization', tokens => {
  process.env.AWF_API_PROXY_PROVIDERS = JSON.stringify({ copilot: { models: {
    fixture: { cost: { input: 0.000002, output: 0.000004, cache_read: 0, long_context: {
      input: 0.000009, output: 0.00001, cache_read: 0, cache_write: 0, max_prompt_tokens: 200000,
    } } },
  } } });
  const options = {};
  Object.defineProperties(options, {
    runtimeCatalog: { enumerable: true, get: () => { throw new Error('eager runtime'); } },
  });
  const usage = applyAiCreditsUsage({ input_tokens: tokens }, 'fixture', 'copilot', options);
  expect(usage.pricingSource).toBe('operator');
  expect(usage.pricingTier).toBe(tokens > 200000 ? 'long_context' : 'default');
  expect(usage.aiCreditsThisResponse).toBeCloseTo(tokens * (tokens > 200000 ? 9 : 2) / 10000, 6);
  expect(mockCaptureLoader).not.toHaveBeenCalled();
  expect(resolvePricing).toHaveBeenCalledTimes(1);
  expect(resolvePricing.mock.results[0].value.result.source).toBe('operator');
});

test.each([199999, 200000, 200001])('configured catalogue tier %s outranks runtime and central', tokens => {
  process.env.AWF_MODEL_PRICING_CATALOG = JSON.stringify({
    schemaVersion: 1, catalogId: 'private-config', version: 'v1', unit: 'USD_PER_1M_TOKENS',
    providers: { github: { models: { 'FIXTURE.1': {
      ...rates, reasoning: 0, longContext: { ...rates, input: 7, reasoning: 0, threshold: 200000 },
    } } } },
  });
  const providerCatalog = runtime();
  providerCatalog.copilot[0].id = 'fixture_1';
  const usage = charge('fixture_1-20260101', {
    runtimeCatalog: providerCatalog, catalogue: central({ model: 'fixture_1-20260101' }),
  }, 'copilot', tokens);
  expect(usage.pricingSource).toBe('shared_catalog');
  expect(usage.pricingTier).toBe(tokens > 200000 ? 'long_context' : 'default');
  expect(usage.pricingCatalogVersion).toBe('v1');
  expect(resolvePricing.mock.results[0].value.result.source).toBe('shared_catalog');
});

test.each([199999, 200000, 200001])('provider whole/partial tiers %s retain component merge semantics', tokens => {
  const options = { runtimeCatalog: runtime(
    { input: 1, output: 3, threshold: 200000 },
    { input: 6, output: 8, cacheWrite: 0 },
  ) };
  const usage = charge('fixture', options, 'copilot', tokens);
  expect(usage).toMatchObject({ pricingSource: 'provider', fallbackPricingUsed: true,
    accountingPolicy: 'backend_median_estimate' });
  expect(resolvePricing.mock.results[0].value.componentSources.cachedInput.source).toBe('median_estimate');
  resetAiCreditsGuardForTests();
  resolvePricing.mockClear();
  process.env.AWF_DEFAULT_AI_CREDITS_PRICING = JSON.stringify(rates);
  const priced = charge('fixture', options, 'copilot', tokens);
  expect(priced.pricingSource).toBe('provider');
  expect(priced.pricingTier).toBe(tokens > 200000 ? 'long_context' : 'default');
  expect(priced.aiCreditsThisResponse).toBeCloseTo(tokens * (tokens > 200000 ? 6 : 1) / 10000, 6);
  const resolution = resolvePricing.mock.results[0].value;
  expect(resolution.missingModelPricing).toBe(false);
  expect(resolution.componentSources.cachedInput.source).toBe('configured_default');
  expect(resolution.result.pricing.cacheWrite).toBe(tokens > 200000 ? 0 : null);
});

test('complete fresh runtime beats central, partial runtime yields to central, stale-complete quirk stays', () => {
  expect(charge('fixture', { runtimeCatalog: runtime(), catalogue: central() }).pricingSource).toBe('provider');
  expect(charge('fixture', {
    runtimeCatalog: runtime({ input: 9, output: 9 }), catalogue: central(),
  }).pricingSource).toBe('central_feed');
  const stale = runtime(rates, null, '2026-10-01T00:00:00Z');
  expect(charge('fixture', { runtimeCatalog: stale, catalogue: central() }).pricingSource).toBe('central_feed');
  const expired = central();
  expired.time += 86400000;
  const legacy = charge('fixture', { runtimeCatalog: stale, catalogue: expired });
  expect(legacy.pricingSource).toBe('provider');
  expect(legacy.aiCreditsThisResponse).toBe(200);
});

test.each(['boundary', 'future', 'stale', 'freshUntil', 'deployment', 'channel', 'byok', 'custom-target'])(
  'central freshness/scope %s retains exact authority and exclusions', boundary => {
    const catalogue = central();
    const record = catalogue.snapshot.models[0];
    if (boundary === 'boundary') catalogue.time = Date.parse(at) + catalogue.maxAge;
    if (boundary === 'future') record.provenance = { at: '2026-11-02T00:00:00Z' };
    if (boundary === 'stale') catalogue.time = Date.parse(at) + catalogue.maxAge + 1;
    if (boundary === 'freshUntil') record.provenance = { at, freshUntil: new Date(catalogue.time).toISOString() };
    if (boundary === 'deployment') record.tariffs[0].scope.deployment = 'private';
    if (boundary === 'channel') record.tariffs[0].scope.channel = 'cli';
    if (boundary === 'byok') process.env.COPILOT_PROVIDER_API_KEY = 'test-secret';
    if (boundary === 'custom-target') process.env.COPILOT_API_TARGET = 'https://private.invalid';
    const usage = charge('fixture', { catalogue });
    expect(usage?.pricingSource || null).toBe(boundary === 'boundary' ? 'central_feed' : 'median_estimate');
    if (boundary !== 'boundary') expect(usage.pricingEstimate.sources).not.toContain('central_feed');
  },
);

test('partial provider merge uses its selected tier, preserves zero/null, and drops fallback reasoning', () => {
  const catalog = runtime({ input: 1, output: 3, threshold: 10 },
    { input: 6, output: 8, cacheWrite: 0 });
  catalog.copilot[0].id = 'gpt-6.1-sol';
  const usage = charge('gpt-6.1-sol', { runtimeCatalog: catalog }, 'copilot', 11);
  expect(usage.pricingTier).toBe('long_context');
  const resolution = resolvePricing.mock.results[0].value;
  expect(resolution.result.pricing).toEqual({ input: 6, output: 8, cacheWrite: 0, cachedInput: 0.2 });
  expect(resolution.componentSources.cachedInput).toEqual({
    source: 'curated', tier: 'long_context',
    pricingCatalogVersion: require('../model-information.fallback-pricing.generated.json').catalogRevision,
  });
});

test('complete provider discounts reduce exact AI-credit budget charges', () => {
  const catalog = runtime();
  catalog.copilot[0].promotion = { discountPercent: 100, endsAt: '2027-01-01T00:00:00Z' };
  process.env.AWF_MAX_AI_CREDITS = '1';
  const usage = charge('fixture', {
    runtimeCatalog: catalog, now: () => Date.parse('2026-12-01T00:00:00Z'),
  });
  expect(usage.aiCreditsThisResponse).toBe(0);
  expect(usage.pricingPromotion.applied).toBe(true);
  expect(getAiCreditsBlockState().maxExceeded).toBe(false);
});

test.each([199999, 200000, 200001])('central long-context strict boundary %s and expired-tier rejection', tokens => {
  const catalogue = central();
  const tariffs = catalogue.snapshot.models[0].tariffs;
  tariffs.push({ ...structuredClone(tariffs[0]), tier: 'long_context', promptTokensAbove: 200000,
    components: Object.fromEntries(Object.keys(rates).map(field => [field, { price: '8', provenance: { at } }])) });
  const usage = charge('fixture', { catalogue }, 'copilot', tokens);
  expect(usage.pricingTier).toBe(tokens > 200000 ? 'long_context' : 'default');
  expect(usage.aiCreditsThisResponse).toBeCloseTo(tokens * (tokens > 200000 ? 8 : 3) / 10000, 6);
  tariffs[1].effectiveUntil = new Date(catalogue.time).toISOString();
  const afterExpiry = charge('fixture', { catalogue }, 'copilot', tokens);
  expect(afterExpiry?.pricingSource || null).toBe(tokens > 200000 ? 'median_estimate' : 'central_feed');
});

test.each([271999, 272000, 272001])('curated long-context strict boundary %s is independently selected', tokens => {
  const usage = charge('gpt-6.1-sol', {}, 'copilot', tokens);
  const pricing = require('../model-information.pricing.generated.json')['gpt-6.1-sol'];
  expect(usage.pricingTier).toBe(tokens > pricing.longContext.threshold ? 'long_context' : 'default');
});

test('maintained/import matching preserves source normalization without cross-backend price borrowing', () => {
  expect(charge('claude_sonnet_4-20260101').pricingSource).toBe('curated');
  expect(charge('anthropic/claude_sonnet_4-20260101').pricingSource).toBe('median_estimate');
  expect(charge('ANTHROPIC/CLAUDE_SONNET_4-20260101').pricingSource).toBe('median_estimate');
  const model = 'perceptron/perceptron-mk1';
  expect(charge(model, {}, 'custom-provider')).toBeNull();
  expect(charge(model, {}, 'copilot').pricingSource).toBe('median_estimate');
  expect(charge(model, {}, 'openrouter')).toMatchObject({
    pricingSource: 'models.dev', aiCreditsThisResponse: 15,
    pricingCatalogVersion: require('../model-information.fallback-pricing.generated.json')
      .imported.openrouter[model].provenance.revision,
  });
  const last = resolvePricing.mock.calls.at(-1)[0];
  expect(last.identity.provider).toBe('openrouter');
  expect(resolvePricing.mock.results.at(-1).value.result.source).toBe('models.dev');
});

test.each(['gpt-6-luna', 'gpt-6-luna-decisions'])(
  'Copilot Decisions model %s stays unresolved despite ordinary runtime/central/default prices',
  model => {
    process.env.AWF_DEFAULT_AI_CREDITS_PRICING = JSON.stringify(rates);
    const catalog = runtime();
    catalog.copilot[0].id = model;
    const options = { endpoint: 'decisions', runtimeCatalog: catalog, catalogue: central({ model }) };
    expect(charge(model, options)).toBeNull();
    expect(charge(model, options)).toBeNull();
    expect(isModelPriceable(model, 'copilot', options)).toBe(false);
    expect(getAiCreditsReflectState().total).toBe(0);
    expect(logs.lines.filter(line => line.event === 'unsupported_endpoint_ai_credits_pricing'))
      .toEqual([expect.objectContaining({
        provider: 'copilot', endpoint: 'decisions', reason: 'no_supported_scoped_tariff',
      })]);
    expect(logs.lines.some(line => line.event === 'estimated_model_ai_credits_pricing')).toBe(false);
  },
);

test('custom Copilot backend retains operator prices for Decisions despite GitHub exclusion', () => {
  process.env.AWF_API_PROXY_PROVIDERS = JSON.stringify({ copilot: { models: {
    'gpt-6-luna': { cost: { input: 0.000002, output: 0.000004, cache_read: 0 } },
  } } });
  const options = { endpoint: 'decisions', githubCopilotBackend: false };
  expect(charge('gpt-6-luna', options)).toMatchObject({ pricingSource: 'operator' });
  expect(getAiCreditsReflectState().total).toBeGreaterThan(0);
  expect(logs.lines.filter(line => line.event === 'unsupported_endpoint_ai_credits_pricing')).toEqual([]);
  expect(charge('gpt-6-luna', { ...options, githubCopilotBackend: true })).toBeNull();
});

test('native Decisions bypasses generative pricing and warns once per guard state', () => {
  process.env.AWF_DEFAULT_AI_CREDITS_PRICING = JSON.stringify(rates);
  const model = 'gpt-6-luna';
  const options = { endpoint: 'decisions', purpose: 'routing_classification' };
  const warnings = () => logs.lines.filter(line => line.event === 'unsupported_endpoint_ai_credits_pricing');

  expect(isModelPriceable(model, 'openai', options)).toBe(false);
  expect(warnings()).toHaveLength(0);
  checkModelPricing(model, 'openai', options);
  expect(charge(model, options, 'openai')).toBeNull();
  expect(resolvePricing).not.toHaveBeenCalled();
  expect(warnings()).toHaveLength(1);

  resetAiCreditsGuardForTests();
  checkModelPricing(model, 'openai', options);
  expect(warnings()).toHaveLength(2);
});

test('only the exact dispatched Copilot System One classification has the no-charge tariff', () => {
  process.env.AWF_DEFAULT_AI_CREDITS_PRICING = JSON.stringify(rates);
  const model = 'microsoft-decision-1-1';
  const options = {
    endpoint: 'systemone', githubCopilotBackend: true,
    purpose: 'routing_classification', upstreamPath: '/v1/systemone',
  };
  expect(isModelPriceable(model, 'copilot', options)).toBe(true);
  expect(charge(model, options)).toMatchObject({
    pricingSource: 'endpoint_policy', fallbackPricingUsed: false,
    aiCreditsThisResponse: 0, totalAiCredits: 0,
  });
  expect(charge(model, { ...options, githubCopilotBackend: false })).toMatchObject({
    pricingSource: 'configured_default', aiCreditsThisResponse: rates.input * 100,
  });
  expect(charge(model, { ...options, githubCopilotBackend: undefined })).toBeNull();
  expect(charge(model, { ...options, purpose: undefined })).toBeNull();
  expect(charge(model, { ...options, upstreamPath: '/custom/v1/systemone' })).toBeNull();
  expect(charge(model, { ...options, upstreamPath: '/v1/systemone?api-version=preview' })).toBeNull();
  expect(charge('another-systemone', options)).toBeNull();
});

test.each(['gpt-6-luna-decisions', 'GPT-6-LUNA-DECISIONS', 'gpt-6-luna-decisions?effort=low'])(
  'canonical Decisions-only identity %s stays unpriced with an accurate preflight warning',
  model => {
    expect(checkModelPricing(model, 'copilot', { catalogue: null })).toBeNull();
    expect(charge(model)).toBeNull();
    expect(logs.lines.filter(line => line.event === 'unsupported_endpoint_ai_credits_pricing'))
      .toEqual([expect.objectContaining({ provider: 'copilot', endpoint: 'decisions' })]);
    expect(logs.lines.some(line => line.event === 'unknown_model_ai_credits_pricing')).toBe(false);
    expect(charge('gpt-6-luna').pricingSource).toBe('curated');
  },
);

test('configured defaults charge cached BYOK requests without missing-price or feed fallback logs', () => {
  process.env.AWF_DEFAULT_AI_CREDITS_PRICING = JSON.stringify({
    input: 0.15, output: 0.6, cachedInput: 0.003, cacheWrite: 0.15,
  });
  const options = { catalogue: central() };
  for (const [input_tokens, output_tokens, cache_read_tokens, credits] of [
    [2405878, 55952, 2028416, 9.6275748],
    [339789, 1417, 288256, 0.9444918],
  ]) {
    const usage = applyAiCreditsUsage({
      input_tokens, output_tokens, cache_read_tokens, input_tokens_include_cache: true,
    }, 'deepseek-v4.1-flash', 'byok', options);
    expect(usage.pricingSource).toBe('configured_default');
    expect(usage.aiCreditsThisResponse).toBeCloseTo(credits, 6);
  }
  expect(logs.lines.filter(line => line.event === 'unknown_model_ai_credits_pricing')).toHaveLength(0);
  expect(logs.lines.filter(line => line.event === 'central_feed_pricing_fallback')).toHaveLength(0);
});

test('feed fallback logs distinguish catalogue tariffs from estimates and policy rates', () => {
  const options = { catalogue: central() };
  expect(charge('gpt-6-luna', options).pricingSource).toBe('curated');
  expect(charge('concrete-unpriced', options).pricingSource).toBe('median_estimate');
  expect(charge('auto', options).pricingSource).toBe('dynamic_selector_fallback');
  expect(charge('unknown', options).pricingSource).toBe('builtin_fallback');
  expect(logs.lines.filter(line => line.event === 'central_feed_pricing_fallback')).toEqual([
    expect.objectContaining({ fallback_source: 'curated' }),
  ]);
});

test('selector/default/sentinel and concrete-unpriced accounting retain warnings and budget behavior', () => {
  const selector = charge('auto');
  expect(selector).toMatchObject({ pricingSource: 'dynamic_selector_fallback', fallbackPricingUsed: true });
  expect(charge('unknown').pricingSource).toBe('builtin_fallback');
  expect(charge('concrete-unpriced').pricingSource).toBe('median_estimate');
  expect(charge('concrete-unpriced').pricingSource).toBe('median_estimate');
  expect(logs.lines.filter(line => line.event === 'estimated_model_ai_credits_pricing')).toHaveLength(1);
  expect(logs.lines.filter(line => line.event === 'unknown_model_ai_credits_pricing')).toHaveLength(1);
  process.env.AWF_DEFAULT_AI_CREDITS_PRICING = JSON.stringify(rates);
  expect(charge('concrete-unpriced').pricingSource).toBe('configured_default');
  process.env.AWF_MAX_AI_CREDITS = '1';
  expect(getAiCreditsBlockState().maxExceeded).toBe(true);
  const before = structuredClone(getAiCreditsReflectState());
  expect(isModelPriceable('concrete-unpriced', 'copilot', { catalogue: null })).toBe(true);
  expect(getAiCreditsReflectState()).toEqual(before);
});

test.each(['gpt-4o', 'gpt-4o-mini', 'gpt-4.1'])(
  'zero-batch Copilot model %s uses fallback accounting without disabling budgets',
  model => {
    replaceRuntimeModels('copilot', parseProviderModelMetadata('copilot', { data: [{
      id: model, billing: { token_prices: { batch_size: 1, default: {
        input_price: 0, output_price: 0, cache_read_price: 0, cache_write_price: 0,
      } } },
    }] }));
    replaceRuntimeModels('copilot', parseProviderModelMetadata('copilot', { data: [{
      id: model, billing: { token_prices: { batch_size: 0, default: {
        input_price: 0, output_price: 0, cache_read_price: 0, cache_write_price: 0,
      } } },
    }] }));
    process.env.AWF_MAX_AI_CREDITS = '1';
    expect(checkModelPricing(model, 'copilot', { catalogue: null })).toBeNull();
    const estimated = charge(model);
    expect(estimated).toMatchObject({
      pricingSource: 'median_estimate', accountingPolicy: 'backend_median_estimate',
      fallbackPricingUsed: true,
    });
    expect(estimated.aiCreditsThisResponse).toBeGreaterThan(1);
    expect(getAiCreditsBlockState().maxExceeded).toBe(true);
    expect(logs.lines.filter(line => line.event === 'estimated_model_ai_credits_pricing')).toHaveLength(1);
    process.env.AWF_DEFAULT_AI_CREDITS_PRICING = JSON.stringify(rates);
    expect(charge(model)).toMatchObject({ pricingSource: 'configured_default', aiCreditsThisResponse: 200 });
  },
);

test('capture is reused once and immutable request runtime pricing survives replacement', () => {
  replaceRuntimeModels('copilot', runtime().copilot);
  const pinned = captureRuntimePricing();
  replaceRuntimeModels('copilot', runtime({ ...rates, input: 9 }).copilot);
  const before = structuredClone(pinned);
  const options = { runtimeCatalog: pinned };
  expect(applyAiCreditsUsage({ input_tokens: 1000000 }, 'fixture', 'copilot', options).aiCreditsThisResponse).toBe(200);
  expect(mockCaptureLoader).toHaveBeenCalledTimes(1);
  expect(resolvePricing).toHaveBeenCalledTimes(1);
  expect(pinned).toEqual(before);
});

test('injected shared resolver tariff is authoritative for real charges and budgets', () => {
  resolvePricing.mockImplementation(capture => {
    const resolution = actualResolver(capture);
    return { ...resolution, result: { ...resolution.result, pricing: { ...rates, input: 9 } } };
  });
  process.env.AWF_MAX_AI_CREDITS = '1000';
  expect(charge('gpt-5-mini').aiCreditsThisResponse).toBe(900);
  expect(getAiCreditsBlockState().maxExceeded).toBe(false);
  expect(charge('gpt-5-mini').aiCreditsThisResponse).toBe(900);
  expect(getAiCreditsReflectState().total).toBe(1800);
  expect(getAiCreditsBlockState().maxExceeded).toBe(true);
});

test('injected resolver failures log sanitized errors, never fall back, and block subsequent dispatch', () => {
  resolvePricing.mockImplementation(() => { throw new Error('https://credential.invalid/secret'); });
  expect(() => charge('gpt-5-mini')).toThrow(expect.objectContaining({
    code: 'pricing_resolution_error', statusCode: 500,
  }));
  expect(logs.lines.filter(line => line.event === 'pricing_resolution_error')).toHaveLength(1);
  expect(logs.lines.filter(line => line.event === 'unknown_model_ai_credits_pricing')).toHaveLength(0);
  expect(getAiCreditsReflectState().total).toBe(0);
  expect(getAiCreditsReflectState().pricing_error).toBe('pricing_resolution_error');
  expect(JSON.stringify(logs.lines)).not.toContain('credential');
  expect(mockCaptureLoader).not.toHaveBeenCalled();
  resolvePricing.mockImplementation(actualResolver);
  const deps = Object.fromEntries([
    'getMaxRunsBlockState', 'getMaxCacheMissesBlockState', 'getPermissionDeniedBlockState',
    'getAiCreditsBlockState', 'getModelMultiplierCapBlockState', 'getRetiredModelBlockState',
    'getModelPolicyBlockState',
  ].map(name => [name, () => null]));
  const guard = buildCommonGuardChecks({ ...deps, checkModelPricing }, 'gpt-5-mini', 'copilot')
    .find(check => check.eventName === 'pricing_resolution_error');
  expect(guard.isBlocked(guard.block)).toBe(true);
  expect(guard.statusCode).toBe(500);
  expect(guard.buildError(guard.block).error.type).toBe('pricing_resolution_error');
});

test('injected preflight failures return a structured error without consuming or inventing credits', () => {
  resolvePricing.mockImplementation(() => { throw new Error('private configuration'); });
  expect(checkModelPricing('gpt-5-mini', 'copilot', { catalogue: null })).toMatchObject({
    error: { type: 'pricing_resolution_error' },
  });
  expect(getAiCreditsReflectState().total).toBe(0);
  expect(JSON.stringify(logs.lines)).not.toContain('private configuration');
});
