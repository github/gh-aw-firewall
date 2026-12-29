'use strict';

const { PROVIDER_COPILOT, PROVIDER_OPENAI } = require('../../provider-names');
const { resolveModelIdentity } = require('../../model-identity');
const { lookupExactModelEndpoints } = require('../../model-api-mapping');
const { getDecisionProtocol } = require('../../proxy-utils');

/**
 * Historical compatibility helper; active pricing uses scoped source adapters.
 * Canonicalize a model name by stripping provider prefix and normalizing
 * common deployment suffixes and separators (dash, dot, underscore are all
 * treated as equivalent).
 * E.g. "copilot/claude-sonnet-4.6" → "claude-sonnet-4-6"
 *      "claude_sonnet_4_6"          → "claude-sonnet-4-6"
 *      "gpt-5-codex-mini-alpha-2025-11-07" → "gpt-5-codex-mini"
 */
function canonicalizeModel(model) {
  const bare = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model;
  const parameterIndex = bare.indexOf('?');
  const withoutParameters = parameterIndex === -1 ? bare : bare.slice(0, parameterIndex);
  const withoutDateSuffix = withoutParameters.replace(/(-alpha)?-(\d{4}-\d{2}-\d{2}|\d{8})$/, '');
  return withoutDateSuffix.replace(/[._]/g, '-');
}

function buildPricingResolutionError() {
  return { error: {
    type: 'pricing_resolution_error',
    message: 'AI-credit pricing resolution failed; accounting could not be completed. Restart the proxy after correcting pricing configuration.',
  } };
}

function getPricingEndpoint(model, provider, options, resolvedIdentity) {
  if (options.endpoint || provider !== PROVIDER_COPILOT) return options.endpoint;
  const rawId = resolvedIdentity?.rawId || resolveModelIdentity(model, provider, {
    policy: { providerPrefix: false },
  }).identity?.rawId || model;
  const endpoints = lookupExactModelEndpoints(rawId, provider)?.endpoints;
  return endpoints?.length === 1 ? getDecisionProtocol(endpoints[0]) : undefined;
}

function needsNativeDecisionsTariff(provider, { endpoint, purpose }) {
  return provider === PROVIDER_OPENAI && endpoint === 'decisions' && purpose === 'routing_classification';
}

module.exports = {
  canonicalizeModel,
  buildPricingResolutionError,
  getPricingEndpoint,
  needsNativeDecisionsTariff,
};
