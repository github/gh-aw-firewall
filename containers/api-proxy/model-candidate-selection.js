/**
 * Policy/harness admission and version-ranked selection of alias candidates.
 */

const { _isModelPermittedByPolicy, _isModelHarnessPermitted } = require('./model-policy');
const { compareByVersion } = require('./model-utils');
const { splitModelParameters, appendModelParameters } = require('./model-parameters');

function filterAliasCandidates({
  candidates, modelPolicyConfig, currentProvider, resolutionState, log,
}) {
  const filteredCandidates = candidates.filter(c =>
    _isModelPermittedByPolicy(c, modelPolicyConfig, currentProvider) &&
    _isModelHarnessPermitted(c, currentProvider, resolutionState));
  if (candidates.length > 0 && filteredCandidates.length === 0) resolutionState.blocked = true;

  if (filteredCandidates.length < candidates.length) {
    const blocked = candidates.filter(c => !filteredCandidates.includes(c));
    log.push(`[model-resolver] model eligibility filtered out ${blocked.length} candidate(s): ${blocked.slice(0, 5).join(', ')}${blocked.length > 5 ? ', …' : ''}`);
  }
  return filteredCandidates;
}

function selectAliasCandidate({
  filteredCandidates, requestedModel, aliasKeys, log,
}) {
  const { parameterSuffix } = splitModelParameters(requestedModel);
  // Deduplicate, sort by version (highest first), and pick the best
  const unique = [...new Set(filteredCandidates)];
  unique.sort(compareByVersion);

  const resolved = unique[0];
  log.push(
    `[model-resolver] resolved: "${requestedModel}" → "${resolved}"` +
    (unique.length > 1
      ? ` (${unique.length} candidates: ${unique.slice(0, 5).join(', ')}${unique.length > 5 ? ', …' : ''})`
      : '')
  );

  return {
    resolvedModel: appendModelParameters(resolved, parameterSuffix),
    candidates: unique.map(candidate => appendModelParameters(candidate, parameterSuffix)),
    log,
    aliasKeys: [...aliasKeys],
  };
}

module.exports = { filterAliasCandidates, selectAliasCandidate };
