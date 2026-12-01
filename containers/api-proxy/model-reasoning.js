'use strict';

const { resolveReasoning, assessReasoningEffort } = require('./catalogue-contract/reasoning');
const { identity: createIdentity, normalizeId } = require('./catalogue-contract/identity');
const { resolveIdentity } = require('./catalogue-contract/resolution');
const { getModelEligibilityScope } = require('./model-eligibility');
const { lookupModelRoutingMetadata, getModelApiMapping } = require('./model-api-mapping');
const { getRuntimeModels } = require('./runtime-model-catalog');
const { isGithubCopilotCatalogTarget } = require('./providers/copilot-auth');
const naming = require('./model-information.naming.generated.json');

const modelPins = new WeakMap();
const requestPins = new WeakMap();
const NATIVE_PROVIDER_HOSTS = Object.freeze({
  openai: 'api.openai.com',
  anthropic: 'api.anthropic.com',
});
const REASONING_NATIVE_PROVIDER_HOSTS = Object.freeze({
  ...NATIVE_PROVIDER_HOSTS,
  gemini: 'generativelanguage.googleapis.com',
  vertex: 'aiplatform.googleapis.com',
});
const DIRECT_MAINTAINED_EFFORTS = Object.freeze({
  'anthropic/claude-opus-4-7': Object.freeze(['xhigh']),
  'anthropic/claude-opus-4-8': Object.freeze(['xhigh']),
});

function runtimeFact(record, identity, scope) {
  const supports = record.capabilities?.supports;
  let rawEfforts;
  let field;
  let support = 'unknown';
  let mode;
  if (Array.isArray(record.supportedReasoningEfforts)) {
    rawEfforts = record.supportedReasoningEfforts;
    field = 'supportedReasoningEfforts';
  } else if (Array.isArray(supports?.reasoning_effort)) {
    rawEfforts = supports.reasoning_effort;
    field = 'capabilities.supports.reasoning_effort';
  } else if (supports?.reasoningEffort === false) {
    rawEfforts = [];
    field = 'capabilities.supports.reasoningEffort';
  } else if (Object.hasOwn(record, 'supportedReasoningEfforts')) {
    rawEfforts = record.supportedReasoningEfforts;
    field = 'supportedReasoningEfforts';
  } else if (supports && Object.hasOwn(supports, 'reasoning_effort')) {
    rawEfforts = supports.reasoning_effort;
    field = 'capabilities.supports.reasoning_effort';
  } else if (supports && Object.hasOwn(supports, 'reasoningEffort')) {
    field = 'capabilities.supports.reasoningEffort';
  } else if (scope.provider === 'copilot' && supports &&
      typeof supports === 'object' && !Array.isArray(supports)) {
    field = 'capabilities.supports';
    if (scope.channel === 'copilot-api' && scope.deployment === undefined) rawEfforts = [];
  }
  if (!field) return null;
  if (Array.isArray(rawEfforts)) {
    support = rawEfforts.length ? 'supported' : 'unsupported';
    if (!rawEfforts.length) mode = 'forbidden';
  }
  return {
    identity, scope: record.scope || getModelEligibilityScope(identity.provider), active: true, authority: 'provider',
    support, rawEfforts, mode,
    provenance: { authority: 'provider', source: 'provider-model-list', field,
      at: record.observedAt, apiVersion: record.apiVersion },
  };
}

function capturedIdentity(model, scope, identities = []) {
  return resolveIdentity(model, scope, {
    models: [...naming.models, ...identities.map(identity => ({ identity }))],
  }, { caseInsensitive: true, providerPrefix: false });
}

function isNativeTarget(provider, targetHost, targetScheme) {
  if (targetHost === undefined) return true;
  if (targetScheme !== undefined && targetScheme !== 'https') return false;
  let target;
  try {
    target = new URL(`${targetScheme || 'https'}://${targetHost}`);
  } catch {
    return false;
  }
  if (provider === 'copilot') {
    return isGithubCopilotCatalogTarget(`${target.protocol}//${target.host}`);
  }
  const nativeHost = REASONING_NATIVE_PROVIDER_HOSTS[provider];
  return nativeHost
    ? target.hostname.toLowerCase() === nativeHost && (!target.port || target.port === '443')
    : true;
}

