/**
 * Model alias resolution for AWF API proxy.
 *
 * Resolves model aliases against a set of available models, enabling
 * transparent model name rewriting in the proxy without requiring the agent to
 * know which concrete model IDs are available.
 *
 * Config schema (passed via AWF_MODEL_ALIASES env var as JSON):
 * {
 *   "models": {
 *     "sonnet": ["copilot/*sonnet*", "anthropic/*sonnet*"],
 *     "gpt-5-codex": ["copilot/gpt-5*-codex", "openai/gpt-5*-codex"],
 *     "": ["sonnet", "gpt-5*-codex"]   // default policy (empty string key)
 *   }
 * }
 *
 * Model ref syntax: "providerid/modelid" where modelid supports * wildcards.
 * Resolution is recursive (aliases can reference other aliases), loop-detected,
 * case-insensitive, and sorted by semver semantics (highest version first).
 * Wildcard matches only consider models that can be selected automatically
 * (see automatic-model-eligibility.js); exact entries are kept as written.
 */

const { globMatch, extractVersionNumbers, compareByVersion, stripRedundantProviderPrefix } = require('./model-utils');
const { parseModelAliases, resolveAliasDefinition, hasCustomCopilotAutoAliasOverride } = require('./model-alias-config');
const { _resolveAliasPatterns } = require('./model-alias-pattern-expansion');
const { _isModelPermittedByPolicy } = require('./model-policy');
const { splitModelParameters, appendModelParameters } = require('./model-parameters');
const {
  filterResolvableAliases: filterAliases,
  filterAvailableModelsToConfiguredProviders,
} = require('./model-provider-filter');
const { getRetiredModelBlockState } = require('./guards/retired-model-guard');
const { resolveModelIdentity, findAvailableModel } = require('./model-identity');
const { getModelEligibilityScope, evaluateModelEligibility, isModelHarnessEligible } = require('./model-eligibility');

/**
 * Build a direct-match resolution result after checking model policy.
 *
 * @param {string|null} direct - Matched provider model ID
 * @param {string} requestedModel - Requested model name (for log messages)
 * @param {string} parameterSuffix - Preserved `?…` parameter suffix
 * @param {string} currentProvider
 * @param {string[]} log - Accumulator for resolution log messages (mutated in place)
 * @param {{ allowedModels?: string[]|null, disallowedModels?: string[]|null }|null} modelPolicyConfig
 * @returns {{ resolvedModel: string, candidates: string[], log: string[] } | null}
 */
function _buildDirectMatchResult(direct, requestedModel, parameterSuffix, currentProvider, log, modelPolicyConfig) {
  if (!direct) return null;
  if (!_isModelPermittedByPolicy(direct, modelPolicyConfig, currentProvider)) {
    log.push(`[model-resolver] model policy blocked direct match: "${direct}"`);
    return null;
  }
  log.push(`[model-resolver] direct match: "${requestedModel}" → "${direct}"`);
  const resolvedModel = appendModelParameters(direct, parameterSuffix);
  return {
    resolvedModel,
    candidates: [resolvedModel],
    log,
  };
}

/**
 * Resolve a model name through the alias chain for a given provider.
 *
 * Resolution algorithm:
 * 1. Loop detection — bail out if key already visited.
 * 2. Direct match — preserve an explicitly available provider model when preferDirectRequest is true.
 * 3. Alias lookup (case-insensitive).
 * 4. No alias found — fall back to exact available match for alias-first calls, else return null.
 * 5. Alias found — _resolveAliasPatterns (pattern expansion + best-candidate selection).
 *
 * @param {string} requestedModel - Model name from the request body (or "" for default)
 * @param {Record<string, string[]|{patterns: string[], fallback?: boolean}>} aliases - Alias map from parseModelAliases()
 * @param {Record<string, string[]|null>} availableModels - Cached provider models
 * @param {string} currentProvider - Provider handling this request (e.g. "copilot")
 * @param {string[]} [chain=[]] - Accumulates visited alias names for loop detection
 * @param {object|null} [_modelFallbackConfig=null] - Deprecated unused parameter kept for positional caller compatibility
 * @param {{ allowedModels?: string[]|null, disallowedModels?: string[]|null }|null} [modelPolicyConfig]
 * @param {boolean} [preferDirectRequest=true] - Prefer an exact provider model over a same-named alias for top-level requests
 * @returns {{ resolvedModel: string, candidates: string[], log: string[] } | null}
 */
