'use strict';

const {
  appendModelParameters,
  extractQueryEffort,
  extractBodyEffort,
  applyBodyEffort,
} = require('./model-parameters');
const { ROUTING_SUPPORTED_EFFORTS } = require('./routing-candidates');
const { buildNormalizedCatalogueSnapshot } = require('./routing-catalogue');
const { EMPTY_CANDIDATES, selectTierFallbackCandidates } = require('./tier-selector-ranking');

function requestRequiresTools(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  if ((Array.isArray(parsed.tools) && parsed.tools.length > 0) ||
      (Array.isArray(parsed.functions) && parsed.functions.length > 0)) return true;
  if ((parsed.tool_choice && parsed.tool_choice !== 'none') ||
      (parsed.function_call && parsed.function_call !== 'none')) return true;
  if (Array.isArray(parsed.messages) && parsed.messages.some(msg =>
    msg && (
      msg.role === 'tool' ||
      msg.role === 'function' ||
      msg.tool_call_id != null ||
      msg.function_call != null ||
      (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0)
    ),
  )) return true;
  if (Array.isArray(parsed.input) && parsed.input.some(item =>
    item && ['function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output'].includes(item.type),
  )) return true;
  return false;
}

/**
 * Shared proxy-auto ranking helper used by both scoped-auto and Copilot
 * Responses auto (and `/reflect` scoped-auto candidate projection).
 *
 * @param {object} params
 * @returns {ReadonlyArray<object>}
 */
function selectProxyAutoCandidates({
  provider,
  canonicalEndpoint,
  models,
  records,
  policy = null,
  effortOverride = null,
  requiresTools = false,
  options = {},
}) {
  if (effortOverride !== null && !ROUTING_SUPPORTED_EFFORTS.includes(effortOverride)) {
    return EMPTY_CANDIDATES;
  }
  const discoveredModels = [...new Set(
    (models || []).filter(model => typeof model === 'string' && model.length > 0),
  )];
  if (discoveredModels.length === 0) return EMPTY_CANDIDATES;

  const catalogue = buildNormalizedCatalogueSnapshot({
    provider,
    discoveredModels,
    runtimeModels: Array.isArray(records) ? records : [],
    scope: options.scope,
  });

  return selectTierFallbackCandidates({
    catalogue,
    policy: policy || {},
    endpoints: [canonicalEndpoint],
    allowNoEffort: true,
    allowUnknownNoEffort: true,
    effortOverride,
    requiresTools,
    objective: 'default',
    eligibilityRequest: options.eligibilityRequest,
    eligibilityScope: options.scope,
    runtimeCatalog: options.runtimeCatalog,
    ...(options.codingTiers !== undefined ? { codingTiers: options.codingTiers } : {}),
  });
}

/**
 * Shared proxy-auto rewrite helper: reconciles query/body effort, ranks
 * candidates via `selectProxyAutoCandidates`, builds `(model, effort)` retry
 * tuples, and writes the selected model (and effort when no query/body effort
 * was provided) into a shallow-cloned request body.
 *
 * @param {object} params
 * @returns {{ body: Buffer, originalModel: string, resolvedModel: string, candidates: string[], candidateEntries: ReadonlyArray<object>, log: string[] } | null}
 */
function rewriteProxyAutoBody({
  parsed,
  originalModel,
  parameterSuffix,
  provider,
  endpoint,
  canonicalEndpoint,
  models,
  records,
  policy,
  options = {},
  logPrefix,
  stripFields = [],
}) {
  const queryEffort = extractQueryEffort(parameterSuffix);
  const bodyEffort = extractBodyEffort(parsed, endpoint);
  if (queryEffort !== null && bodyEffort !== null && queryEffort !== bodyEffort) {
    const error = new Error(
      `Conflicting reasoning effort values between model parameter ("${queryEffort}") and request body ("${bodyEffort}")`,
    );
    error.statusCode = 400;
    error.code = 'invalid_reasoning_effort';
    error.type = 'invalid_request_error';
    throw error;
  }
  const effortOverride = queryEffort !== null ? queryEffort : bodyEffort;
  if (effortOverride !== null && !ROUTING_SUPPORTED_EFFORTS.includes(effortOverride)) {
    const error = new Error(
      `Unsupported reasoning effort "${effortOverride}"; expected one of: ${ROUTING_SUPPORTED_EFFORTS.join(', ')}`,
    );
    error.statusCode = 400;
    error.code = 'invalid_reasoning_effort';
    error.type = 'invalid_request_error';
    throw error;
  }

  const ranked = selectProxyAutoCandidates({
    provider,
    canonicalEndpoint,
    models,
    records,
    policy,
    effortOverride,
    requiresTools: requestRequiresTools(parsed),
    options,
  });
  if (ranked.length === 0) return null;

  const candidates = ranked.map(entry => appendModelParameters(entry.wireModel, parameterSuffix));
  const candidateEntries = Object.freeze(ranked.map((entry, index) => Object.freeze({
    model: candidates[index],
    wireModel: entry.wireModel,
    effort: entry.effort,
  })));
  const resolvedModel = candidates[0];
  const nextBody = { ...parsed, model: resolvedModel };
  for (const field of stripFields) delete nextBody[field];
  if (queryEffort === null && bodyEffort === null && ranked[0].effort !== null) {
    applyBodyEffort(nextBody, endpoint, ranked[0].effort);
  }
  return {
    body: Buffer.from(JSON.stringify(nextBody), 'utf8'),
    originalModel,
    resolvedModel,
    candidates,
    candidateEntries,
    log: [`${logPrefix}: "${originalModel}" → "${resolvedModel}"`],
  };
}

module.exports = {
  requestRequiresTools,
  rewriteProxyAutoBody,
  selectProxyAutoCandidates,
};
