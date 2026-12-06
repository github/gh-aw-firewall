'use strict';

const {
  parseProviderModelMetadata,
  replaceRuntimeModels,
  clearRuntimeModels,
  resolveRuntimePricing,
  getRuntimeCatalogSnapshot,
  getRuntimeModels,
  getRuntimePromotion,
  getRuntimePricingFact,
  captureRuntimePricing,
} = require('./runtime-model-catalog');
const exact = require('./catalogue-contract/exact-pricing');

describe('runtime model catalog', () => {
  afterEach(() => clearRuntimeModels());

  it.each(['/decisions', '/v1/decisions', 'decisions'])('preserves %s as a distinct provider API', endpoint => {
    const entry = { id: 'decision-model', supported_endpoints: [endpoint] };
    const records = parseProviderModelMetadata('copilot', { data: [entry, { id: 'unknown' }] });
    replaceRuntimeModels('copilot', records);
    entry.supported_endpoints.length = 0;
    expect(getRuntimeModels('copilot').find(record => record.id === 'decision-model').supportedEndpoints)
      .toEqual([endpoint]);
    expect(getRuntimeCatalogSnapshot().copilot).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'decision-model', wire_api: 'decisions', supported_endpoints: [endpoint] }),
    ]));
    expect(getRuntimeCatalogSnapshot().copilot.find(record => record.id === 'unknown'))
      .not.toHaveProperty('supported_endpoints');
    expect(getRuntimeModels('openai')).toBeNull();
  });

  it('retains explicit Copilot routing capabilities only in the private catalogue', () => {
    const entry = {
      id: 'gpt-test',
      supportedReasoningEfforts: ['low', 'high'],
      supported_endpoints: ['/responses', '/chat/completions'],
      model_picker_enabled: false,
      capabilities: { limits: { max_context_window_tokens: 128_000 } },
    };
    const records = parseProviderModelMetadata('copilot', {
      data: [
        entry,
        { id: 'responses-only', supported_endpoints: ['/responses'] },
        { id: 'completions-only', supported_endpoints: ['/chat/completions'] },
        { id: 'unknown-endpoint', supported_endpoints: ['/unknown'] },
        { id: 'missing' },
        { id: 'empty', supportedReasoningEfforts: [] },
      ],
    });
    replaceRuntimeModels('copilot', records);
    const model = getRuntimeModels('copilot').find(record => record.id === entry.id);
    expect(model).toMatchObject({
      supportedReasoningEfforts: ['low', 'high'],
      supportedEndpoints: ['/responses', '/chat/completions'],
      modelPickerEnabled: false,
      capabilities: entry.capabilities,
    });
    expect(model.supportedReasoningEfforts).not.toBe(entry.supportedReasoningEfforts);
    expect(model.supportedEndpoints).not.toBe(entry.supported_endpoints);
    expect(model).not.toHaveProperty('model_picker_enabled');
    entry.supportedReasoningEfforts.push('max');
    entry.supported_endpoints.length = 0;
    expect(model.supportedReasoningEfforts).toEqual(['low', 'high']);
    expect(model.supportedEndpoints).toEqual(['/responses', '/chat/completions']);
    expect(records.find(record => record.id === 'missing')).not.toHaveProperty('supportedReasoningEfforts');
    expect(records.find(record => record.id === 'empty').supportedReasoningEfforts).toEqual([]);
    for (const record of getRuntimeCatalogSnapshot().copilot) {
      expect(record).not.toHaveProperty('supportedReasoningEfforts');
      expect(record).not.toHaveProperty('supportedEndpoints');
      expect(record).not.toHaveProperty('capabilities');
    }
    expect(getRuntimeCatalogSnapshot().copilot).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'responses-only', wire_api: 'responses' }),
      expect.objectContaining({ id: 'completions-only', wire_api: 'completions' }),
    ]));
    expect(getRuntimeCatalogSnapshot().copilot.find(record => record.id === 'gpt-test')).not.toHaveProperty('wire_api');
    expect(getRuntimeCatalogSnapshot().copilot.find(record => record.id === 'unknown-endpoint')).not.toHaveProperty('wire_api');
  });

  it.each([true, false])('preserves explicit vision support (%s) and limits in public metadata', vision => {
    const visionLimits = { max_prompt_images: 5, max_prompt_image_size: 3_145_728 };
    const records = parseProviderModelMetadata('copilot', {
      data: [{
        id: 'claude-sonnet-5.5',
        capabilities: {
          supports: { vision, tool_calls: true },
          limits: { vision: visionLimits, max_context_window_tokens: 200_000 },
          private: 'PRIVATE',
        },
      }, { id: 'unknown' }],
    });
    replaceRuntimeModels('copilot', records);

    const snapshot = getRuntimeCatalogSnapshot().copilot;
    const capabilities = snapshot.find(record => record.id === 'claude-sonnet-5.5').capabilities;
    expect(capabilities).toEqual({
      supports: { vision },
      limits: { vision: visionLimits },
    });
    expect(snapshot.find(record => record.id === 'unknown')).not.toHaveProperty('capabilities');
    capabilities.limits.vision.max_prompt_images = 0;
    expect(getRuntimeModels('copilot')[0].capabilities.limits.vision.max_prompt_images).toBe(5);
  });

  it.each([
    { supports: { vision: true } },
    { limits: { vision: { max_prompt_images: 1 } } },
  ])('preserves partial vision capabilities without inventing missing fields: %j', capabilities => {
    replaceRuntimeModels('copilot', parseProviderModelMetadata('copilot', {
      data: [{ id: 'vision-model', capabilities }],
    }));
    expect(getRuntimeCatalogSnapshot().copilot[0].capabilities).toEqual(capabilities);
  });

  it('normalizes current Copilot tiered pricing into dollars per million tokens', () => {
    const records = parseProviderModelMetadata('copilot', {
      data: [{
        id: 'gpt-5.6-terra',
        billing: {
          token_prices: {
            batch_size: 1_000_000,
            default: {
              input_price: 250,
              output_price: 1500,
              cache_read_price: 25,
              cache_write_price: 0,
              max_prompt_tokens: 272_000,
            },
            long_context: {
              input_price: 500,
              output_price: 2250,
              cache_read_price: 50,
              cache_write_price: 0,
              max_prompt_tokens: 1_000_000,
            },
          },
        },
      }],
    }, { format: 'copilot', apiVersion: '2026-07-01', observedAt: '2026-07-28T00:00:00Z' });

    replaceRuntimeModels('copilot', records);
    expect(resolveRuntimePricing('copilot', 'gpt-5.6-terra', 1000)).toMatchObject({
      pricing: { input: 2.5, cachedInput: 0.25, cacheWrite: 0, output: 15 },
      source: 'provider',
      tier: 'default',
      apiVersion: '2026-07-01',
    });
    expect(resolveRuntimePricing('copilot', 'gpt-5.6-terra', 300_000)).toMatchObject({
      pricing: { input: 5, cachedInput: 0.5, cacheWrite: 0, output: 22.5 },
      tier: 'long_context',
    });
  });

  it('normalizes legacy Copilot nano-AIU pricing', () => {
    const records = parseProviderModelMetadata('copilot', {
      data: [{
        id: 'claude-sonnet-4.6',
        billing: {
          token_prices: {
            batch_size: 1_000_000,
            input_price: 300_000_000_000,
            output_price: 1_500_000_000_000,
            cache_price: 30_000_000_000,
          },
        },
      }],
    }, { format: 'copilot' });
    replaceRuntimeModels('copilot', records);

    expect(resolveRuntimePricing('copilot', 'claude-sonnet-4-6', 1000).pricing).toEqual({
      input: 3,
      cachedInput: 0.3,
      output: 15,
    });
  });

  it.each(['tiered', 'legacy', 'long-context'])(
    'treats a zero-batch all-zero %s tariff as missing pricing, not free',
    format => {
      const prices = { input_price: 0, output_price: '0', cache_read_price: '0.0', cache_write_price: 0 };
      replaceRuntimeModels('copilot', parseProviderModelMetadata('copilot', {
        data: [{ id: 'gpt-4o', billing: { token_prices: {
          batch_size: 1, default: prices,
        } } }],
      }));
      const tokenPrices = format === 'legacy'
        ? { batch_size: 0, ...prices }
        : { batch_size: '0', default: prices,
          ...(format === 'long-context' ? { long_context: prices } : {}) };
      const records = parseProviderModelMetadata('copilot', {
        data: [{ id: 'gpt-4o', billing: { token_prices: tokenPrices } }],
      });
      expect(records[0]).not.toHaveProperty('pricing');
      expect(records[0]).not.toHaveProperty('pricingError');
      expect(records[0].pricingMissing).toBe(true);
      replaceRuntimeModels('copilot', records);
      expect(resolveRuntimePricing('copilot', 'gpt-4o')).toBeNull();
      expect(getRuntimeModels('copilot')[0]).not.toHaveProperty('pricing');
      expect(getRuntimeModels('copilot')[0]).not.toHaveProperty('pricingMissing');
      expect(getRuntimeCatalogSnapshot().copilot[0]).not.toHaveProperty('pricing_error');
    },
  );

  it.each([
    { batch_size: -1 },
    { batch_size: 'invalid' },
    { default: { input_price: '1e-350' } },
    { default: { output_price: 1 } },
    { default: { cache_read_price: -1 } },
    { default: { cache_write_price: 'invalid' } },
    { default: { input_price: null } },
    { default: { cache_write_price: undefined } },
    { long_context: { input_price: 1, output_price: 0 } },
  ])('keeps malformed zero-batch tariffs fail-closed: %j', overrides => {
    const prices = { input_price: 0, output_price: 0, cache_read_price: 0, cache_write_price: 0 };
    const records = parseProviderModelMetadata('copilot', {
      data: [{ id: 'invalid-tariff', billing: { token_prices: {
        batch_size: 0, ...overrides, default: { ...prices, ...overrides.default },
      } } }],
    });
    expect(records[0].pricingError).toBe(true);
    replaceRuntimeModels('copilot', records);
    expect(() => resolveRuntimePricing('copilot', 'invalid-tariff'))
      .toThrow('pricing_resolution_invalid_tariff');
  });

  it('still treats explicit zero prices with a positive batch as a valid free tariff', () => {
    replaceRuntimeModels('copilot', parseProviderModelMetadata('copilot', {
      data: [{ id: 'free-model', billing: { token_prices: {
        batch_size: 1, default: {
          input_price: 0, output_price: 0, cache_read_price: 0, cache_write_price: 0,
        },
      } } }],
    }));
    expect(resolveRuntimePricing('copilot', 'free-model').pricing)
      .toEqual({ input: 0, output: 0, cachedInput: 0, cacheWrite: 0 });
  });

  describe('runtime promotions', () => {
    const startsAt = '2026-07-28T00:00:00Z';
    const endsAt = '2026-08-01T00:00:00Z';
    const now = () => Date.parse('2026-07-29T00:00:00Z');
    const defaultPrices = { input: 2, output: 8, cachedInput: 0.2, cacheWrite: 0, threshold: 1000 };
    const longPrices = { input: 4, output: 16, cachedInput: 0.4, cacheWrite: 0 };

    function install(promo = {}, entry = {}) {
      const records = parseProviderModelMetadata('copilot', {
        data: [{
          id: 'gpt-test',
          display_name: 'GPT Test',
          billing: {
            token_prices: {
              batch_size: 500_000,
              default: {
                input_price: 100, output_price: 400, cache_read_price: 10,
                cache_write_price: 0, max_prompt_tokens: 1000,
              },
              long_context: {
                input_price: 200, output_price: 800, cache_read_price: 20, cache_write_price: 0,
              },
            },
            promo: { discount_percent: 25, ends_at: endsAt, ...promo },
          },
          ...entry,
        }],
      }, { observedAt: startsAt });
      replaceRuntimeModels('copilot', records);
      return records;
    }

    it.each([
      ['before start', Date.parse(startsAt) - 1, false],
      ['at start', Date.parse(startsAt), true],
      ['during promotion', now(), true],
      ['before expiration', Date.parse(endsAt) - 1, true],
      ['at expiration', Date.parse(endsAt), false],
      ['after expiration', Date.parse(endsAt) + 1, false],
    ])('carries modifier status %s on both canonical pricing tiers', (_label, time, active) => {
      install({ starts_at: startsAt, id: 'summer', message: 'untrusted banner' });
      const options = { now: () => time };
      const promotion = { discountPercent: 25, startsAt, endsAt, id: 'summer', active };
      expect(getRuntimePromotion('copilot', 'gpt-test', undefined, options)).toEqual(promotion);
      expect(getRuntimePricingFact('copilot', 'gpt-test', undefined, options).metadata)
        .toEqual({ promotion });
      for (const [tokens, tier, pricing] of [[1000, 'default', defaultPrices], [1001, 'long_context', longPrices]]) {
        expect(resolveRuntimePricing('copilot', 'gpt-test', tokens, undefined, options))
          .toMatchObject({ tier, pricing, promotion });
      }
      const snapshot = getRuntimeCatalogSnapshot(options).copilot[0];
      expect(snapshot.pricing).toEqual({ default: defaultPrices, long_context: longPrices });
      expect(snapshot.promotion).toEqual({
        discount_percent: 25, starts_at: startsAt, ends_at: endsAt, id: 'summer',
        active, applied: false,
        banner: `GPT Test: 25% promotion (${active ? 'active' : 'inactive'}) from ${startsAt} until ${endsAt}. ` +
          'Canonical prices shown; discount not applied.',
      });
      expect(JSON.stringify({ records: getRuntimeModels('copilot'), snapshot }))
        .not.toContain('untrusted banner');
      expect(snapshot).not.toHaveProperty('billing');
    });

    it.each([0, 100])('accepts a %s%% modifier without discounting canonical rates', discount => {
      install({ discount_percent: discount });
      expect(getRuntimePromotion('copilot', 'gpt-test', undefined, { now })).toEqual({
        discountPercent: discount, endsAt, active: true,
      });
      for (const [tokens, pricing] of [[1, defaultPrices], [1001, longPrices]]) {
        expect(resolveRuntimePricing('copilot', 'gpt-test', tokens, undefined, { now }))
          .toMatchObject({ pricing, promotion: { discountPercent: discount, active: true } });
      }
    });

    it.each([
      undefined, null, true, false, '', ' ', '25', 'invalid', [], [25], {}, NaN, Infinity, -Infinity, -1, 101,
    ])('rejects invalid discount_percent %p without affecting pricing', discount => {
      install({ discount_percent: discount });
      expect(getRuntimePromotion('copilot', 'gpt-test', undefined, { now })).toBeNull();
      expect(getRuntimePricingFact('copilot', 'gpt-test', undefined, { now })).not.toHaveProperty('metadata');
      expect(resolveRuntimePricing('copilot', 'gpt-test', 0, undefined, { now }))
        .toMatchObject({ pricing: defaultPrices });
      expect(getRuntimeCatalogSnapshot({ now }).copilot[0]).not.toHaveProperty('promotion');
    });

    it.each([
      undefined, null, false, 0, '', '2026-08-01', '2026-08-01T00:00:00',
      '2026-08-01 00:00:00Z', '2026-08-01T24:00:00Z', '2026-08-01T00:60:00Z',
      '2026-08-01T00:00:61Z', '2026-08-01T00:00:00+24:00', '2026-08-01T00:00:00+01:60',
      '2026-00-01T00:00:00Z', '2026-13-01T00:00:00Z', '2026-08-00T00:00:00Z',
      '2026-04-31T00:00:00Z', '2026-02-29T00:00:00Z', '2100-02-29T00:00:00Z',
      '2026-08-32T00:00:00Z', ' 2026-08-01T00:00:00Z',
    ])('rejects invalid required ends_at %p', ends_at => {
      install({ ends_at });
      expect(getRuntimeModels('copilot')[0]).not.toHaveProperty('promotion');
      expect(getRuntimePromotion('copilot', 'gpt-test', undefined, { now })).toBeNull();
    });

    it.each([
      null, false, 0, '', 'invalid', '2026-02-30T00:00:00Z',
      endsAt, '2026-08-02T00:00:00Z', '2026-08-01T01:00:00+01:00',
    ])('rejects invalid or non-increasing starts_at %p', starts_at => {
      install({ starts_at });
      expect(getRuntimePromotion('copilot', 'gpt-test', undefined, { now })).toBeNull();
    });

    it.each([null, false, 0, '', ' ', {}])('rejects malformed optional id %p', id => {
      install({ id });
      expect(getRuntimePromotion('copilot', 'gpt-test', undefined, { now })).toBeNull();
    });

    it.each([
      ['2028-02-29T01:00:00.123+01:00', '2028-02-29T00:00:00.123Z'],
      ['2000-02-29t00:00:00z', '2000-02-29T00:00:00Z'],
      ['2026-07-27T19:00:00-05:00', startsAt],
    ])('accepts a valid leap date, fraction or timezone: %s', (end, boundary) => {
      install({ ends_at: end });
      expect(getRuntimePromotion('copilot', 'gpt-test', undefined, {
        now: () => Date.parse(boundary) - 1,
      })).toMatchObject({ endsAt: end, active: true });
      expect(getRuntimePromotion('copilot', 'gpt-test', undefined, {
        now: () => Date.parse(boundary),
      })).toMatchObject({ active: false });
    });

    it('uses Date.now by default and generates banner text using the model id when needed', () => {
      install({}, { display_name: undefined });
      const clock = jest.spyOn(Date, 'now').mockImplementation(now);
      try {
        expect(getRuntimePromotion('copilot', 'gpt-test').active).toBe(true);
        expect(getRuntimeCatalogSnapshot().copilot[0].promotion.banner)
          .toBe(`gpt-test: 25% promotion (active) until ${endsAt}. Canonical prices shown; discount not applied.`);
      } finally {
        clock.mockRestore();
      }
      expect(getRuntimePromotion('copilot', 'missing', undefined, { now })).toBeNull();
      expect(getRuntimePromotion('openai', 'gpt-test', undefined, { now })).toBeNull();
    });

    it.each(['missing billing', 'incomplete rates', 'complete rates'])(
      'removes old promotion metadata on refresh with %s, retaining captured exact pricing',
      refresh => {
        install({ starts_at: startsAt }, {
          billing: {
            promo: { discount_percent: 25, ends_at: endsAt },
            token_prices: {
              batch_size: 3,
              default: {
                input_price: 1, output_price: 2, cache_read_price: 1,
                cache_write_price: 0, max_prompt_tokens: 1000,
              },
              long_context: { input_price: 2, output_price: 4, cache_read_price: 2, cache_write_price: 0 },
            },
          },
        });
        const capture = captureRuntimePricing();
        const records = parseProviderModelMetadata('copilot', { data: [{
          id: 'gpt-test',
          ...(refresh === 'missing billing' ? {} : {
            billing: { token_prices: {
              batch_size: 500_000,
              default: {
                input_price: 100, output_price: 400,
                ...(refresh === 'complete rates' ? { cache_read_price: 10, cache_write_price: 0 } : {}),
              },
            } },
          }),
        }] });
        replaceRuntimeModels('copilot', records);
        expect(getRuntimePromotion('copilot', 'gpt-test', undefined, { now })).toBeNull();
        expect(getRuntimeCatalogSnapshot({ now }).copilot[0]).not.toHaveProperty('promotion');
        expect(resolveRuntimePricing('copilot', 'gpt-test', 0, undefined, { now }))
          .not.toHaveProperty('promotion');
        expect(getRuntimePromotion('copilot', 'gpt-test', capture, { now })).toBeNull();
        const fact = getRuntimePricingFact('copilot', 'gpt-test', capture, { now });
        for (const [prices, numerator] of [[fact.default, 10000n], [fact.longContext, 20000n]]) {
          expect(exact.rate(prices, 'input')).toEqual({ n: numerator, d: 3n });
        }
        expect(fact).not.toHaveProperty('metadata');
        for (const [tokens, numerator] of [[1000, 10000n], [1001, 20000n]]) {
          const result = resolveRuntimePricing('copilot', 'gpt-test', tokens, capture, { now });
          expect(result).not.toHaveProperty('promotion');
          expect(exact.rate(result.pricing, 'input')).toEqual({ n: numerator, d: 3n });
        }
        if (refresh !== 'complete rates') {
          expect(exact.rate(resolveRuntimePricing('copilot', 'gpt-test', 0, undefined, { now }).pricing, 'input'))
            .toEqual({ n: 10000n, d: 3n });
        }
      },
    );
  });

  it('retains complete pricing when a later refresh omits billing fields', () => {
    const initial = parseProviderModelMetadata('copilot', {
      data: [{
        id: 'gpt-test',
        billing: {
          token_prices: {
            batch_size: 1_000_000,
            default: {
              input_price: 100,
              output_price: 400,
              cache_read_price: 10,
              cache_write_price: 20,
            },
          },
        },
      }],
    }, { format: 'copilot', observedAt: '2026-07-28T00:00:00Z' });
    replaceRuntimeModels('copilot', initial);

    const incomplete = parseProviderModelMetadata('copilot', {
      data: [{
        id: 'gpt-test',
        billing: {
          token_prices: {
            batch_size: 1_000_000,
            default: { input_price: 200, output_price: 800 },
          },
        },
      }],
    }, { format: 'copilot', observedAt: '2026-07-28T01:00:00Z' });
    replaceRuntimeModels('copilot', incomplete);

    expect(resolveRuntimePricing('copilot', 'gpt-test').pricing).toEqual({
      input: 1,
      cachedInput: 0.1,
      cacheWrite: 0.2,
      output: 4,
    });
    expect(resolveRuntimePricing('copilot', 'gpt-test').observedAt)
      .toBe('2026-07-28T00:00:00Z');
  });

  it('tracks provenance separately when only one refreshed tier is complete', () => {
    const initial = parseProviderModelMetadata('copilot', {
      data: [{
        id: 'gpt-test',
        billing: {
          token_prices: {
            batch_size: 1_000_000,
            default: {
              input_price: 100,
              output_price: 400,
              cache_read_price: 10,
              cache_write_price: 20,
              max_prompt_tokens: 1000,
            },
            long_context: {
              input_price: 200,
              output_price: 800,
              cache_read_price: 20,
              cache_write_price: 40,
            },
          },
        },
      }],
    }, {
      format: 'copilot',
      apiVersion: 'old',
      observedAt: '2026-07-28T00:00:00Z',
    });
    replaceRuntimeModels('copilot', initial);

    const mixed = parseProviderModelMetadata('copilot', {
      data: [{
        id: 'gpt-test',
        billing: {
          token_prices: {
            batch_size: 1_000_000,
            default: {
              input_price: 300,
              output_price: 1200,
              cache_read_price: 30,
              cache_write_price: 60,
              max_prompt_tokens: 1000,
            },
            long_context: { input_price: 400, output_price: 1600 },
          },
        },
      }],
    }, {
      format: 'copilot',
      apiVersion: 'new',
      observedAt: '2026-07-28T01:00:00Z',
    });
    replaceRuntimeModels('copilot', mixed);

    expect(resolveRuntimePricing('copilot', 'gpt-test', 500)).toMatchObject({
      observedAt: '2026-07-28T01:00:00Z',
      apiVersion: 'new',
      pricing: { input: 3, cachedInput: 0.3, cacheWrite: 0.6, output: 12 },
    });
    expect(resolveRuntimePricing('copilot', 'gpt-test', 1500)).toMatchObject({
      observedAt: '2026-07-28T00:00:00Z',
      apiVersion: 'old',
      pricing: { input: 2, cachedInput: 0.2, cacheWrite: 0.4, output: 8 },
    });
  });

  it('preserves generic provider availability without inventing pricing', () => {
    const records = parseProviderModelMetadata('anthropic', {
      data: [{ id: 'claude-new', capabilities: { batch: { supported: true } } }],
    });
    replaceRuntimeModels('anthropic', records);

    expect(records[0]).toMatchObject({
      provider: 'anthropic',
      id: 'claude-new',
      source: 'provider',
    });
    expect(resolveRuntimePricing('anthropic', 'claude-new')).toBeNull();
  });
});
