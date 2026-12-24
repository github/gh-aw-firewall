'use strict';

const { toAttempt } = require('./model-fallback-chain');

const MAX_AUTOMATIC_RECOVERIES = 3;

function getRecoveryAttempts(req) {
  return req.awfRecoveryState?.attempts;
}

function resolveAttempts(req, attemptedModels, provider, model) {
  return Array.isArray(attemptedModels) && attemptedModels.length > 0
    ? attemptedModels.map(a => toAttempt(a, provider))
    : getRecoveryAttempts(req) || [{ provider, model }];
}

function automaticRecoveryCount(req) {
  return req.awfRecoveryState?.automaticCount ?? 0;
}

function recordSubstitution(req, source, attempted, { provider, model }) {
  req.awfRecoveryState = {
    attempts: [...attempted, { provider, model }],
    automaticCount: automaticRecoveryCount(req) + (source === 'automatic' ? 1 : 0),
  };
}

module.exports = {
  MAX_AUTOMATIC_RECOVERIES, getRecoveryAttempts, resolveAttempts, automaticRecoveryCount, recordSubstitution,
};
