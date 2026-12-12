/**
 * Policy/harness/endpoint admission and version-ranked selection of alias candidates.
 */

const { _isModelPermittedByPolicy, _isModelHarnessPermitted } = require('./model-policy');
const { compareByVersion } = require('./model-utils');
const { splitModelParameters, appendModelParameters } = require('./model-parameters');
const { parseBodyAsObject } = require('./body-utils');
const { sanitizeNullToolCallTypes } = require('./body-transform');
const { translateCodexCustomToolsForCopilot } = require('./codex-compat');
const { findRuntimeModel } = require('./runtime-model-catalog');
const { translateChatRequest, translateResponsesRequest } = require('./wire-api-compat');
const {
  RESPONSES_ENDPOINT,
  CHAT_ENDPOINT,
  endpointForPath,
  advertisedEndpoint,
} = require('./wire-api/shared');

const MAX_DIAGNOSTIC_CANDIDATES = 5;

function findCopilotCandidateRecord(candidate, eligibilityRequest, getRuntimeModels) {
  const baseModel = splitModelParameters(candidate).baseModel;
  const pinnedRecords = eligibilityRequest?.awfRuntimePricing?.copilot;
  if (Array.isArray(pinnedRecords) && pinnedRecords.length > 0) {
    const pinned = findRuntimeModel('copilot', baseModel, { copilot: pinnedRecords });
    if (pinned) return pinned;
  }
  const runtimeModels = typeof getRuntimeModels === 'function' ? getRuntimeModels() : getRuntimeModels;
  if (Array.isArray(runtimeModels) && runtimeModels.length > 0) {
    const provided = findRuntimeModel('copilot', baseModel, { copilot: runtimeModels });
    if (provided) return provided;
  }
  if (eligibilityRequest?.awfRuntimePricing !== undefined) return null;
  return findRuntimeModel('copilot', baseModel);
}

function assessOppositeEndpointTranslation(body, requestedEndpoint) {
  let normalizedBody = body;
  if (requestedEndpoint === RESPONSES_ENDPOINT) {
    try {
      const translated = translateCodexCustomToolsForCopilot(body);
      if (translated) normalizedBody = translated.body;
    } catch {
      return { compatible: false, feature: null };
    }
  } else if (requestedEndpoint === CHAT_ENDPOINT) {
    const sanitized = sanitizeNullToolCallTypes(body);
    if (sanitized) normalizedBody = sanitized.body;
  } else {
    return { compatible: false, feature: null };
  }

  const parsed = parseBodyAsObject(normalizedBody);
  if (!parsed) return { compatible: false, feature: null };

  try {
    if (requestedEndpoint === RESPONSES_ENDPOINT) {
      translateResponsesRequest(parsed);
    } else {
      translateChatRequest(parsed);
    }
    return { compatible: true, feature: null };
  } catch (err) {
    return {
      compatible: false,
      feature: err?.code === 'unsupported_wire_api_feature' ? err.feature || null : null,
    };
  }
}

function createCopilotRequestCompatibilityContext({
  body,
  url,
  method,
  eligibilityRequest,
  runtimeModels,
}) {
  if (!body || body.length === 0) return null;
  if (method && method !== 'POST') return null;
  const requestedEndpoint = endpointForPath(url);
  if (!requestedEndpoint) return null;
  const oppositeEndpoint = requestedEndpoint === RESPONSES_ENDPOINT ? CHAT_ENDPOINT : RESPONSES_ENDPOINT;

  let translationAssessment = null;
  const getTranslationAssessment = () => {
    if (!translationAssessment) {
      translationAssessment = assessOppositeEndpointTranslation(body, requestedEndpoint);
    }
    return translationAssessment;
  };

  return {
    requestedEndpoint,
    isCandidateCompatible(candidate) {
      const record = findCopilotCandidateRecord(candidate, eligibilityRequest, runtimeModels);
      if (!Array.isArray(record?.supportedEndpoints)) return true;
      const endpoints = new Set(record.supportedEndpoints.map(advertisedEndpoint).filter(Boolean));
      if (endpoints.has(requestedEndpoint)) return true;
      if (!endpoints.has(oppositeEndpoint)) return false;
      return getTranslationAssessment().compatible;
    },
    getTranslationFeature() {
      return translationAssessment?.compatible === false ? translationAssessment.feature : null;
    },
  };
}

