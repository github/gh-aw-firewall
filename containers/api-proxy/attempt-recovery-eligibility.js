'use strict';

const { isModelEligible } = require('./model-eligibility');
const { getRequestModel } = require('./model-fallback-chain');
const { resolveAttempts } = require('./recovery-state');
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

  const attempted = resolveAttempts(req, attemptedModels, provider, current.model);
  return { fallbackSource, chain, current, attempted };
}

module.exports = { createRecoveryPermission, getAttemptRecoveryEligibility };
