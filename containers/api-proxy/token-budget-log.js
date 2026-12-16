'use strict';

const { applyAiCreditsUsage, estimateBaselineCredits } = require('./guards/ai-credits-guard');
const { applyMaxCacheMissesUsage } = require('./guards/max-cache-misses-guard');

/**
 * Apply the AI-credits usage guard, emit a token_budget_usage
 * log entry when usage is priced (including zero credits), and return the budget fields to be
 * persisted in the token-usage JSONL record.
 *
 * Extracted from the identical `onUsage` callbacks in upstream-response.js and
 * websocket-proxy.js to keep billing-critical logic in one place.
 *
 * @param {{ logRequest: Function, requestId: string, provider: string }} ctx
 * @param {object} normalizedUsage
 * @param {string|undefined} model
 * @returns {object|undefined} Budget fields for JSONL persistence, or undefined if neither guard is active.
 */
function computeTokenBudgetUsage(context, normalizedUsage, model) {
  const { logRequest, requestId, provider, purpose, baseline } = context;
  const options = Object.hasOwn(context, 'catalogue') ? { catalogue: context.catalogue } : {};
  if (context.runtimeCatalog) options.runtimeCatalog = context.runtimeCatalog;
  if (context.endpoint) options.endpoint = context.endpoint;
  if (context.upstreamPath) options.upstreamPath = context.upstreamPath;
  if (context.githubCopilotBackend !== undefined) options.githubCopilotBackend = context.githubCopilotBackend;
  if (purpose) options.purpose = purpose;
  const compare = baseline && baseline.provider === provider && purpose !== 'routing_classification';
  if (compare) {
    // Both calculations must see the same side of a promotion boundary.
    const now = Date.now();
    options.now = () => now;
  }
  const aiCreditsUsage = applyAiCreditsUsage(normalizedUsage, model, provider, options);
  if (purpose !== 'routing_classification') applyMaxCacheMissesUsage(normalizedUsage);
  if (aiCreditsUsage) {
    logRequest('info', 'token_budget_usage', {
      request_id: requestId,
      provider,
      model: model || 'unknown',
      ai_credits_this_response: aiCreditsUsage.aiCreditsThisResponse,
      ai_credits_total: aiCreditsUsage.totalAiCredits,
      pricing_source: aiCreditsUsage.pricingSource,
      pricing_tier: aiCreditsUsage.pricingTier,
      ...(aiCreditsUsage.pricingEstimate ? { pricing_estimate: aiCreditsUsage.pricingEstimate } : {}),
      ...(aiCreditsUsage.pricingCatalogId ? { pricing_catalog_id: aiCreditsUsage.pricingCatalogId } : {}),
      ...(aiCreditsUsage.pricingCatalogVersion
        ? { pricing_catalog_version: aiCreditsUsage.pricingCatalogVersion }
        : {}),
      ...(aiCreditsUsage.pricingDiscountPercent !== undefined
        ? { pricing_discount_percent: aiCreditsUsage.pricingDiscountPercent }
        : {}),
      ...(aiCreditsUsage.pricingPromotion ? { pricing_promotion: aiCreditsUsage.pricingPromotion } : {}),
      accounting_policy: aiCreditsUsage.accountingPolicy,
      fallback_pricing_used: aiCreditsUsage.fallbackPricingUsed,
      dynamic_selector: aiCreditsUsage.dynamicSelector,
      ...(purpose ? { purpose } : {}),
    });
  }
  const budgetFields = {};
  if (aiCreditsUsage) {
    budgetFields.ai_credits_this_response = aiCreditsUsage.aiCreditsThisResponse;
    budgetFields.ai_credits_total = aiCreditsUsage.totalAiCredits;
    budgetFields.ai_credits_pricing_source = aiCreditsUsage.pricingSource;
    budgetFields.ai_credits_pricing_tier = aiCreditsUsage.pricingTier;
    if (aiCreditsUsage.pricingEstimate) {
      budgetFields.ai_credits_pricing_estimate = aiCreditsUsage.pricingEstimate;
    }
    if (aiCreditsUsage.pricingCatalogId) {
      budgetFields.ai_credits_pricing_catalog_id = aiCreditsUsage.pricingCatalogId;
    }
    if (aiCreditsUsage.pricingCatalogVersion) {
      budgetFields.ai_credits_pricing_catalog_version = aiCreditsUsage.pricingCatalogVersion;
    }
    budgetFields.ai_credits_accounting_policy = aiCreditsUsage.accountingPolicy;
    budgetFields.ai_credits_fallback_pricing_used = aiCreditsUsage.fallbackPricingUsed;
    budgetFields.ai_credits_dynamic_selector = aiCreditsUsage.dynamicSelector;
    if (aiCreditsUsage.pricingObservedAt) {
      budgetFields.ai_credits_pricing_observed_at = aiCreditsUsage.pricingObservedAt;
    }
    if (aiCreditsUsage.pricingApiVersion) {
      budgetFields.ai_credits_pricing_api_version = aiCreditsUsage.pricingApiVersion;
    }
    if (aiCreditsUsage.pricingDiscountPercent !== undefined) {
      budgetFields.ai_credits_pricing_discount_percent = aiCreditsUsage.pricingDiscountPercent;
    }
    if (aiCreditsUsage.pricingPromotion) {
      budgetFields.ai_credits_pricing_promotion = aiCreditsUsage.pricingPromotion;
    }
  }
  if (compare) {
    const credits = estimateBaselineCredits(normalizedUsage, baseline.model, provider, options);
    if (credits !== null) {
      budgetFields.baseline_model = baseline.model;
      budgetFields.baseline_ai_credits = credits;
    }
  }
  return Object.keys(budgetFields).length > 0 ? budgetFields : undefined;
}

module.exports = { computeTokenBudgetUsage };
