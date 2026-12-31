'use strict';

const exact = require('../../catalogue-contract/exact-pricing');

// Only priced model requests contribute to the remaining-request estimate.
const RECENT_REQUEST_COST_WINDOW = 10;

function recordAiCredits(state, model, calc, purpose, updateAiCreditSteeringThresholds) {
  const metadata = {
    pricingSource: calc.pricingSource,
    pricingTier: calc.pricingTier,
    pricingCatalogId: calc.pricingCatalogId,
    pricingCatalogVersion: calc.pricingCatalogVersion,
    accountingPolicy: calc.accountingPolicy,
    fallbackPricingUsed: calc.usedFallbackPricing,
    dynamicSelector: calc.dynamicSelector,
  };
  if (!Object.hasOwn(state.byModel, model)) {
    state.byModel[model] = {
      inputCredits: exact.ZERO,
      cachedInputCredits: exact.ZERO,
      cacheWriteCredits: exact.ZERO,
      outputCredits: exact.ZERO,
      totalCredits: exact.ZERO,
      ...metadata,
    };
  }

  const modelBucket = state.byModel[model];
  const totals = {};
  for (const field of ['inputCredits', 'cachedInputCredits', 'cacheWriteCredits', 'outputCredits', 'totalCredits']) {
    totals[field] = exact.add(modelBucket[field], calc[field]);
    exact.number(totals[field]);
  }
  const total = exact.add(state.totalAiCredits, calc.totalCredits);
  exact.number(total);
  Object.assign(modelBucket, totals, metadata, {
    pricingEstimate: calc.pricingEstimate,
    pricingPromotion: calc.pricingPromotion,
  });
  state.totalAiCredits = total;
  if (purpose !== 'routing_classification') {
    state.recentRequestCosts.push(calc.totalCredits);
    if (state.recentRequestCosts.length > RECENT_REQUEST_COST_WINDOW) {
      state.recentRequestCosts.shift();
    }
  }
  updateAiCreditSteeringThresholds();

  process.env.AWF_AI_CREDITS_USED = String(exact.number(state.totalAiCredits));

  return {
    aiCreditsThisResponse: exact.number(calc.totalCredits),
    inputCreditsThisResponse: exact.number(calc.inputCredits),
    cachedInputCreditsThisResponse: exact.number(calc.cachedInputCredits),
    cacheWriteCreditsThisResponse: exact.number(calc.cacheWriteCredits),
    outputCreditsThisResponse: exact.number(calc.outputCredits),
    totalAiCredits: exact.number(state.totalAiCredits),
    pricingSource: calc.pricingSource,
    pricingTier: calc.pricingTier,
    ...(calc.pricingCatalogId ? { pricingCatalogId: calc.pricingCatalogId } : {}),
    ...(calc.pricingCatalogVersion ? { pricingCatalogVersion: calc.pricingCatalogVersion } : {}),
    ...(calc.pricingEstimate ? { pricingEstimate: calc.pricingEstimate } : {}),
    ...(calc.pricingPromotion ? { pricingPromotion: calc.pricingPromotion } : {}),
    accountingPolicy: calc.accountingPolicy,
    fallbackPricingUsed: calc.usedFallbackPricing,
    dynamicSelector: calc.dynamicSelector,
    ...(calc.pricingObservedAt ? { pricingObservedAt: calc.pricingObservedAt } : {}),
    ...(calc.pricingApiVersion ? { pricingApiVersion: calc.pricingApiVersion } : {}),
    ...(calc.pricingDiscountPercent !== undefined
      ? { pricingDiscountPercent: calc.pricingDiscountPercent }
      : {}),
  };
}

module.exports = { recordAiCredits };
