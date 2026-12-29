'use strict';

const { logRequest, sanitizeForLog } = require('../../logging');

const PRICING_REPORT_URL = 'https://github.com/github/gh-aw-firewall/issues/new?template=pricing.yml';

function createPricingWarnings({ getState }) {
  function warnUnsupportedEndpointPricing(provider, endpoint, state = getState()) {
    const key = `${provider}:${endpoint}:unpriced`;
    if (state.warnedUnknownModels.has(key)) return;
    logRequest('warn', 'unsupported_endpoint_ai_credits_pricing', {
      provider, endpoint,
      reason: 'no_supported_scoped_tariff',
      message: 'Decision endpoint pricing is unknown; ordinary model tariffs and fallback estimates are not applicable. ' +
        'Unpriced usage is excluded from AI-credit totals and budget enforcement may undercount spending.',
    });
    state.warnedUnknownModels.add(key);
  }

  function warnSelectedModelPricing(model, provider, result, state = getState()) {
    if (!result?.estimate) return warnMissingModelPricing(model, state);
    const estimate = result.estimate;
    const key = `${provider}:${model}:${estimate.basis}`;
    if (state.warnedUnknownModels.has(key)) return;
    logRequest('warn', 'estimated_model_ai_credits_pricing', {
      provider: sanitizeForLog(provider), basis: estimate.basis,
      ...(estimate.family ? { family: sanitizeForLog(estimate.family).slice(0, 120) } : {}),
      donor_count: estimate.donorCount, component_donors: estimate.componentDonors,
      sources: estimate.sources,
      report_url: PRICING_REPORT_URL,
      message: 'Model pricing is unavailable; using a same-backend per-component median accounting estimate. ' +
        'Estimated usage counts toward AI-credit totals and budgets; this is not verified provider billing.',
    });
    state.warnedUnknownModels.add(key);
  }

  function warnMissingModelPricing(model, state = getState()) {
    if (state.warnedUnknownModels.has(model)) return;
    logRequest('warn', 'unknown_model_ai_credits_pricing', {
      modelProvided: Boolean(model),
      report_url: PRICING_REPORT_URL,
      message: 'Neither model-specific pricing nor defaultAiCreditsPricing is available. ' +
        'Unpriced usage is excluded from AI-credit totals and budget enforcement may undercount spending.',
    });
    state.warnedUnknownModels.add(model);
  }

  return { warnUnsupportedEndpointPricing, warnSelectedModelPricing, warnMissingModelPricing };
}

module.exports = { createPricingWarnings };
