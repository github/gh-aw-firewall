'use strict';

const { logRequest, sanitizeForLog } = require('../../logging');
const exact = require('../../catalogue-contract/exact-pricing');
const { getAccountingTokens } = require('./accounting-tokens');
const { calculateCharges } = require('./accounting-charges');
const { recordAiCredits } = require('./accounting-ledger');

function createAiCreditsAccounting({
  getState, getAiCreditsConfig, resolveModelPricing, getDynamicSelectorDescriptor,
  throwAccountingFailure, updateAiCreditSteeringThresholds,
}) {
  function calculateAiCredits(normalizedUsage, model, state = getState(), provider = undefined, options = {}) {
    const tokens = getAccountingTokens(normalizedUsage, provider);
    const pricingResolution = resolveModelPricing(model, state, provider, tokens.totalInputForTier, options);
    if (!pricingResolution) return null;
    if (options.verifiedOnly) {
      // A verified no-separate-charge rate is present, unlike an unavailable rate.
      const missing = field => !Object.hasOwn(pricingResolution.pricing, field) ||
        pricingResolution.componentSources[field]?.unavailable;
      if (pricingResolution.estimate || (tokens.cacheReadTokens > 0 && missing('cachedInput')) ||
          (tokens.cacheWriteTokens > 0 && missing('cacheWrite'))) return null;
    }
    if (!options.quiet && options.catalogue &&
        ['curated', 'models.dev'].includes(pricingResolution.source)) {
      logRequest('info', 'central_feed_pricing_fallback', {
        provider, model: sanitizeForLog(model), revision: options.catalogue.revision,
        reason: 'no_fresh_supported_scoped_tariff', fallback_source: pricingResolution.source,
      });
    }
    const dynamicSelector = getDynamicSelectorDescriptor(model, provider);
    return calculateCharges(tokens, pricingResolution, model, dynamicSelector, options.verifiedOnly);
  }

  function estimateBaselineCredits(usage, model, provider, options) {
    try {
      const calc = calculateAiCredits(usage, model, getState(), provider, {
        ...options, quiet: true, verifiedOnly: true, allowMedianEstimate: false,
      });
      if (!calc || calc.usedFallbackPricing) return null;
      return exact.number(calc.totalCredits);
    } catch {
      // A comparison must never latch an accounting failure or lose the actual charge.
      logRequest('warn', 'baseline_pricing_unavailable', { provider, reason: 'calculation_failed' });
      return null;
    }
  }

  function applyAiCreditsUsage(normalizedUsage, model, provider = undefined, options = {}) {
    try {
      if (!normalizedUsage) return null;
      getAiCreditsConfig();
      const safeModel = model || 'unknown';
      const state = getState();
      const calc = calculateAiCredits(normalizedUsage, safeModel, state, provider, options);
      if (!calc) return null;
      return recordAiCredits(state, safeModel, calc, options.purpose, updateAiCreditSteeringThresholds);
    } catch (error) {
      throwAccountingFailure(error);
    }
  }

  return { calculateAiCredits, applyAiCreditsUsage, estimateBaselineCredits };
}

module.exports = { createAiCreditsAccounting };
