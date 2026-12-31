'use strict';

const { PROVIDER_ANTHROPIC, PROVIDER_COPILOT } = require('../../provider-names');

function getAccountingTokens(usage, provider) {
  for (const field of ['input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens']) {
    const value = usage[field];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new Error('pricing_invalid_token_count');
    }
  }
  const reportedInput = usage.input_tokens || 0;
  const cacheReadTokens = usage.cache_read_tokens || 0;
  const cacheWriteTokens = usage.cache_write_tokens || 0;

  // Anthropic and precise copilot_usage report fresh input separately.
  // OpenAI-style counts include cached tokens, including Copilot's fallback.
  const additiveInput = provider === PROVIDER_ANTHROPIC ||
    (provider === PROVIDER_COPILOT && usage.input_tokens_include_cache !== true);
  const totalInputForTier = additiveInput
    ? reportedInput + cacheReadTokens + cacheWriteTokens
    : reportedInput;
  if (!Number.isSafeInteger(totalInputForTier)) throw new Error('pricing_invalid_token_count');
  const nonCachedInput = additiveInput
    ? reportedInput
    : Math.max(0, reportedInput - cacheReadTokens - cacheWriteTokens);

  return {
    totalInputForTier, nonCachedInput, cacheReadTokens, cacheWriteTokens,
    outputTokens: usage.output_tokens || 0,
    reasoningTokens: usage.reasoning_tokens || 0,
  };
}

module.exports = { getAccountingTokens };
