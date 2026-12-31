'use strict';

const exact = require('../../catalogue-contract/exact-pricing');
const { getAccountingPromotion } = require('./accounting-promotion');

const TOKENS_PER_MILLION = 1_000_000;
const DOLLARS_PER_CREDIT = 0.01;
const CREDIT_DENOMINATOR = TOKENS_PER_MILLION * DOLLARS_PER_CREDIT;

function calculateCharges(tokens, pricingResolution, model, dynamicSelector, verifiedOnly) {
  const { pricing } = pricingResolution;
  const { discountedComponents, discountFactor, pricingPromotion } = getAccountingPromotion(pricingResolution);
  const charge = (count, field) => {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('pricing_invalid_token_count');
    if (verifiedOnly && count === 0) return exact.ZERO;
    const price = exact.rate(pricing, field);
    if (price === null) return exact.ZERO;
    const credits = exact.divide(exact.multiply(exact.decimal(count), price), exact.decimal(CREDIT_DENOMINATOR));
    return discountedComponents.includes(field) ? exact.multiply(credits, discountFactor) : credits;
  };
  const inputCredits = charge(tokens.nonCachedInput, 'input');
  const cachedInputCredits = charge(tokens.cacheReadTokens, 'cachedInput');
  const cacheWriteCredits = charge(tokens.cacheWriteTokens, 'cacheWrite');
  const reasoningTokens = Math.min(tokens.reasoningTokens, tokens.outputTokens);
  const reasoningCredits = charge(reasoningTokens, pricing.reasoning === undefined ? 'output' : 'reasoning');
  const outputCredits = exact.add(charge(tokens.outputTokens - reasoningTokens, 'output'), reasoningCredits);
  const totalCredits = [inputCredits, cachedInputCredits, cacheWriteCredits, outputCredits]
    .reduce(exact.add, exact.ZERO);

  return {
    inputCredits,
    cachedInputCredits,
    cacheWriteCredits,
    outputCredits,
    totalCredits,
    pricingSource: pricingResolution.source,
    pricingTier: pricingResolution.tier,
    pricingObservedAt: pricingResolution.observedAt,
    pricingApiVersion: pricingResolution.apiVersion,
    pricingDiscountPercent: pricingResolution.promotion?.discountPercent,
    pricingPromotion,
    pricingCatalogId: pricingResolution.pricingCatalogId,
    pricingCatalogVersion: pricingResolution.pricingCatalogVersion,
    pricingEstimate: pricingResolution.estimate,
    accountingPolicy: pricingResolution.accountingPolicy ||
      (dynamicSelector ? 'dynamic_selector_runtime' : model === 'unknown' ? 'unknown_model_fallback' : 'concrete_model'),
    usedFallbackPricing: pricingResolution.usedFallbackPricing === true ||
      pricingResolution.source === 'configured_default' ||
      pricingResolution.source === 'builtin_fallback' ||
      pricingResolution.source === 'dynamic_selector_fallback',
    dynamicSelector: pricingResolution.dynamicSelector || dynamicSelector?.name || null,
  };
}

module.exports = { calculateCharges };
