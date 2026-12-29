'use strict';

const { isModelPermittedByPolicy } = require('./guards/model-policy-guard');
const { getRetiredModelBlockState } = require('./guards/retired-model-guard');
const { stripRedundantProviderPrefix } = require('./model-utils');
const { createRoutingError } = require('./routing-errors');
const { isModelEligible } = require('./model-eligibility');
const { getModelReasoning, pinModelReasoning } = require('./model-reasoning');
const {
  PROVIDERS,
  SELECTOR_PROVIDERS,
  ROUTING_ENDPOINT_PROTOCOLS,
  SELECTOR_ENDPOINT_PROTOCOLS,
  ROUTING_SUPPORTED_EFFORTS,
} = require('./routing-constants');
const {
  endpointsToProtocols,
  normalizePolicyList,
  normalizeRoutingAllowNoEffort,
  normalizeRoutingEffortOverride,
  normalizeRoutingEndpoints,
  normalizeRoutingSupportedEfforts,
} = require('./routing-config-normalizers');
const { getModelRoutingChoices, indexModels, makePairKey } = require('./routing-choices');

const PILOT_TOP_K = 3;
const MAX_TOP_K = 32;

function assertValidTopK(topK) {
  if (!Number.isInteger(topK) || topK < 1 || topK > MAX_TOP_K) {
    throw createRoutingError('routing_configuration_error', `routing.topK must be an integer from 1 to ${MAX_TOP_K}`);
  }
}

// Shortlist only: costs, incumbents and probes still refer to exact choices in eligibleRank.
function shortlistPrimaryOptions(eligibleRank, topK = PILOT_TOP_K) {
  assertValidTopK(topK);
  const seenBases = new Set();
  const options = [];
  for (const choice of eligibleRank) {
    const base = choice.model.toLowerCase();
    if (seenBases.has(base)) continue;
    seenBases.add(base);
    options.push(choice);
    if (options.length === topK) break;
  }
  return Object.freeze(options);
}

/**
 * The pair name gh-aw's routing history uses (contract 1 of gh-aw adaptive routing):
 * `<provider>/<wire model>@<effort>`, with Copilot written `github-copilot` and `none` when
 * the route has no effort.
 */
function routingPairName(mapping) {
  const provider = Object.hasOwn(PROVIDERS, mapping.provider) ? PROVIDERS[mapping.provider].canonical : mapping.provider;
  return `${provider}/${mapping.wireModel}@${mapping.effort ?? 'none'}`;
}

// Only consume the rank accepted by validateRouteResponse, never the (potentially
// larger) catalogue or offered pool. Resolve IDs to the immutable offered choices.
function resolvePrimaryRank(rankedChoices, pool) {
  const seen = new Set();
  return Object.freeze(rankedChoices.map(({ id }) => {
    const choice = pool.byId[id].choice;
    const key = makePairKey(choice.model, choice.effort);
    if (seen.has(key)) {
      throw createRoutingError('routing_contract_error', 'The router route response returned a duplicate model and effort');
    }
    seen.add(key);
    return choice;
  }));
}

