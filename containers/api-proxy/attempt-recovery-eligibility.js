'use strict';

const { isModelEligible } = require('./model-eligibility');
const { getRequestModel, toAttempt } = require('./model-fallback-chain');
const { getFallbackSource, recoveryRecords, protocolForUrl } = require('./model-recovery');

function createRecoveryPermission(req, isFallbackModelPermitted) {
  return (model, route) =>
    isModelEligible(model, route, req, { inputMode: 'native' }) &&
    (!isFallbackModelPermitted || isFallbackModelPermitted(model, route, req));
}

function getAttemptRecoveryEligibility({
  body, upstreamPath, req, provider, attemptedModels,
}, { getFallbackModels }) {
  const isRoutingClassifier = req.awfRequestContext?.purpose === 'routing_classification';
  if (isRoutingClassifier || req.awfScopedAuto || req.awfTrustedService) return null;

  const chain = getFallbackModels();
  const resolvedSource = getFallbackSource(provider, req, chain);
  const automaticRecovery = resolvedSource === 'automatic' &&
    Boolean(protocolForUrl(req.url)) &&
    recoveryRecords(provider, req).length > 0;
  const fallbackSource = resolvedSource === 'explicit'
    ? 'explicit'
    : (automaticRecovery ? 'automatic' : 'none');
  const current = fallbackSource !== 'none' ? getRequestModel(body, upstreamPath) : null;
  if (!current) return null;

  const attempted = Array.isArray(attemptedModels) && attemptedModels.length > 0
    ? attemptedModels.map(a => toAttempt(a, provider))
    : req.awfRecoveryAttempts || [{ provider, model: current.model }];
  return { fallbackSource, chain, automaticRecovery, current, attempted };
}

module.exports = { createRecoveryPermission, getAttemptRecoveryEligibility };
