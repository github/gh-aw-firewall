/**
 * Recursive alias expansion and provider-specific pattern matching.
 */

const { globMatch } = require('./model-utils');
const { getRetiredModelBlockState } = require('./guards/retired-model-guard');
const { isAutomaticModelCandidate } = require('./automatic-model-eligibility');
const {
  filterAliasCandidates,
  selectAliasCandidate,
  mergeEndpointCompatibilityRejection,
} = require('./model-candidate-selection');

/**
 * Expand alias patterns for a resolved alias entry and pick the best candidate.
 *
 * @param {object} context - Resolution inputs and shared log/rejection state
 * @param {Function} context.resolveModel - Facade callback for recursive aliases
 * @returns {{ resolvedModel: string, candidates: string[], aliasKeys: string[], log: string[] } | null}
 */
function _resolveAliasPatterns(context) {
  const {
    aliasKey, aliasDefinition, requestedModel, aliases, availableModels, currentProvider,
    newChain, fallbackConfig = null, log, modelPolicyConfig, resolutionState, resolveModel,
  } = context;
  const patterns = aliasDefinition.patterns;
  log.push(`[model-resolver] alias: "${requestedModel}" → [${patterns.join(', ')}]`);

  const candidates = [];
  const aliasKeys = new Set([aliasKey]);

  for (const pattern of patterns) {
    const slashIdx = pattern.indexOf('/');

    if (slashIdx === -1) {
      // Recursive alias reference (no provider prefix)
      const subState = {
        blocked: false,
        eligibilityRequest: resolutionState.eligibilityRequest,
        ...(resolutionState.requestCompatibility
          ? { requestCompatibility: resolutionState.requestCompatibility }
          : {}),
      };
      const sub = resolveModel(
        pattern,
        aliases,
        availableModels,
        currentProvider,
        newChain,
        fallbackConfig,
        modelPolicyConfig,
        false,
        subState
      );
      if (!sub && subState.blocked) {
        resolutionState.blocked = true;
        if (!resolutionState.harnessRejection) resolutionState.harnessRejection = subState.harnessRejection;
        if (subState.endpointCompatibilityRejection) {
          mergeEndpointCompatibilityRejection(resolutionState, subState.endpointCompatibilityRejection);
        }
      }
      if (sub) {
        log.push(...sub.log);
        for (const key of sub.aliasKeys || []) aliasKeys.add(key);
        candidates.push(...sub.candidates);
      }
    } else {
      // "provider/modelpattern" ref — only match for the current provider
      const patternProvider = pattern.slice(0, slashIdx).toLowerCase();
      const modelPattern = pattern.slice(slashIdx + 1);

      if (patternProvider !== currentProvider.toLowerCase()) continue;

      const providerModels = (availableModels[currentProvider] || []);
      if (currentProvider === 'copilot' &&
          getRetiredModelBlockState(modelPattern, currentProvider, { inputMode: 'native' })) {
        resolutionState.blocked = true;
        log.push(`[model-resolver] ignored retired model target "${modelPattern}"`);
        continue;
      }

      // An exact entry is an explicit choice; a wildcard only selects models
      // that can be chosen automatically.
      const isWildcard = modelPattern.includes('*');
      const skipped = [];
      for (const model of providerModels) {
        if (!globMatch(modelPattern, model)) continue;
        if (isWildcard && !isAutomaticModelCandidate(
          model, currentProvider, resolutionState.eligibilityRequest.awfRuntimePricing,
        )) {
          resolutionState.blocked = true;
          skipped.push(model);
          continue;
        }
        candidates.push(model);
      }
      if (skipped.length > 0) {
        log.push(`[model-resolver] "${pattern}" skipped ${skipped.length} model(s) that cannot be selected automatically: ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ', …' : ''}`);
      }
    }
  }

  const selectionContext = { ...context, candidates, aliasKeys };
  const filteredCandidates = filterAliasCandidates(selectionContext);

  if (filteredCandidates.length === 0) {
    log.push(`[model-resolver] no candidates found for "${aliasKey}" on provider "${currentProvider}"`);
    return null;
  }
  return selectAliasCandidate({ ...selectionContext, filteredCandidates });
}

module.exports = { _resolveAliasPatterns };