function mergeEndpointCompatibilityRejection(resolutionState, rejection) {
  if (!rejection) return;
  const existing = resolutionState.endpointCompatibilityRejection;
  const excludedCandidates = existing ? [...existing.excludedCandidates] : [];
  for (const candidate of rejection.excludedCandidates || []) {
    if (excludedCandidates.length >= MAX_DIAGNOSTIC_CANDIDATES) break;
    if (!excludedCandidates.includes(candidate)) excludedCandidates.push(candidate);
  }
  resolutionState.endpointCompatibilityRejection = {
    requestedEndpoint: existing?.requestedEndpoint || rejection.requestedEndpoint,
    excludedCandidates,
    feature: existing?.feature || rejection.feature || null,
  };
}

function buildAliasEndpointCompatibilityError(rejection, requestedModel = '') {
  const aliasLabel = requestedModel ? `"${requestedModel}"` : 'default alias ""';
  const excluded = rejection.excludedCandidates?.slice(0, MAX_DIAGNOSTIC_CANDIDATES).join(', ');
  const featureDetail = rejection.feature
    ? ` Wire-API translation cannot preserve '${rejection.feature}'.`
    : '';
  const error = new Error(
    `No candidate in Copilot model alias ${aliasLabel} is compatible with ${rejection.requestedEndpoint}` +
    (excluded ? ` (excluded: ${excluded})` : '') +
    `.${featureDetail} Configure a model supporting ${rejection.requestedEndpoint} in the alias ` +
    'or send a request compatible with wire-API translation. AWF will not drop request features or ' +
    'substitute a model outside the alias.',
  );
  error.statusCode = 400;
  error.code = 'model_endpoint_incompatible';
  error.type = 'invalid_request_error';
  return error;
}

function filterAliasCandidates({
  candidates, modelPolicyConfig, currentProvider, resolutionState, log,
}) {
  const eligibleCandidates = [];
  const policyBlocked = [];
  for (const candidate of candidates) {
    if (
      _isModelPermittedByPolicy(candidate, modelPolicyConfig, currentProvider) &&
      _isModelHarnessPermitted(candidate, currentProvider, resolutionState)
    ) {
      eligibleCandidates.push(candidate);
    } else {
      policyBlocked.push(candidate);
    }
  }
  if (candidates.length > 0 && eligibleCandidates.length === 0) resolutionState.blocked = true;

  if (policyBlocked.length > 0) {
    log.push(
      `[model-resolver] model eligibility filtered out ${policyBlocked.length} candidate(s): ` +
      `${policyBlocked.slice(0, MAX_DIAGNOSTIC_CANDIDATES).join(', ')}${policyBlocked.length > MAX_DIAGNOSTIC_CANDIDATES ? ', …' : ''}`,
    );
  }

  let filteredCandidates = eligibleCandidates;
  const compatibility = currentProvider === 'copilot' ? resolutionState.requestCompatibility : null;
  if (compatibility && eligibleCandidates.length > 0) {
    filteredCandidates = [];
    const excluded = [];
    for (const candidate of eligibleCandidates) {
      if (compatibility.isCandidateCompatible(candidate)) {
        filteredCandidates.push(candidate);
      } else {
        excluded.push(candidate);
      }
    }
    if (excluded.length > 0) {
      log.push(
        `[model-resolver] endpoint compatibility (${compatibility.requestedEndpoint}) filtered out ` +
        `${excluded.length} candidate(s): ${excluded.slice(0, MAX_DIAGNOSTIC_CANDIDATES).join(', ')}${excluded.length > MAX_DIAGNOSTIC_CANDIDATES ? ', …' : ''}`,
      );
      if (filteredCandidates.length === 0) {
        resolutionState.blocked = true;
        mergeEndpointCompatibilityRejection(resolutionState, {
          requestedEndpoint: compatibility.requestedEndpoint,
          excludedCandidates: excluded,
          feature: compatibility.getTranslationFeature(),
        });
      }
    }
  }

  if (filteredCandidates.length > 0) {
    delete resolutionState.endpointCompatibilityRejection;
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

module.exports = {
  filterAliasCandidates,
  selectAliasCandidate,
  createCopilotRequestCompatibilityContext,
  mergeEndpointCompatibilityRejection,
  buildAliasEndpointCompatibilityError,
};
