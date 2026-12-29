'use strict';

const pricingByModel = require('../../model-information.pricing.generated.json');
const { PROVIDER_COPILOT } = require('../../provider-names');
const exact = require('../../catalogue-contract/exact-pricing');

const SYSTEM_ONE_PRICING = Object.freeze({
  source: 'endpoint_policy',
  tier: 'default',
  pricing: Object.freeze(exact.rates({ input: 0, cachedInput: 0, cacheWrite: 0, output: 0 })),
});

// Conservative fallback pricing ($/1M tokens) used when the model is the
// 'unknown' sentinel — i.e., both response and request omitted the model name.
// Uses claude-sonnet-4 level rates so credits are tracked rather than lost.
const BUILTIN_FALLBACK_PRICING = Object.freeze({
  input: 3.00,
  cachedInput: 0.30,
  cacheWrite: 3.75,
  output: 15.00,
});

// Minimum ceiling for dynamic selectors, retained even if catalog rates fall.
const DYNAMIC_SELECTOR_PRICING_CEILING = Object.freeze({
  input: 10.00,
  cachedInput: 1.00,
  cacheWrite: 12.50,
  output: 50.00,
});

function buildDynamicSelectorFallbackPricing() {
  const pricing = { ...DYNAMIC_SELECTOR_PRICING_CEILING };
  function include(field, rate) {
    if (rate == null || rate.unavailable) return;
    if (exact.compare(exact.decimal(rate), exact.decimal(pricing[field])) > 0) {
      pricing[field] = rate;
    }
  }

  // Bound every tier independently of which model or tariff is active at startup.
  for (const catalogPricing of Object.values(pricingByModel)) {
    for (const field of Object.keys(pricing)) {
      include(field, catalogPricing[field]);
      include(field, catalogPricing.longContext?.[field]);
      for (const tariff of catalogPricing.tariffs || []) {
        include(field, tariff.components[field]?.price);
      }
    }
  }
  return Object.freeze(pricing);
}

const DYNAMIC_SELECTOR_FALLBACK_PRICING = buildDynamicSelectorFallbackPricing();

// Kept separate from the generic unknown-model fallback because a dynamic
// selector is an explicit provider-supported request, not an unknown model.
const DYNAMIC_SELECTOR_FALLBACK_PRICING_SOURCE = 'dynamic_selector_fallback';

function getDynamicSelectorDescriptor(model, provider = undefined) {
  if (typeof model !== 'string') return null;
  if (provider !== PROVIDER_COPILOT) return null;
  if (model.toLowerCase() !== 'auto') return null;
  return { name: 'copilot:auto' };
}

function isRecognizedDynamicSelector(model, provider = undefined) {
  return !!getDynamicSelectorDescriptor(model, provider);
}

module.exports = {
  SYSTEM_ONE_PRICING,
  BUILTIN_FALLBACK_PRICING,
  DYNAMIC_SELECTOR_FALLBACK_PRICING,
  DYNAMIC_SELECTOR_FALLBACK_PRICING_SOURCE,
  getDynamicSelectorDescriptor,
  isRecognizedDynamicSelector,
};