function getReasoningScope(provider, targetHost, targetScheme, req = {}) {
  const scope = getModelEligibilityScope(provider, req);
  if (targetHost === undefined || isNativeTarget(provider, targetHost, targetScheme)) return scope;
  let deploymentHost = targetHost.toLowerCase();
  try {
    deploymentHost = new URL(`${targetScheme || 'https'}://${targetHost}`).host.toLowerCase();
  } catch {
    return { ...scope, deployment: `${targetScheme || 'https'}://${deploymentHost}` };
  }
  return {
    ...scope,
    deployment: `${targetScheme || 'https'}://${deploymentHost}`,
  };
}

function addToIndexBucket(map, key, value) {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = [];
    map.set(key, bucket);
  }
  bucket.push(value);
}

function selectUniqueIndexedMatch(matches, rawId, scope) {
  if (!matches || matches.length === 0) return null;
  const distinct = new Map();
  for (const record of matches) {
    distinct.set(record.identity.key, record);
  }
  if (distinct.size > 1) {
    const error = new Error(
      `Ambiguous model identity "${rawId}" for ${scope.provider}/${scope.channel}: ` +
      `${[...distinct.keys()].sort().join(', ')}. Use an exact model ID or disambiguate the reviewed aliases/rules.`,
    );
    error.code = 'ambiguous_model_identity';
    error.statusCode = 400;
    throw error;
  }
  return distinct.values().next().value;
}

function resolveIndexedIdentity(requestedModel, index) {
  const { scope, byRawId, byLowerId, byAliasExact, byAliasLower, byAliasSep } = index;
  const parameterIndex = typeof requestedModel === 'string' ? requestedModel.indexOf('?') : -1;
  const rawId = parameterIndex < 0 ? requestedModel : requestedModel.slice(0, parameterIndex);
  const parameterSuffix = parameterIndex < 0 ? '' : requestedModel.slice(parameterIndex);
  let resolvedIdentity;
  try {
    resolvedIdentity = createIdentity(scope.provider, rawId);
  } catch {
    return {
      requestedModel, identity: null, wireId: requestedModel,
      matchKind: 'unmatched', parameterSuffix: '', model: requestedModel,
    };
  }

  let selected = selectUniqueIndexedMatch(byRawId.get(rawId), rawId, scope);
  let matchKind = selected ? 'exact' : 'unmatched';
  if (!selected) {
    selected = selectUniqueIndexedMatch(byLowerId.get(rawId.toLowerCase()), rawId, scope);
    if (selected) matchKind = 'exact';
  }
  if (!selected) {
    const aliasMatches = [
      ...(byAliasExact.get(rawId) || []),
      ...(byAliasLower.get(rawId.toLowerCase()) || []),
      ...(byAliasSep.get(normalizeId(rawId, { separators: true })) || []),
    ];
    selected = selectUniqueIndexedMatch(aliasMatches, rawId, scope);
    if (selected) matchKind = 'alias';
  }
  if (selected) resolvedIdentity = selected.identity;
  const wireId = selected ? selected.identity.rawId : rawId;
  return {
    requestedModel,
    identity: resolvedIdentity,
    wireId,
    matchKind,
    parameterSuffix,
    model: wireId + parameterSuffix,
    ...(resolvedIdentity.family ? { family: resolvedIdentity.family } : {}),
  };
}

function createModelReasoningIndex(provider, records = [], scope) {
  const normalizedScope = { ...getModelEligibilityScope(provider), ...scope, provider };
  const providerRecords = records.filter(record => !record.provider || record.provider === provider);
  const byRawId = new Map();
  const byLowerId = new Map();
  const byAliasExact = new Map();
  const byAliasLower = new Map();
  const byAliasSep = new Map();

  const indexModelRecord = (record) => {
    if (record.identity.provider !== normalizedScope.provider) return;
    addToIndexBucket(byRawId, record.identity.rawId, record);
    addToIndexBucket(byLowerId, record.identity.rawId.toLowerCase(), record);
    for (const alias of record.identity.aliases || []) {
      if (
        alias.scope.provider !== normalizedScope.provider ||
        alias.scope.channel !== normalizedScope.channel ||
        alias.scope.deployment !== normalizedScope.deployment
      ) continue;
      if (alias.match === 'exact') {
        addToIndexBucket(byAliasExact, alias.id, record);
      } else if (alias.match === 'case-insensitive') {
        addToIndexBucket(byAliasLower, alias.id.toLowerCase(), record);
      } else if (alias.match === 'separators') {
        addToIndexBucket(byAliasSep, normalizeId(alias.id, { separators: true }), record);
      }
    }
  };

  for (const record of naming.models) indexModelRecord(record);
  for (const record of providerRecords) {
    try {
      indexModelRecord({ identity: createIdentity(provider, record.id) });
    } catch {
      // Malformed runtime IDs remain opaque.
    }
  }

  const index = {
    scope: normalizedScope,
    byRawId,
    byLowerId,
    byAliasExact,
    byAliasLower,
    byAliasSep,
    factsByKey: new Map(),
  };

  for (const record of providerRecords) {
    const exact = resolveIndexedIdentity(record.id, index).identity;
    if (!exact) continue;
    const fact = runtimeFact(record, exact, normalizedScope);
    if (!fact) continue;
    addToIndexBucket(index.factsByKey, exact.key, fact);
  }
  return index;
}

