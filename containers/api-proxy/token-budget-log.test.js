'use strict';

const { computeTokenBudgetUsage } = require('./token-budget-log');
const { resetAiCreditsGuardForTests, getAiCreditsReflectState, getAiCreditsBlockState } = require('./guards/ai-credits-guard');
const { resetModelPricingCatalogForTests } = require('./model-pricing-catalog');
const { resetProviderPricingOverlaysForTests } = require('./provider-pricing-overlays');
const { mergeBudgetFields } = require('./token-tracker-shared');

describe('promotion metadata propagation', () => {
  const baseUsage = {
    aiCreditsThisResponse: 2,
    totalAiCredits: 3,
    pricingSource: 'runtime_catalog',
    pricingTier: 'default',
    accountingPolicy: 'exact',
    fallbackPricingUsed: false,
    dynamicSelector: null,
  };
  const promotion = {
    discountPercent: 50,
    id: 'launch-offer',
    startsAt: '2026-11-01T00:00:00Z',
    endsAt: '2026-12-01T00:00:00Z',
    active: true,
    applied: true,
    discountedComponents: ['input', 'cachedInput', 'cacheWrite', 'output', 'reasoning'],
    listPriceSource: 'runtime_catalog',
    listPriceTier: 'default',
    effectivePriceSource: 'runtime_catalog',
    effectivePriceTier: 'default',
  };

  function computeWithGuardResult(guardResult, logRequest, baseline) {
    let result;
    jest.isolateModules(() => {
      const guard = require('./guards/ai-credits-guard');
      const spy = jest.spyOn(guard, 'applyAiCreditsUsage').mockReturnValue(guardResult);
      try {
        const { computeTokenBudgetUsage: compute } = require('./token-budget-log');
        result = compute(
          { logRequest, requestId: 'req-promotion', provider: 'openai', baseline },
          { input_tokens: 1000, output_tokens: 500 },
          'promotional-model',
        );
      } finally {
        spy.mockRestore();
      }
    });
    return result;
  }

  it('reports a verified baseline even when the actual request is unpriced', () => {
    const logRequest = jest.fn();
    const baseline = { provider: 'openai', model: 'gpt-6.1-sol' };
    expect(computeWithGuardResult(null, logRequest, baseline)).toEqual({
      baseline_model: baseline.model, baseline_ai_credits: 0.7,
    });
    expect(logRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['active', promotion, 1],
    ['expired', {
      ...promotion,
      active: false,
      applied: false,
      discountedComponents: [],
      effectivePriceSource: 'curated',
      effectivePriceTier: 'long_context',
    }, 2],
    ['100% discount', { ...promotion, discountPercent: 100 }, 0],
  ])('logs and persists %s promotion metadata without changing advertised discounts', (_name, pricingPromotion, credits) => {
    const logRequest = jest.fn();
    const fields = computeWithGuardResult({
      ...baseUsage,
      aiCreditsThisResponse: credits,
      totalAiCredits: credits,
      pricingDiscountPercent: pricingPromotion.discountPercent,
      pricingPromotion,
    }, logRequest);

    expect(logRequest).toHaveBeenCalledTimes(1);
    expect(logRequest).toHaveBeenCalledWith('info', 'token_budget_usage', expect.objectContaining({
      ai_credits_this_response: credits,
      ai_credits_total: credits,
      pricing_discount_percent: pricingPromotion.discountPercent,
      pricing_promotion: pricingPromotion,
    }));
    expect(fields).toMatchObject({
      ai_credits_this_response: credits,
      ai_credits_total: credits,
      ai_credits_pricing_discount_percent: pricingPromotion.discountPercent,
      ai_credits_pricing_promotion: pricingPromotion,
    });

    const record = { model: 'promotional-model' };
    mergeBudgetFields(record, { ...fields, unrelated: 'not persisted' });
    const persistedFields = { ...fields };
    delete persistedFields.ai_credits_dynamic_selector;
    expect(JSON.parse(JSON.stringify(record))).toEqual({ model: 'promotional-model', ...persistedFields });
    expect(record.ai_credits_pricing_promotion).toEqual(pricingPromotion);
  });

  it('preserves the existing record and structured-log shapes without a promotion', () => {
    const logRequest = jest.fn();
    const fields = computeWithGuardResult(baseUsage, logRequest);
    expect(fields).toEqual({
      ai_credits_this_response: 2,
      ai_credits_total: 3,
      ai_credits_pricing_source: 'runtime_catalog',
      ai_credits_pricing_tier: 'default',
      ai_credits_accounting_policy: 'exact',
      ai_credits_fallback_pricing_used: false,
      ai_credits_dynamic_selector: null,
    });
    expect(logRequest).toHaveBeenCalledWith('info', 'token_budget_usage', {
      request_id: 'req-promotion',
      provider: 'openai',
      model: 'promotional-model',
      ai_credits_this_response: 2,
      ai_credits_total: 3,
      pricing_source: 'runtime_catalog',
      pricing_tier: 'default',
      accounting_policy: 'exact',
      fallback_pricing_used: false,
      dynamic_selector: null,
    });
  });

  it('logs an advertised zero discount without adding absent promotion metadata', () => {
    const logRequest = jest.fn();
    const fields = computeWithGuardResult({ ...baseUsage, pricingDiscountPercent: 0 }, logRequest);

    expect(fields.ai_credits_pricing_discount_percent).toBe(0);
    expect(fields).not.toHaveProperty('ai_credits_pricing_promotion');
    expect(logRequest.mock.calls[0][2].pricing_discount_percent).toBe(0);
    expect(logRequest.mock.calls[0][2]).not.toHaveProperty('pricing_promotion');
  });
});

describe('computeTokenBudgetUsage', () => {
  let logRequest;

  beforeEach(() => {
    logRequest = jest.fn();
  });

  afterEach(() => {
    delete process.env.AWF_MAX_AI_CREDITS;
    delete process.env.AWF_MODEL_PRICING_CATALOG;
    resetAiCreditsGuardForTests();
    resetModelPricingCatalogForTests();
  });

  it('returns undefined when the backend has no donors or configured default', () => {
    const result = computeTokenBudgetUsage(
      { logRequest, requestId: 'req-1', provider: 'no-priced-backend' },
      { input_tokens: 10, output_tokens: 5 },
      'brand-new-model-xyz',
    );
    expect(result).toBeUndefined();
    expect(logRequest).not.toHaveBeenCalled();
  });

  it('returns AI credits fields and emits token_budget_usage log when AI credits guard is active', () => {
    process.env.AWF_MAX_AI_CREDITS = '100';
    const result = computeTokenBudgetUsage(
      { logRequest, requestId: 'req-2', provider: 'anthropic' },
      { input_tokens: 1000, output_tokens: 500 },
      'claude-sonnet-4-6',
    );
    expect(result).toMatchObject({
      ai_credits_this_response: expect.any(Number),
      ai_credits_total: expect.any(Number),
      ai_credits_pricing_source: 'curated',
      ai_credits_pricing_tier: 'default',
    });
    expect(logRequest).toHaveBeenCalledWith('info', 'token_budget_usage', expect.objectContaining({
      request_id: 'req-2',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      ai_credits_this_response: expect.any(Number),
      ai_credits_total: expect.any(Number),
    }));
  });

  it('persists shared catalog provenance with AI-credit usage', () => {
    process.env.AWF_MAX_AI_CREDITS = '100';
    process.env.AWF_MODEL_PRICING_CATALOG = JSON.stringify({
      schemaVersion: 1,
      unit: 'USD_PER_1M_TOKENS',
      catalogId: 'shared-catalog',
      version: 'v1',
      providers: {
        openai: {
          models: {
            'catalog-only-model': {
              input: 1,
              output: 2,
              cachedInput: 0.1,
              cacheWrite: null,
              reasoning: 2,
            },
          },
        },
      },
    });
    resetModelPricingCatalogForTests();

    const result = computeTokenBudgetUsage(
      { logRequest, requestId: 'req-catalog', provider: 'openai' },
      { input_tokens: 1000, output_tokens: 500 },
      'catalog-only-model',
    );

    expect(result).toMatchObject({
      ai_credits_pricing_source: 'shared_catalog',
      ai_credits_pricing_catalog_id: 'shared-catalog',
      ai_credits_pricing_catalog_version: 'v1',
    });
    expect(logRequest).toHaveBeenCalledWith('info', 'token_budget_usage', expect.objectContaining({
      pricing_catalog_id: 'shared-catalog',
      pricing_catalog_version: 'v1',
    }));
  });

  it('uses "unknown" as model name when model is falsy', () => {
    // ai-credits-guard may emit unknown-model warnings to stdout; silence for this test.
    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);

    process.env.AWF_MAX_AI_CREDITS = '100';
    process.env.AWF_DEFAULT_AI_CREDITS_PRICING = JSON.stringify({ input: 2.0, output: 10.0 });

    try {
      const result = computeTokenBudgetUsage(
        { logRequest, requestId: 'req-4', provider: 'openai' },
        { input_tokens: 1000, output_tokens: 500 },
        undefined,
      );
      expect(result).toMatchObject({
        ai_credits_this_response: expect.any(Number),
        ai_credits_total: expect.any(Number),
      });
      expect(logRequest).toHaveBeenCalledWith('info', 'token_budget_usage', expect.objectContaining({
        request_id: 'req-4',
        provider: 'openai',
        model: 'unknown',
      }));
    } finally {
      delete process.env.AWF_DEFAULT_AI_CREDITS_PRICING;
      stdoutSpy.mockRestore();
    }
  });

  it('returns AI credits fields when the AI credits guard is active', () => {
    process.env.AWF_MAX_AI_CREDITS = '100';
    const result = computeTokenBudgetUsage(
      { logRequest, requestId: 'req-5', provider: 'openai' },
      { input_tokens: 1000, output_tokens: 500 },
      'gpt-5-mini',
    );
    expect(result).toMatchObject({
      ai_credits_this_response: expect.any(Number),
      ai_credits_total: expect.any(Number),
    });
    expect(logRequest).toHaveBeenCalledTimes(1);
  });

  it('reports dynamic selector accounting policy in token diagnostics', () => {
    process.env.AWF_MAX_AI_CREDITS = '100';
    const result = computeTokenBudgetUsage(
      { logRequest, requestId: 'req-dynamic', provider: 'copilot' },
      { input_tokens: 1000, output_tokens: 500 },
      'auto',
    );

    expect(result).toMatchObject({
      ai_credits_pricing_source: 'dynamic_selector_fallback',
      ai_credits_pricing_tier: 'conservative',
      ai_credits_accounting_policy: 'dynamic_selector_fallback',
      ai_credits_fallback_pricing_used: true,
      ai_credits_dynamic_selector: 'copilot:auto',
    });
    expect(logRequest).toHaveBeenCalledWith('info', 'token_budget_usage', expect.objectContaining({
      request_id: 'req-dynamic',
      provider: 'copilot',
      model: 'auto',
      pricing_source: 'dynamic_selector_fallback',
      accounting_policy: 'dynamic_selector_fallback',
      fallback_pricing_used: true,
      dynamic_selector: 'copilot:auto',
    }));
  });
});

