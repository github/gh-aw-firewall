'use strict';

const { parseBodyAsObject } = require('./body-utils');
const { getRuntimeModels } = require('./runtime-model-catalog');
const { getRetiredModelBlockState } = require('./guards/retired-model-guard');
const { getCurrentGuardChecks } = require('./guards/current-guard-checks');
const { getFallbackModels } = require('./model-fallback-chain');
const { sanitizeForLog } = require('./logging');
const { MODEL_FALLBACK } = require('./model-config');
const { ADMISSION_MODES, evaluateModelAdmission } = require('./model-admission');
const {
  evaluateModelEligibility, isModelHarnessEligible, getAliasEligibilityRejection,
  getModelEligibilityScope,
} = require('./model-eligibility');
const { assessRequestCompatibility } = require('./protocol-compatibility/assessment');
const { getRequestReasoning } = require('./model-reasoning');
const { isRecoveryCompatible, nativeModel, protocolForUrl } = require('./model-recovery-compatibility');
const { orderTierModels } = require('./routing-fallback-order');
const { resolveAttempts, recordSubstitution } = require('./recovery-state');

function isAutomaticRecoveryEnabled(provider, req) {
  return MODEL_FALLBACK.enabled &&
    !MODEL_FALLBACK.excludeEngines.includes(provider) &&
    !req?.awfModelRecoveryDisabled &&
    !req?.awfScopedAuto &&
    req?.awfRequestContext?.purpose !== 'routing_classification' &&
    !!protocolForUrl(req?.url);
}

function getFallbackSource(provider, req, chain = getFallbackModels()) {
  if (Array.isArray(chain) && chain.length > 0) return 'explicit';
  if (isAutomaticRecoveryEnabled(provider, req)) return 'automatic';
  return 'none';
}

function recoveryRecords(provider, req) {
  return req?.awfRuntimePricing
    ? req.awfRuntimePricing[provider] || []
    : getRuntimeModels(provider) || [];
}

function detectLocalModelUnavailability(model, provider, req) {
  if (!model) return null;
  const retired = getRetiredModelBlockState(model, provider);
  // Absence from a custom provider catalogue does not prove a deployment is
  // unavailable. Those backends recover only after an upstream model error.
  const records = recoveryRecords(provider, req);
  const unavailable = provider === 'copilot' && req?.awfModelCatalogAuthoritative && records.length > 0 &&
      nativeModel(model, provider).toLowerCase() !== 'auto' &&
      !records.some(record => record.id.toLowerCase() === nativeModel(model, provider).toLowerCase());
  const decision = evaluateModelEligibility(model, provider, req, {
    evidence: { discovery: {
      status: unavailable ? 'unavailable' : 'unknown', authoritative: unavailable === true,
      scope: getModelEligibilityScope(provider, req),
    } },
  });
  if (decision.reasons.some(reason => reason.code === 'lifecycle_retired')) {
    return { reason: 'retired_model', suggestion: retired.suggestion };
  }
  if (decision.reasons.some(reason => reason.code === 'discovery_unavailable')) {
    return { reason: 'model_unavailable' };
  }
  return null;
}

function getModelUnavailability(model, provider, req) {
  if (!model || !isAutomaticRecoveryEnabled(provider, req)) return null;
  return detectLocalModelUnavailability(model, provider, req);
}

function getAutomaticRecoveryCandidates({
  model, provider, body, url, req, isPermitted, fallbackSource = getFallbackSource(provider, req),
}) {
  if (fallbackSource !== 'automatic') return [];
  const parsed = parseBodyAsObject(body);
  const records = recoveryRecords(provider, req);
  const originalRecord = records.find(record => record.id.toLowerCase() === nativeModel(model, provider).toLowerCase());
  const pricingOptions = {
    catalogue: req?.awfCatalogue, runtimeCatalog: req?.awfRuntimePricing,
    // Accounting estimates must not change automatic execution-model selection.
    allowMedianEstimate: false,
  };
  const compatible = records.filter(record =>
    record.id.toLowerCase() !== nativeModel(model, provider).toLowerCase() &&
    isRecoveryCompatible(record, provider, parsed, url, originalRecord, req) &&
    evaluateModelAdmission(record.id, provider, {
      mode: ADMISSION_MODES.LIVE,
      pricingOptions,
      requireVerifiedPricingUnderBudget: true,
      // Preserve recovery's existing configured_default compatibility under a budget.
      allowConfiguredDefaultPricing: true,
      deferLiveGuards: true,
      eligibilityRequest: req,
      isPermitted,
    }).admitted)
    .map(record => record.id);
  return orderTierModels(compatible, { provider });
}

