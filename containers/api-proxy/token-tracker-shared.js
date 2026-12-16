'use strict';

/**
 * Warn when observed streaming cache-read tokens don't match the final rollup.
 * This indicates the provider's final usage object dropped cache_read_tokens
 * that were present in incremental streaming deltas.
 */
function warnCacheReadRollupMismatch({ logRequest, diag, requestId, provider, model, observedCacheReadTokens, normalizedCacheReadTokens, streaming, transport }) {
  if (observedCacheReadTokens > 0 && normalizedCacheReadTokens === 0) {
    const context = {
      request_id: requestId,
      provider,
      model: model || 'unknown',
      observed_cache_read_tokens: observedCacheReadTokens,
      rolled_up_cache_read_tokens: normalizedCacheReadTokens,
      streaming,
      ...(transport ? { transport } : {}),
    };
    logRequest('warn', 'token_cache_read_rollup_mismatch', context);
    diag('CACHE_READ_ROLLUP_MISMATCH', context);
    return true;
  }
  return false;
}

/**
 * Merge AI-credit budget result fields
 * onto a token usage log record.
 */
function mergeBudgetFields(record, budgetResult, canEstimate) {
  if (!budgetResult) return;
  if (canEstimate && budgetResult.baseline_ai_credits != null) {
    record.baseline_model = budgetResult.baseline_model;
    record.baseline_ai_credits = budgetResult.baseline_ai_credits;
  }
  if (budgetResult.ai_credits_this_response != null) {
    record.ai_credits_this_response = budgetResult.ai_credits_this_response;
  }
  if (budgetResult.ai_credits_total != null) {
    record.ai_credits_total = budgetResult.ai_credits_total;
  }
  for (const field of [
    'ai_credits_pricing_source',
    'ai_credits_pricing_tier',
    'ai_credits_pricing_catalog_id',
    'ai_credits_pricing_catalog_version',
    'ai_credits_pricing_estimate',
    'ai_credits_accounting_policy',
    'ai_credits_fallback_pricing_used',
    'ai_credits_dynamic_selector',
    'ai_credits_pricing_observed_at',
    'ai_credits_pricing_api_version',
    'ai_credits_pricing_discount_percent',
    'ai_credits_pricing_promotion',
  ]) {
    if (budgetResult[field] != null) record[field] = budgetResult[field];
  }
}

module.exports = {
  warnCacheReadRollupMismatch,
  mergeBudgetFields,
};