describe('curated prices for default-model traffic', () => {
  const originalEnvironment = {};
  let logRequest;

  beforeEach(() => {
    for (const name of [
      'AWF_MAX_AI_CREDITS',
      'AWF_DEFAULT_AI_CREDITS_PRICING',
      'AWF_API_PROXY_PROVIDERS',
      'AWF_MODEL_PRICING_CATALOG',
    ]) {
      originalEnvironment[name] = process.env[name];
    }
    process.env.AWF_MAX_AI_CREDITS = '1000';
    delete process.env.AWF_API_PROXY_PROVIDERS;
    delete process.env.AWF_MODEL_PRICING_CATALOG;
    resetAiCreditsGuardForTests();
    resetModelPricingCatalogForTests();
    resetProviderPricingOverlaysForTests();
    logRequest = jest.fn();
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetAiCreditsGuardForTests();
    resetModelPricingCatalogForTests();
    resetProviderPricingOverlaysForTests();
  });

  const recordA = {
    provider: 'anthropic',
    path: '/v1/messages?beta=true',
    model: 'claude-sonnet-5',
    input_tokens: 2,
    output_tokens: 1307,
    cache_read_tokens: 189407,
    cache_write_tokens: 59949,
  };
  const recordB = {
    provider: 'openai',
    path: '/responses',
    model: 'gpt-6-luna',
    input_tokens: 57001,
    output_tokens: 2857,
    cache_read_tokens: 56398,
    cache_write_tokens: 0,
  };
  const haikuBaseUsage = {
    provider: 'anthropic',
    path: '/v1/messages',
    model: 'claude-haiku-5-5',
    input_tokens: 10000,
    output_tokens: 2000,
    cache_read_tokens: 30000,
    cache_write_tokens: 10000,
  };
  const haikuLongUsage = {
    ...haikuBaseUsage,
    input_tokens: 30000,
    cache_read_tokens: 100000,
    cache_write_tokens: 20000,
  };
  const haikuThresholdUsage = {
    ...haikuBaseUsage,
    input_tokens: 20000,
    cache_read_tokens: 70000,
  };

  function computeForRecord(record) {
    return computeTokenBudgetUsage({
      logRequest,
      requestId: 'request-1',
      provider: record.provider,
    }, record, record.model);
  }

  it.each([
    [{ ...recordB, provider: 'copilot', model: 'gpt-5.6-luna', input_tokens_include_cache: true }, 'gpt-6.2-sol'],
    [recordB, 'gpt-6.1-sol'],
    [recordA, 'claude-sonnet-5-5'],
  ])('quotes $provider usage on the baseline without changing real accounting', (record, model) => {
    process.env.AWF_MAX_AI_CREDITS = '1';
    const reference = computeForRecord({ ...record, model });
    expect(reference.ai_credits_fallback_pricing_used).toBe(false);
    resetAiCreditsGuardForTests();
    const actual = computeForRecord(record);
    const state = getAiCreditsReflectState();
    const block = getAiCreditsBlockState();
    const used = process.env.AWF_AI_CREDITS_USED;
    resetAiCreditsGuardForTests();

    const { provider } = record;
    const result = computeTokenBudgetUsage({
      logRequest, provider, requestId: 'request-1', baseline: { provider, model },
    }, record, record.model);
    expect(result).toEqual({ ...actual, baseline_model: model, baseline_ai_credits: reference.ai_credits_this_response });
    expect(getAiCreditsReflectState()).toEqual(state);
    expect(getAiCreditsBlockState()).toEqual(block);
    expect(process.env.AWF_AI_CREDITS_USED).toBe(used);
  });

  it('quotes each response at its own tier, not the cumulative spend', () => {
    const baseline = { provider: 'openai', model: 'gpt-6.1-sol' };
    const context = { logRequest, provider: 'openai', baseline };
    const quote = input => computeTokenBudgetUsage(context,
      { input_tokens: input, output_tokens: 10_000 }, recordB.model).baseline_ai_credits;
    expect(quote(272_000)).toBe(64.4);
    expect(quote(300_000)).toBe(135);
  });

  it('keeps inferred cache reads in actual charges but requires an explicit rate to quote them', () => {
    const baseline = { provider: 'openai', model: recordB.model };
    const context = { logRequest, provider: 'openai', baseline };
    const cost = { input: '0.000001', output: '0.000002' };
    process.env.AWF_API_PROXY_PROVIDERS = JSON.stringify({ openai: { models: { [baseline.model]: { cost } } } });
    const usage = { input_tokens: 1000, cache_read_tokens: 1000, output_tokens: 0 };
    const result = computeTokenBudgetUsage(context, usage, baseline.model);
    expect(result.ai_credits_this_response).toBe(0.01);
    expect(result).not.toHaveProperty('baseline_model');
    expect(result).not.toHaveProperty('baseline_ai_credits');
    expect(computeTokenBudgetUsage(context, { ...usage, cache_read_tokens: 0 }, baseline.model))
      .toMatchObject({ ai_credits_this_response: 0.1, baseline_ai_credits: 0.1 });
  });

  it('honors explicit cache and reasoning prices, not unavailable write rates', () => {
    const baseline = { provider: 'openai', model: 'gpt-6.1-sol' };
    const context = { logRequest, provider: 'openai', baseline };
    const record = { ...recordB, cache_write_tokens: 123, reasoning_tokens: 300 };
    const cost = { input: '0.000001', output: '0.000002', reasoning: '0.000005', cache_read: '0.0000001' };
    const setCost = rates => {
      process.env.AWF_API_PROXY_PROVIDERS = JSON.stringify({ openai: { models: { [baseline.model]: { cost: rates } } } });
    };
    setCost(cost);
    const unpriced = computeTokenBudgetUsage(context, record, record.model);
    expect(unpriced).not.toHaveProperty('baseline_ai_credits');
    expect(unpriced).not.toHaveProperty('baseline_model');
    setCost({ ...cost, cache_write: '0' });
    const reference = computeForRecord({ ...record, model: baseline.model });
    expect(reference.ai_credits_pricing_source).toBe('operator');
    expect(computeTokenBudgetUsage(context, record, record.model).baseline_ai_credits)
      .toBe(reference.ai_credits_this_response);
  });

  it.each([
    ['classifier', 'gpt-6.1-sol', { purpose: 'routing_classification' }],
    ['different provider', 'gpt-6.1-sol', { provider: 'copilot' }],
    ['missing tariff', 'no-such-price', {}],
    ['failed resolver', 'broken-price', { runtimeCatalog: { openai: [{ id: 'broken-price', pricingError: true }] } }],
  ])('omits only the comparison for %s', (_, model, options) => {
    const context = { logRequest, provider: 'openai', ...options };
    const actual = computeTokenBudgetUsage(context, recordB, recordB.model);
    const state = getAiCreditsReflectState();
    resetAiCreditsGuardForTests();
    const baseline = { provider: 'openai', model };
    expect(computeTokenBudgetUsage({ ...context, baseline }, recordB, recordB.model)).toEqual(actual);
    expect(getAiCreditsReflectState()).toEqual(state);
  });

  it('does not use a configured generic zero as a model price', () => {
    process.env.AWF_DEFAULT_AI_CREDITS_PRICING = JSON.stringify({ input: '0', output: '0' });
    const baseline = { provider: 'openai', model: 'no-such-price' };
    const result = computeTokenBudgetUsage({ logRequest, provider: 'openai', baseline }, recordB, recordB.model);
    expect(result).not.toHaveProperty('baseline_ai_credits');
    expect(result).not.toHaveProperty('baseline_model');
  });

  it('prices record A (anthropic claude-sonnet-5) at the published Sonnet 5 price', () => {
    expect(computeForRecord(recordA)).toMatchObject({
      ai_credits_this_response: 20.08279,
      ai_credits_pricing_source: 'curated',
    });
  });

  it('prices record B (openai gpt-6-luna /responses) at the published GPT-6 Luna price', () => {
    expect(computeForRecord(recordB)).toMatchObject({
      ai_credits_this_response: 0.205278,
      ai_credits_pricing_source: 'curated',
    });
  });

  it('prices gpt-6-sol at $2 / $0.20 / $10 per million tokens', () => {
    expect(computeForRecord({ ...recordB, model: 'gpt-6-sol' })).toMatchObject({
      ai_credits_this_response: 4.10556,
      ai_credits_pricing_source: 'curated',
    });
  });

  it('prices claude-haiku-5-5 at base rates up to 100k prompt tokens and long-prompt rates above, recording the tier', () => {
    expect(computeForRecord(haikuBaseUsage)).toMatchObject({
      ai_credits_this_response: 0.355,
      ai_credits_pricing_source: 'curated',
      ai_credits_pricing_tier: 'default',
    });
    expect(computeForRecord(haikuLongUsage)).toMatchObject({
      ai_credits_this_response: 3.75,
      ai_credits_pricing_source: 'curated',
      ai_credits_pricing_tier: 'long_context',
    });
    expect(computeForRecord(haikuThresholdUsage)).toMatchObject({
      ai_credits_this_response: 0.495,
      ai_credits_pricing_source: 'curated',
      ai_credits_pricing_tier: 'default',
    });
  });

  it('operator price takes precedence over the curated price for claude-sonnet-5, gpt-6-luna and gpt-6-sol', () => {
    const operatorModelPrice = {
      cost: {
        input: '0.000001',
        cache_read: '0.0000001',
        cache_write: '0.00000125',
        output: '0.000005',
      },
    };
    process.env.AWF_API_PROXY_PROVIDERS = JSON.stringify({
      anthropic: { models: { 'claude-sonnet-5': operatorModelPrice } },
      openai: {
        models: {
          'gpt-6-luna': operatorModelPrice,
          'gpt-6-sol': operatorModelPrice,
        },
      },
    });
    resetProviderPricingOverlaysForTests();

    const sonnet5Usage = computeForRecord(recordA);
    const lunaUsage = computeForRecord(recordB);
    const solUsage = computeForRecord({ ...recordB, model: 'gpt-6-sol' });

    expect(sonnet5Usage.ai_credits_this_response).toBeCloseTo(10.04, 2);
    expect(sonnet5Usage.ai_credits_pricing_source).toBe('operator');
    expect(lunaUsage.ai_credits_this_response).toBeCloseTo(2.05, 2);
    expect(lunaUsage.ai_credits_pricing_source).toBe('operator');
    expect(solUsage.ai_credits_this_response).toBeCloseTo(2.05, 2);
    expect(solUsage.ai_credits_pricing_source).toBe('operator');
  });

  it('applies an operator overlay long-prompt tier above its threshold and keeps untiered entries on the default tier', () => {
    const modelPrice = {
      cost: {
        input: '0.0000001',
        cache_read: '0.00000001',
        cache_write: '0.000000125',
        output: '0.0000005',
        long_context: {
          max_prompt_tokens: 100000,
          input: '0.0000005',
          cache_read: '0.00000005',
          cache_write: '0.000000625',
          output: '0.0000025',
        },
      },
    };
    process.env.AWF_API_PROXY_PROVIDERS = JSON.stringify({
      anthropic: { models: { 'claude-haiku-5-5': modelPrice } },
    });
    resetProviderPricingOverlaysForTests();

    expect(computeForRecord(haikuLongUsage)).toMatchObject({
      ai_credits_this_response: 3.75,
      ai_credits_pricing_source: 'operator',
      ai_credits_pricing_tier: 'long_context',
    });

    const untieredPrice = {
      ...modelPrice,
      cost: {
        input: modelPrice.cost.input,
        cache_read: modelPrice.cost.cache_read,
        cache_write: modelPrice.cost.cache_write,
        output: modelPrice.cost.output,
      },
    };
    process.env.AWF_API_PROXY_PROVIDERS = JSON.stringify({
      anthropic: { models: { 'claude-haiku-5-5': untieredPrice } },
    });
    resetProviderPricingOverlaysForTests();

    expect(computeForRecord(haikuLongUsage)).toMatchObject({
      ai_credits_this_response: 0.75,
      ai_credits_pricing_source: 'operator',
      ai_credits_pricing_tier: 'default',
    });
  });

  it('applies a shared-catalog long-prompt tier and records catalog provenance', () => {
    process.env.AWF_MODEL_PRICING_CATALOG = JSON.stringify({
      schemaVersion: 1,
      unit: 'USD_PER_1M_TOKENS',
      catalogId: 'shared-haiku-prices',
      version: 'v2',
      providers: {
        anthropic: {
          models: {
            'claude-haiku-5-5': {
              input: 0.1,
              cachedInput: 0.01,
              cacheWrite: 0.125,
              output: 0.5,
              reasoning: 0.5,
              longContext: {
                threshold: 100000,
                input: 0.5,
                cachedInput: 0.05,
                cacheWrite: 0.625,
                output: 2.5,
                reasoning: 2.5,
              },
            },
          },
        },
      },
    });
    resetModelPricingCatalogForTests();

    expect(computeForRecord(haikuLongUsage)).toMatchObject({
      ai_credits_this_response: 3.75,
      ai_credits_pricing_source: 'shared_catalog',
      ai_credits_pricing_tier: 'long_context',
      ai_credits_pricing_catalog_id: 'shared-haiku-prices',
      ai_credits_pricing_catalog_version: 'v2',
    });
  });

  it('rejects malformed long-context tiers instead of silently using their base rates', () => {
    const { resolveProviderPricingOverlay } = require('./provider-pricing-overlays');
    const { resolveModelPricingCatalog } = require('./model-pricing-catalog');
    process.env.AWF_API_PROXY_PROVIDERS = JSON.stringify({
      anthropic: {
        models: {
          'overlay-invalid-tier': {
            cost: {
              input: '0.0000001',
              output: '0.0000005',
              long_context: {
                max_prompt_tokens: 100000,
                input: 'invalid',
                output: '0.0000025',
              },
            },
          },
        },
      },
    });
    process.env.AWF_MODEL_PRICING_CATALOG = JSON.stringify({
      schemaVersion: 1,
      unit: 'USD_PER_1M_TOKENS',
      catalogId: 'invalid-tier-catalog',
      version: 'v1',
      providers: {
        anthropic: {
          models: {
            'catalog-invalid-tier': {
              input: 0.1,
              cachedInput: 0.01,
              cacheWrite: 0.125,
              output: 0.5,
              reasoning: 0.5,
              longContext: {
                threshold: 100000,
                input: 0.5,
                cachedInput: 0.05,
                cacheWrite: 0.625,
                output: 2.5,
              },
            },
          },
        },
      },
    });
    resetProviderPricingOverlaysForTests();
    resetModelPricingCatalogForTests();

    expect(resolveProviderPricingOverlay('anthropic', 'overlay-invalid-tier')).toBeNull();
    expect(resolveModelPricingCatalog('anthropic', 'catalog-invalid-tier')).toBeNull();
  });

  it.each([true, [100000], '100000', null, 0, -1])(
    'rejects malformed shared-catalog long-context threshold %j',
    threshold => {
      const { resolveModelPricingCatalog } = require('./model-pricing-catalog');
      process.env.AWF_MODEL_PRICING_CATALOG = JSON.stringify({
        schemaVersion: 1,
        unit: 'USD_PER_1M_TOKENS',
        catalogId: 'threshold-validation',
        version: 'v1',
        providers: {
          anthropic: {
            models: {
              'claude-haiku-5-5': {
                input: 0.1,
                cachedInput: 0.01,
                cacheWrite: 0.125,
                output: 0.5,
                reasoning: 0.5,
                longContext: {
                  threshold,
                  input: 0.5,
                  cachedInput: 0.05,
                  cacheWrite: 0.625,
                  output: 2.5,
                  reasoning: 2.5,
                },
              },
            },
          },
        },
      });
      resetModelPricingCatalogForTests();

      expect(resolveModelPricingCatalog('anthropic', 'claude-haiku-5-5')).toBeNull();
    },
  );

  it.each(['input', 'output', 'cache_read', 'cache_write'])(
    'rejects malformed operator pricing values for %s',
    field => {
      const { resolveProviderPricingOverlay } = require('./provider-pricing-overlays');
      for (const invalid of [null, '', false]) {
        const cost = {
          input: '0.0000001',
          output: '0.0000005',
          cache_read: '0.00000001',
          cache_write: '0.000000125',
          [field]: invalid,
        };
        process.env.AWF_API_PROXY_PROVIDERS = JSON.stringify({
          anthropic: { models: { 'claude-haiku-5-5': { cost } } },
        });
        resetProviderPricingOverlaysForTests();

        expect(() => resolveProviderPricingOverlay('anthropic', 'claude-haiku-5-5'))
          .toThrow('pricing_decimal_invalid');
      }
    },
  );

  it('preserves explicit zero operator rates and requires a numeric long-context threshold', () => {
    const { resolveProviderPricingOverlay } = require('./provider-pricing-overlays');
    const baseCost = {
      input: 0,
      output: '0.0000005',
      cache_read: 0,
      cache_write: 0,
      long_context: {
        max_prompt_tokens: true,
        input: '0.0000005',
        cache_read: '0.00000005',
        cache_write: '0.000000625',
        output: '0.0000025',
      },
    };
    process.env.AWF_API_PROXY_PROVIDERS = JSON.stringify({
      anthropic: { models: { 'claude-haiku-5-5': { cost: baseCost } } },
    });
    resetProviderPricingOverlaysForTests();

    expect(resolveProviderPricingOverlay('anthropic', 'claude-haiku-5-5')).toBeNull();

    delete baseCost.long_context;
    process.env.AWF_API_PROXY_PROVIDERS = JSON.stringify({
      anthropic: { models: { 'claude-haiku-5-5': { cost: baseCost } } },
    });
    resetProviderPricingOverlaysForTests();
    expect(resolveProviderPricingOverlay('anthropic', 'claude-haiku-5-5').pricing).toMatchObject({
      input: 0,
      cachedInput: 0,
      cacheWrite: 0,
    });
  });
});
