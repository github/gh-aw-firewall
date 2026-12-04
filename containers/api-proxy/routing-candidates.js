'use strict';

const { isModelPermittedByPolicy } = require('./guards/model-policy-guard');
const { getRetiredModelBlockState } = require('./guards/retired-model-guard');
const { stripRedundantProviderPrefix } = require('./model-utils');
const { createRoutingError } = require('./routing-errors');
const { isModelEligible } = require('./model-eligibility');
const { getModelReasoning, pinModelReasoning, assessReasoningEffort } = require('./model-reasoning');
const { isAutomaticModelEligible } = require('./automatic-model-eligibility');
const { lookupExactModelEndpoints } = require('./model-api-mapping');
const { hasLiveEndpointMetadata, recognizeAgentEndpointProtocol } = require('./routing-catalogue');

const PROVIDERS = Object.freeze({
  copilot: Object.freeze({ canonical: 'github-copilot', alias: 'copilot' }),
  openai: Object.freeze({ canonical: 'openai', alias: 'openai' }),
  anthropic: Object.freeze({ canonical: 'anthropic', alias: 'anthropic' }),
});
const SELECTOR_PROVIDERS = Object.freeze({
  ...PROVIDERS,
  gemini: Object.freeze({ canonical: 'gemini', alias: 'gemini' }),
});

const ROUTING_ENDPOINT_PROTOCOLS = Object.freeze({
  '/responses': 'responses',
  '/chat/completions': 'chat-completions',
  '/v1/messages': 'messages',
});
const SELECTOR_ENDPOINT_PROTOCOLS = Object.freeze({
  ...ROUTING_ENDPOINT_PROTOCOLS,
  '/v1beta/models/:generateContent': 'generate-content',
});
const ROUTING_ENDPOINT_VALUES = Object.freeze(Object.keys(ROUTING_ENDPOINT_PROTOCOLS));
const SELECTOR_ENDPOINT_VALUES = Object.freeze(Object.keys(SELECTOR_ENDPOINT_PROTOCOLS));
const ALL_ROUTING_PROTOCOLS = new Set(Object.values(SELECTOR_ENDPOINT_PROTOCOLS));

const ROUTING_SUPPORTED_EFFORTS = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function normalizeUniqueEnumList(value, name, allowedValues) {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0) {
    throw createRoutingError('routing_configuration_error', `${name} must be a non-empty array`);
  }
  const allowed = new Set(allowedValues);
  const seen = new Set();
  const normalized = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string' || !allowed.has(entry)) {
      throw createRoutingError(
        'routing_configuration_error',
        `${name}[${index}] must be one of: ${allowedValues.join(', ')}`,
      );
    }
    if (seen.has(entry)) {
      throw createRoutingError('routing_configuration_error', `${name} must not contain duplicates`);
    }
    seen.add(entry);
    normalized.push(entry);
  }
  return Object.freeze(normalized);
}

function normalizeRoutingEndpoints(value, name = 'routing.endpoints', { allowSelectorEndpoints = false } = {}) {
  return normalizeUniqueEnumList(
    value,
    name,
    allowSelectorEndpoints ? SELECTOR_ENDPOINT_VALUES : ROUTING_ENDPOINT_VALUES,
  );
}

function normalizeRoutingSupportedEfforts(value, name = 'routing.supportedEfforts', { allowEmpty = false } = {}) {
  if (allowEmpty && value === null) return null;
  if (allowEmpty && Array.isArray(value) && value.length === 0) {
    return Object.freeze([]);
  }
  return normalizeUniqueEnumList(value, name, ROUTING_SUPPORTED_EFFORTS);
}

function normalizeRoutingEffortOverride(value, name = 'effort_override') {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !ROUTING_SUPPORTED_EFFORTS.includes(value)) {
    throw createRoutingError(
      'routing_configuration_error',
      `${name} must be one of: ${ROUTING_SUPPORTED_EFFORTS.join(', ')}`,
    );
  }
  return value;
}

function normalizeRoutingAllowNoEffort(value, name = 'routing.allowNoEffort') {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') {
    throw createRoutingError('routing_configuration_error', `${name} must be a boolean`);
  }
  return value;
}

function endpointsToProtocols(endpoints) {
  if (!endpoints) return null;
  return new Set(endpoints.map(endpoint => SELECTOR_ENDPOINT_PROTOCOLS[endpoint]));
}

function normalizePolicyList(value, name) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw createRoutingError('routing_configuration_error', `${name} must be an array or null`);
  }
  if (value.length === 0) return null;
  return value.map((pattern, index) => {
    if (typeof pattern !== 'string' || !pattern.trim()) {
      throw createRoutingError('routing_configuration_error', `${name}[${index}] must be a nonblank string`);
    }
    if (pattern.includes('${{')) {
      throw createRoutingError('routing_configuration_error', `${name}[${index}] must be a literal model pattern`);
    }
    return pattern.trim();
  });
}

