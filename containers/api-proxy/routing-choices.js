'use strict';

const { createRoutingError } = require('./routing-errors');
const { getModelReasoning, assessReasoningEffort } = require('./model-reasoning');
const { isAutomaticModelEligible } = require('./automatic-model-eligibility');
const { lookupExactModelEndpoints } = require('./model-api-mapping');
const { hasLiveEndpointMetadata, recognizeAgentEndpointProtocol } = require('./routing-catalogue');
const { SELECTOR_ENDPOINT_PROTOCOLS } = require('./routing-constants');

const ALL_ROUTING_PROTOCOLS = new Set(Object.values(SELECTOR_ENDPOINT_PROTOCOLS));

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

module.exports = { getModelRoutingChoices, indexModels, makePairKey };