function resolveModel(
  requestedModel, aliases, availableModels, currentProvider, chain = [],
  _modelFallbackConfig = null, modelPolicyConfig = null, preferDirectRequest = true,
  resolutionState = { blocked: false },
  eligibilityRequest = resolutionState.eligibilityRequest || {},
) {
  resolutionState.eligibilityRequest = eligibilityRequest;
  if (chain.length === 0) delete eligibilityRequest.awfAliasEligibilityRejection;
  const rejectResolution = () => {
    if (resolutionState.harnessRejection) {
      resolutionState.blocked = true;
      if (chain.length === 0) {
        eligibilityRequest.awfAliasEligibilityRejection = Object.freeze({
          requestedModel, provider: currentProvider, decision: resolutionState.harnessRejection,
        });
      }
    }
    return null;
  };
  const direct = preferDirectRequest
    ? findAvailableModel(
      stripRedundantProviderPrefix(splitModelParameters(requestedModel).baseModel, currentProvider),
      currentProvider, availableModels?.[currentProvider] || [],
      { scope: getModelEligibilityScope(currentProvider, eligibilityRequest) },
    )
    : null;
  if (!direct && preferDirectRequest && !isModelHarnessEligible(requestedModel, currentProvider, eligibilityRequest)) return null;
  const resolution = _resolveModel(
    requestedModel, aliases || {}, availableModels, currentProvider, chain,
    _modelFallbackConfig, modelPolicyConfig, preferDirectRequest, resolutionState, direct,
  );
  if (!resolution) return rejectResolution();
  const policy = {
    status: _isModelPermittedByPolicy(resolution.resolvedModel, modelPolicyConfig, currentProvider) ? 'allow' : 'deny',
    scope: getModelEligibilityScope(currentProvider, eligibilityRequest),
  };
  const eligibilityDecision = evaluateModelEligibility(resolution.resolvedModel, currentProvider, eligibilityRequest,
    { inputMode: 'native', evidence: { policy } });
  if (!eligibilityDecision.admitted && !direct) {
    resolutionState.blocked = true;
    if (['incompatible', 'unverified'].includes(eligibilityDecision.harness)) resolutionState.harnessRejection = eligibilityDecision;
    return rejectResolution();
  }
  const resolved = resolveModelIdentity(resolution.resolvedModel, currentProvider, {
    scope: getModelEligibilityScope(currentProvider, eligibilityRequest),
    policy: { providerPrefix: false },
  });
  const requested = resolveModelIdentity(requestedModel, currentProvider, {
    scope: getModelEligibilityScope(currentProvider, eligibilityRequest),
  });
  const matchKind = requested.identity?.key === resolved.identity?.key
    ? requested.matchKind
    : resolution.log.some(line => line.includes('[model-resolver] alias:')) ? 'routing-alias'
      : 'direct';
  return {
    ...resolution,
    eligibilityDecision,
    requestedModel,
    identity: resolved.identity,
    wireId: splitModelParameters(resolution.resolvedModel).baseModel,
    matchKind,
    aliasKeys: resolution.aliasKeys || [],
  };
}

function findRoutingAlias(aliases, key) {
  const entries = Object.entries(aliases).filter(([name]) => name.toLowerCase() === key);
  if (entries.length > 1) {
    const error = new Error(`Ambiguous routing alias "${key}"; use unique case-insensitive alias names`);
    error.code = 'ambiguous_model_alias';
    error.statusCode = 400;
    throw error;
  }
  return entries[0];
}