function protocolFor(provider, effort, protocols, allowedProtocols = null) {
  const available = allowedProtocols
    ? protocols.filter(protocol => allowedProtocols.has(protocol))
    : protocols;
  if (provider === 'anthropic' && (!allowedProtocols || allowedProtocols.has('messages'))) {
    return available.includes('messages') ? 'messages' : null;
  }
  if (provider === 'gemini' && (!allowedProtocols || allowedProtocols.has('generate-content'))) {
    return available.includes('generate-content') ? 'generate-content' : null;
  }
  if (effort === undefined) {
    if (!allowedProtocols) {
      return available.includes('chat-completions') ? 'chat-completions' : null;
    }
    if (available.includes('chat-completions')) return 'chat-completions';
    if (available.includes('responses')) return 'responses';
    if (available.includes('messages')) return 'messages';
    return null;
  }
  if (available.includes('responses')) return 'responses';
  if (available.includes('chat-completions')) return 'chat-completions';
  if (available.includes('messages')) return 'messages';
  return null;
}

function getModelRoutingChoices(providerModel, provider, allowedProtocols = null, constraints = {}) {
  if (
    providerModel.familyPatternEndpointsOnly === true ||
    providerModel.automaticSelectionEligible === false ||
    !isAutomaticModelEligible(providerModel)
  ) return [];
  if (!Array.isArray(providerModel.protocols)) return [];
  const {
    allowedEfforts = null,
    allowNoEffort = true,
    effortOverride = null,
    modelOnly = false,
    allowUnknownNoEffort = false,
    requiresTools = false,
  } = constraints;
  let candidateProtocols = providerModel.protocols;
  if ((provider === 'openai' || provider === 'anthropic' || provider === 'gemini') && !hasLiveEndpointMetadata(providerModel)) {
    const exact = lookupExactModelEndpoints(providerModel.id, provider);
    if (!exact) return [];
    const exactProtocols = new Set(
      exact.protocols
        .filter(item => item?.support?.state === 'supported' &&
          (!requiresTools || item?.features?.tool_calls?.state === 'supported'))
        .map(item => recognizeAgentEndpointProtocol(item.protocol))
        .filter(Boolean),
    );
    candidateProtocols = candidateProtocols.filter(protocol => exactProtocols.has(protocol));
  }
  if (candidateProtocols.length === 0) return [];

  const decision = getModelReasoning(providerModel, provider);

  if (modelOnly) {
    // A model-only pick is advisory; it does not certify that upstream accepts omitted effort.
    if (!allowNoEffort || effortOverride !== null || decision.mode === 'required') return [];
    const protocol = protocolFor(provider, undefined, candidateProtocols, allowedProtocols || ALL_ROUTING_PROTOCOLS);
    return protocol ? [{ effort: undefined, protocol }] : [];
  }

  const admitChoice = (effort, protocolFilter = allowedProtocols) => {
    if (!assessReasoningEffort(decision, effort, { automatic: true }).admitted) return null;
    const protocol = protocolFor(provider, effort, candidateProtocols, protocolFilter);
    return protocol && candidateProtocols.includes(protocol) ? { effort, protocol } : null;
  };

  if (effortOverride !== null && effortOverride !== undefined) {
    if (allowedEfforts && !allowedEfforts.has(effortOverride)) return [];
    const choice = admitChoice(effortOverride);
    return choice ? [choice] : [];
  }

  if (decision.support === 'unsupported') {
    if (!allowNoEffort) return [];
    const choice = admitChoice(undefined);
    return choice ? [choice] : [];
  }

  const effortChoices = decision.selectableEfforts.flatMap(effort => {
    if (allowedEfforts && !allowedEfforts.has(effort)) return [];
    const choice = admitChoice(effort);
    return choice ? [choice] : [];
  });
  if (effortChoices.length > 0) return effortChoices;

  if (allowNoEffort && decision.support === 'supported' && decision.mode === 'optional') {
    // When endpoints are omitted, an optional-effort model with no effort overlap
    // can run on any of its supported protocols (preserving chat-completions > responses > messages).
    const omitted = admitChoice(undefined, allowedProtocols || ALL_ROUTING_PROTOCOLS);
    return omitted ? [omitted] : [];
  }
  if (
    allowUnknownNoEffort &&
    allowNoEffort &&
    hasLiveEndpointMetadata(providerModel) &&
    (
      decision.support === 'absent' ||
      (
        decision.support === 'unknown' &&
        Array.isArray(decision.observations) &&
        decision.observations.length > 0 &&
        decision.observations.every(obs => obs.provenance?.field === 'capabilities.supports')
      )
    )
  ) {
    // Deployment-local custom hosts and live records without reasoning-effort
    // metadata can still satisfy plain effort-free proxy auto selection.
    const protocol = protocolFor(provider, undefined, candidateProtocols, allowedProtocols || ALL_ROUTING_PROTOCOLS);
    return protocol && candidateProtocols.includes(protocol) ? [{ effort: undefined, protocol }] : [];
  }
  return [];
}

function indexModels(models, path, getIdentity) {
  if (!Array.isArray(models)) {
    throw createRoutingError('routing_configuration_error', `${path} must be an array`);
  }
  const indexed = new Map();
  for (const [index, model] of models.entries()) {
    if (!model || typeof model !== 'object' || Array.isArray(model)) {
      throw createRoutingError('routing_configuration_error', `${path}[${index}] must be an object`);
    }
    const identity = getIdentity(model);
    if (typeof identity !== 'string' || !identity.trim()) {
      throw createRoutingError('routing_configuration_error', `${path}[${index}] has no model identity`);
    }
    const key = identity.toLowerCase();
    if (!indexed.has(key)) indexed.set(key, model);
  }
  return indexed;
}

function makePairKey(model, effort) {
  return `${model.toLowerCase()}\u0000${effort === undefined ? '' : effort}`;
}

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