function buildRoutingCandidates({
  catalogue,
  policy = {},
  candidateModels,
  endpoints,
  supportedEfforts,
  allowNoEffort,
  effortOverride,
  allowEmptySupportedEfforts = false,
  allowUnknownNoEffort = false,
  allowSelectorEndpoints = false,
  requiresTools = false,
  eligibilityRequest = {},
}) {
  const provider = catalogue?.provider;
  const allowedProviders = allowSelectorEndpoints ? SELECTOR_PROVIDERS : PROVIDERS;
  const providerInfo = Object.hasOwn(allowedProviders, provider)
    ? allowedProviders[provider]
    : (allowUnknownNoEffort && typeof provider === 'string' && provider
      ? { canonical: provider, alias: provider }
      : null);
  if (!catalogue || !providerInfo || catalogue.configured !== true) {
    throw createRoutingError('provider_unavailable', 'The selected provider is not configured');
  }
  if (catalogue.discovery !== 'complete' || !Array.isArray(catalogue.models) || catalogue.models.length === 0) {
    if (catalogue.authRejection) {
      throw createRoutingError('provider_auth_failed', `Authentication failed for the selected provider: ${catalogue.authRejection}`);
    }
    throw createRoutingError('provider_unavailable', 'The selected provider model catalogue is unavailable');
  }

  const allowedModels = normalizePolicyList(policy.allowedModels, 'allowedModels');
  const disallowedModels = normalizePolicyList(policy.disallowedModels, 'disallowedModels');
  const routingCandidates = normalizePolicyList(candidateModels, 'routing.candidateModels');
  const allowedProtocols = endpointsToProtocols(
    normalizeRoutingEndpoints(endpoints, 'routing.endpoints', { allowSelectorEndpoints }),
  );
  const normalizedSupportedEfforts = normalizeRoutingSupportedEfforts(
    supportedEfforts,
    'routing.supportedEfforts',
    { allowEmpty: allowEmptySupportedEfforts },
  );
  const allowedEfforts = normalizedSupportedEfforts ? new Set(normalizedSupportedEfforts) : null;
  const normalizedAllowNoEffort = normalizeRoutingAllowNoEffort(allowNoEffort, 'routing.allowNoEffort');
  const normalizedEffortOverride = normalizeRoutingEffortOverride(effortOverride, 'effort_override');
  const providerModels = indexModels(catalogue.models, 'catalogue.models', model => model.id);
  const policyModels = new Map(
    [...providerModels].filter(([, model]) =>
      !getRetiredModelBlockState(
        stripRedundantProviderPrefix(model.id, providerInfo.canonical),
        provider,
        { inputMode: 'native' },
      ) &&
      isModelPermittedByPolicy(model.id, allowedModels, disallowedModels, providerInfo.alias)),
  );
  if (policyModels.size === 0) {
    throw createRoutingError('model_policy_violation', 'The model policy excludes every available model');
  }
  const permittedModels = routingCandidates
    ? new Map([...policyModels].filter(([, model]) =>
      isModelPermittedByPolicy(model.id, routingCandidates, null, providerInfo.alias)))
    : policyModels;
  if (permittedModels.size === 0) {
    throw createRoutingError('no_route', 'No available model matches routing.candidateModels');
  }

  const constraints = {
    allowedEfforts,
    allowNoEffort: normalizedAllowNoEffort,
    effortOverride: normalizedEffortOverride,
    modelOnly: allowEmptySupportedEfforts && supportedEfforts === null,
    allowUnknownNoEffort,
    requiresTools,
  };
  const pairs = [];
  for (const providerModel of permittedModels.values()) {
    const nativeName = stripRedundantProviderPrefix(providerModel.id, providerInfo.canonical);
    if (!isModelEligible(nativeName, provider, eligibilityRequest, { inputMode: 'native' })) continue;
    for (const { effort, protocol } of getModelRoutingChoices(providerModel, provider, allowedProtocols, constraints)) {
      pairs.push({
        model: `${providerInfo.canonical}/${nativeName}`,
        effort,
        providerModel,
        protocol,
        provider,
      });
    }
  }

  pairs.sort((left, right) => {
    const leftKey = makePairKey(left.model, left.effort);
    const rightKey = makePairKey(right.model, right.effort);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  if (pairs.length === 0) {
    throw createRoutingError('no_route', 'No available model and effort is supported for the selected provider');
  }

  const byId = Object.create(null);
  const choices = pairs.map((pair, index) => {
    const id = `choice-${String(index + 1).padStart(4, '0')}`;
    const choice = Object.freeze({
      id,
      model: pair.model,
      ...(pair.effort === undefined ? {} : { effort: pair.effort }),
    });
    const contextWindow = Number.isInteger(pair.providerModel.contextWindow) && pair.providerModel.contextWindow > 0
      ? pair.providerModel.contextWindow
      : undefined;
    byId[id] = pinModelReasoning(Object.freeze({
      choice,
      provider: pair.provider,
      wireModel: pair.providerModel.id,
      ...(pair.effort === undefined ? {} : { effort: pair.effort }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      protocol: pair.protocol,
    }), getModelReasoning(pair.providerModel, pair.provider));
    return choice;
  });

  return Object.freeze({
    choices: Object.freeze(choices),
    byId: Object.freeze(byId),
  });
}

module.exports = {
  PILOT_TOP_K,
  ROUTING_ENDPOINT_PROTOCOLS,
  SELECTOR_ENDPOINT_PROTOCOLS,
  ROUTING_SUPPORTED_EFFORTS,
  assertValidTopK,
  endpointsToProtocols,
  normalizeRoutingAllowNoEffort,
  normalizeRoutingEffortOverride,
  normalizeRoutingEndpoints,
  normalizeRoutingSupportedEfforts,
  resolvePrimaryRank,
  routingPairName,
  shortlistPrimaryOptions,
  buildRoutingCandidates,
  getModelRoutingChoices,
  normalizePolicyList,
};
