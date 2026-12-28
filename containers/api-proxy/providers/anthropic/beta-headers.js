'use strict';

const OAUTH_API_BETA = 'oauth-2025-04-20';

function mergeAnthropicBetas(...values) {
  const merged = [];
  const seen = new Set();
  for (const value of values) {
    const normalized = Array.isArray(value) ? value.join(',') : value;
    if (!normalized) continue;
    for (const beta of normalized.split(',').map(item => item.trim()).filter(Boolean)) {
      if (!seen.has(beta)) {
        seen.add(beta);
        merged.push(beta);
      }
    }
  }
  return merged.join(',');
}

module.exports = { OAUTH_API_BETA, mergeAnthropicBetas };
