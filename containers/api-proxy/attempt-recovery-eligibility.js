'use strict';

const { isModelEligible } = require('./model-eligibility');
const { getRequestModel, toAttempt } = require('./model-fallback-chain');
const { getFallbackSource, recoveryRecords } = require('./model-recovery');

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
  const fallbackSource = getFallbackSource(provider, req, chain);
  if (fallbackSource === 'none' || (fallbackSource === 'automatic' && recoveryRecords(provider, req).length === 0)) {
    return null;
  }
  const current = getRequestModel(body, upstreamPath);
  if (!current) return null;

  const attempted = Array.isArray(attemptedModels) && attemptedModels.length > 0
    ? attemptedModels.map(a => toAttempt(a, provider))
    : req.awfRecoveryAttempts || [{ provider, model: current.model }];
  return { fallbackSource, chain, current, attempted };
}

module.exports = { createRecoveryPermission, getAttemptRecoveryEligibility };