function _resolveModel(
  requestedModel,
  aliases,
  availableModels,
  currentProvider,
  chain = [],
  _modelFallbackConfig = null,
  modelPolicyConfig = null,
  preferDirectRequest = true,
  resolutionState = { blocked: false },
  directMatch = null,
) {
  const log = [];
  const originalRequestedModel = requestedModel;
  const { baseModel: rawBaseModel, parameterSuffix } = splitModelParameters(requestedModel);
  // Strip a redundant "<provider>/" prefix (e.g. "openai/gpt-6-sol", as used by
  // harnesses such as Pi and Codex) so it resolves identically to the bare
  // model name on this provider. NOTE: body-handler.js's
  // `transformRequestBody` independently calls `stripRedundantModelPrefixInBody`
  // (model-body-rewriter.js) unconditionally before this alias-resolution path
  // runs, so that the same normalization is applied even when
  // AWF_MODEL_ALIASES is not configured. Both call sites share this logic via
  // `stripRedundantProviderPrefix` in model-utils.js — keep them in sync.
  const baseModel = stripRedundantProviderPrefix(rawBaseModel, currentProvider);
  if (baseModel !== rawBaseModel) {
    log.push(`[model-resolver] stripped redundant provider prefix: "${rawBaseModel}" → "${baseModel}"`);
  }
  const key = baseModel.toLowerCase();
  // From here on, operate on a new normalized value (the possibly
  // prefix-stripped requested model) so downstream log messages, loop
  // detection, and direct/alias matching all see the normalized value rather
  // than the raw "<provider>/model" string. The raw input remains available
  // above as `originalRequestedModel` for anything that needs the true input.
  const normalizedRequestedModel = appendModelParameters(baseModel, parameterSuffix);
  if (
    currentProvider === 'copilot' &&
    key === 'auto' &&
    !(resolutionState.allowCopilotAutoAlias === true && hasCustomCopilotAutoAliasOverride(aliases))
  ) {
    if (!_isModelPermittedByPolicy(baseModel, modelPolicyConfig, currentProvider)) {
      log.push(`[model-resolver] model policy blocked dynamic model: "${baseModel}"`);
      return null;
    }
    log.push('[model-resolver] special pass-through: "auto"');
    return {
      resolvedModel: normalizedRequestedModel,
      candidates: [normalizedRequestedModel],
      log,
    };
  }

  // Loop detection
  if (chain.includes(key)) {
    log.push(`[model-resolver] loop detected: "${originalRequestedModel}" already in chain [${chain.join(' → ')}]`);
    return null;
  }
  const newChain = [...chain, key];

  // An explicit model available from this provider is authoritative over any
  // matching alias. This prevents an alias with the same name from silently
  // steering a request away from the configured provider.
  if (preferDirectRequest && directMatch) {
    return _buildDirectMatchResult(directMatch, originalRequestedModel, parameterSuffix, currentProvider, log, modelPolicyConfig);
  }

  // Find alias entry (case-insensitive)
  const aliasEntry = findRoutingAlias(aliases, key);

  if (!aliasEntry) {
    if (currentProvider === 'copilot' &&
        getRetiredModelBlockState(normalizedRequestedModel, currentProvider, { inputMode: 'native' })) {
      resolutionState.blocked = true;
      log.push(`[model-resolver] blocked retired model: "${normalizedRequestedModel}"`);
      return null;
    }
    if (preferDirectRequest) return null;
    const direct = findAvailableModel(baseModel, currentProvider, availableModels[currentProvider] || [],
      { scope: getModelEligibilityScope(currentProvider, resolutionState.eligibilityRequest) });
    return _buildDirectMatchResult(direct, normalizedRequestedModel, parameterSuffix, currentProvider, log, modelPolicyConfig);
  }

  const [aliasKey, aliasRaw] = aliasEntry;
  const aliasDefinition = resolveAliasDefinition(aliasRaw);
  return _resolveAliasPatterns({
    aliasKey, aliasDefinition, requestedModel: normalizedRequestedModel, aliases, availableModels,
    currentProvider, newChain, fallbackConfig: _modelFallbackConfig, log, modelPolicyConfig, resolutionState, resolveModel,
  });
}

function filterResolvableAliases(aliases, availableModels, configuredProviders) {
  return filterAliases(aliases, availableModels, configuredProviders, resolveModel);
}

module.exports = {
  parseModelAliases,
  filterAvailableModelsToConfiguredProviders,
  globMatch,
  extractVersionNumbers,
  compareByVersion,
  filterResolvableAliases,
  resolveModel,
};
