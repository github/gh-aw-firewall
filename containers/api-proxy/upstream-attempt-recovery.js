'use strict';

const { buildFallbackOrigin } = require('./fallback-origin');
const { createFallbackAssessment, createFallbackDecisionObserver } = require('./upstream-fallback');
const { createRecoveryPermission, getAttemptRecoveryEligibility } = require('./attempt-recovery-eligibility');
const { createModelFallback } = require('./attempt-recovery-fallback');

function createAttemptRecovery(context, dependencies) {
  const { req, targetHost, targetScheme } = context;
  const isPermitted = createRecoveryPermission(req, dependencies.isFallbackModelPermitted);
  const origin = buildFallbackOrigin(context);
  const assessCandidate = createFallbackAssessment({ origin, req, targetHost, targetScheme });
  const observeDecision = createFallbackDecisionObserver({ req, origin });
  const eligibility = getAttemptRecoveryEligibility(context, dependencies);

  // Evaluate candidates only after an eligible failure so skipped-entry
  // evidence is retained even when no candidate is usable.
  const onModelFallback = eligibility ? createModelFallback({
    ...context, ...eligibility, origin, isPermitted,
  }, {
    ...dependencies, assessCandidate, observeDecision,
  }, {
    fallbackTriggered: false, lastDecision: null, exhausted: false,
  }) : null;

  return {
    origin, assessCandidate, observeDecision, isPermitted, onModelFallback,
    fallbackSource: eligibility?.fallbackSource || 'none',
  };
}

module.exports = { createAttemptRecovery };