function resolveModelReasoning(model, provider, {
  records = getRuntimeModels(provider) || [],
  scope,
  maintained = true,
  reasoningIndex,
} = {}) {
  const index = reasoningIndex || createModelReasoningIndex(provider, records, scope);
  const resolvedScope = index.scope;
  const resolution = resolveIndexedIdentity(model, index);
  const facts = resolution.identity && index.factsByKey.has(resolution.identity.key)
    ? [...index.factsByKey.get(resolution.identity.key)]
    : [];
  // Only active maintained native-API mappings apply. Staged canonical targets,
  // imported metadata, accounting families and custom deployments are not evidence.
  if (maintained && resolvedScope.channel === 'native-api' && resolvedScope.deployment === undefined) {
    const mapped = lookupModelRoutingMetadata(resolution.wireId, provider);
    if (mapped) facts.push({
      identity: resolution.identity, scope: resolvedScope, active: true, authority: 'maintained',
      support: mapped.reasoningEfforts.length ? 'supported' : 'unsupported',
      rawEfforts: mapped.reasoningEfforts,
      mode: mapped.reasoningMode,
      default: mapped.defaultEffort,
      provenance: { authority: 'maintained', source: 'model-api-mapping',
        at: getModelApiMapping()?.lastUpdated, field: 'routing.reasoningEfforts' },
    });
  }
  return resolveReasoning({ identity: resolution.identity, scope: resolvedScope, facts });
}

function pinModelReasoning(model, decision) {
  modelPins.set(model, decision);
  return model;
}

function getModelReasoning(model, provider) {
  return modelPins.get(model) || resolveModelReasoning(model.id, provider, {
    records: [{ id: model.id, ...(model.efforts === undefined ? {} : { supportedReasoningEfforts: model.efforts }) }],
    maintained: false,
  });
}

function getDirectMaintainedEfforts(decision) {
  if (!decision.observations.some(observation =>
    observation.selected && observation.authority === 'maintained')) return [];
  return DIRECT_MAINTAINED_EFFORTS[decision.identity?.key] || [];
}

function getRequestReasoning(model, provider, runtimeCatalog, req = {}, options = {}) {
  const nativeTarget = isNativeTarget(provider, options.targetHost, options.targetScheme);
  const scope = getReasoningScope(provider, options.targetHost, options.targetScheme, req);
  const key = JSON.stringify([provider, model, scope, nativeTarget]);
  let pins = requestPins.get(req);
  if (!pins) requestPins.set(req, pins = new Map());
  if (!pins.has(key)) {
    const selected = req.awfReasoning;
    const resolved = capturedIdentity(model, scope, selected?.identity ? [selected.identity] : []);
    const matches = nativeTarget && selected?.identity && resolved.identity &&
      selected.identity.key === resolved.identity.key &&
      selected.scope.provider === scope.provider && selected.scope.channel === scope.channel &&
      selected.scope.deployment === scope.deployment;
    pins.set(key, matches ? selected : resolveModelReasoning(model, provider, {
      scope, records: runtimeCatalog ? runtimeCatalog[provider] || [] : getRuntimeModels(provider) || [],
      // Maintained Gemini thinkingLevel facts apply to native generateContent selection,
      // not OpenAI-compatible /v1beta/openai/chat/completions direct request validation.
      maintained: options.maintained ?? (nativeTarget && provider !== 'gemini'),
    }));
  }
  return pins.get(key);
}

module.exports = {
  createModelReasoningIndex, resolveModelReasoning, pinModelReasoning, getModelReasoning, getRequestReasoning, assessReasoningEffort,
  getReasoningScope, getDirectMaintainedEfforts, NATIVE_PROVIDER_HOSTS,
};