function recordModelRecovery({ req, provider, requestedModel, fromModel, toModel, reason, requestId, logRequest }) {
  req.awfModelFallback = {
    requested_model: requestedModel, requested_provider: provider,
    model: toModel, provider, from_model: fromModel, from_provider: provider, reason,
    attempt: 1, failures: [{ provider, model: fromModel, reason }],
  };
  req.awfRouting?.onModelFallback?.(req.awfModelFallback);
  logRequest('warn', 'model_fallback', {
    request_id: requestId, provider,
    requested_model: sanitizeForLog(requestedModel),
    from_model: sanitizeForLog(fromModel), to_model: sanitizeForLog(toModel),
    from_provider: provider, to_provider: provider, reason,
  });
}

function recoverRequestModel(body, provider, req, requestId, logRequest) {
  const parsed = parseBodyAsObject(body);
  if (typeof parsed?.model !== 'string') return null;
  if (getAliasEligibilityRejection(parsed.model, provider, req)) return null;
  if (!isModelHarnessEligible(parsed.model, provider, req)) return null;
  const fallbackSource = getFallbackSource(provider, req);
  if (fallbackSource === 'none') return null;
  if (
    !protocolForUrl(req?.url) ||
    req?.awfScopedAuto ||
    req?.awfTrustedService ||
    req?.awfRequestContext?.purpose === 'routing_classification'
  ) {
    return null;
  }
  const state = detectLocalModelUnavailability(parsed.model, provider, req);
  if (!state) return null;
  if (getCurrentGuardChecks(null, provider).some(guard => guard.isBlocked(guard.block))) return null;
  if (fallbackSource === 'explicit') {
    // Explicit fallback chains are the sole replacement source for locally
    // detected unavailability too; hand off to upstream dispatch's explicit
    // chain runner rather than substituting from automatic recovery or letting
    // the local retirement guard fail before trying the chain.
    req.awfLocalFallbackState = Object.freeze({
      reason: state.reason,
      ...(state.suggestion ? { suggestion: state.suggestion } : {}),
      model: parsed.model,
      provider,
    });
    return null;
  }
  const fromModel = parsed.model;
  const protocol = protocolForUrl(req.url);
  const source = protocol === 'chat-completions' ? 'chat_completions'
    : protocol === 'messages' ? 'anthropic_messages' : protocol;
  const endpoint = protocol === 'chat-completions' ? '/chat/completions'
    : protocol === 'messages' ? '/v1/messages' : '/responses';
  const pins = { eligibilityRevision: req.awfEligibility?.revision, catalogueRevision: req.awfCatalogue?.revision };
  const observe = (model, outcome, compatibility, reasoning) => {
    if (typeof req.awfObserveModelDecision !== 'function') return;
    try {
      req.awfObserveModelDecision({
        provider, model: outcome === 'exhausted' ? null : model, endpoint,
        originProvider: provider, originModel: fromModel, outcome, compatibility,
        reason: outcome === 'exhausted' ? 'fallback_exhausted' : `fallback_${compatibility.status}`,
        ...pins, reasoning,
      });
    } catch {
      // Optional diagnostics cannot affect model admission.
    }
  };
  const candidates = getAutomaticRecoveryCandidates({ model: fromModel, provider, body, url: req.url, req });
  let selected = null;
  let lastAssessment = null;
  let lastReasoning = null;
  for (const model of candidates) {
    const reasoning = getRequestReasoning(model, provider, req.awfRuntimePricing, req, req.awfFallbackTarget || {});
    const compatibility = assessRequestCompatibility({
      body, source, target: source, candidate: { provider, model }, pins, reasoning,
    });
    lastAssessment = compatibility;
    lastReasoning = reasoning;
    if (compatibility.status !== 'compatible') {
      observe(model, 'skipped', compatibility, reasoning);
      continue;
    }
    observe(model, 'accepted', compatibility, reasoning);
    selected = model;
    break;
  }
  if (!selected) {
    observe(null, 'exhausted', lastAssessment || assessRequestCompatibility({
      body, source, target: source, candidate: { provider, model: null }, pins,
    }), lastReasoning);
    const error = new Error(`Model '${sanitizeForLog(fromModel)}' is retired or unavailable and no compatible policy-permitted replacement is available`);
    error.statusCode = 400;
    error.type = state.reason === 'retired_model' ? 'retired_model' : 'invalid_request_error';
    error.code = 'model_recovery_exhausted';
    throw error;
  }
  parsed.model = selected;
  const attempted = resolveAttempts(req, null, provider, fromModel);
  recordSubstitution(req, fallbackSource, attempted, { provider, model: selected });
  recordModelRecovery({
    req, provider, requestedModel: req.awfRequestedModelSelector || fromModel,
    fromModel, toModel: parsed.model, reason: state.reason, requestId, logRequest,
  });
  return Buffer.from(JSON.stringify(parsed));
}

module.exports = {
  isAutomaticRecoveryEnabled,
  getFallbackSource,
  recoveryRecords,
  protocolForUrl,
  detectLocalModelUnavailability,
  getModelUnavailability,
  getAutomaticRecoveryCandidates,
  isRecoveryCompatible,
  recoverRequestModel,
};
