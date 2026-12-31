'use strict';

const { createAiCreditsAccounting } = require('./ai-credits/accounting');
const exact = require('../catalogue-contract/exact-pricing');

describe('AI credit accounting', () => {
  const state = { byModel: {}, totalAiCredits: exact.ZERO, recentRequestCosts: [] };
  const resolveModelPricing = jest.fn(() => ({
    pricing: { input: 2, cachedInput: 1, cacheWrite: 0, output: 4, reasoning: 6 },
    componentSources: { input: { source: 'provider' }, cachedInput: { source: 'curated' } },
    promotion: { active: true, discountPercent: 50 },
  }));
  const accounting = createAiCreditsAccounting({
    getState: () => state, getAiCreditsConfig: jest.fn(), resolveModelPricing,
    getDynamicSelectorDescriptor: jest.fn(), throwAccountingFailure: jest.fn(),
    updateAiCreditSteeringThresholds: jest.fn(),
  });

  it.each([
    ['anthropic', false, 15000, 1],
    ['copilot', false, 15000, 1],
    ['copilot', true, 10000, 0.5],
    ['openai', false, 10000, 0.5],
  ])('prices %s input (includes cache: %s) without mutating the ledger', (provider, inclusive, tier, input) => {
    const calc = accounting.calculateAiCredits({
      input_tokens: 10000, cache_read_tokens: 5000, input_tokens_include_cache: inclusive,
      output_tokens: 10000, reasoning_tokens: 5000,
    }, 'model', state, provider);

    expect(resolveModelPricing).toHaveBeenLastCalledWith('model', state, provider, tier, {});
    expect(calc.pricingPromotion.discountedComponents).toEqual(['input']);
    expect(exact.number(calc.totalCredits)).toBe(input + 0.5 + 5);
    expect(state.byModel).toEqual({});
  });

  it('rejects an unsafe additive tier before resolving pricing', () => {
    resolveModelPricing.mockClear();
    expect(() => accounting.calculateAiCredits({
      input_tokens: Number.MAX_SAFE_INTEGER, cache_write_tokens: 1,
    }, 'model', state, 'anthropic')).toThrow('pricing_invalid_token_count');
    expect(resolveModelPricing).not.toHaveBeenCalled();
  });
});
