'use strict';

const { pinRequestEligibility, proxyEligibilityStore } = require('./model-eligibility');
const { createRoutingError } = require('./routing-errors');
const { DEFAULT_CODING_TIERS } = require('./routing-fallback-order');
const { writeAdaptiveSelection } = require('./routing-persistence');
const {
  finalizeReceipt, persistReceipt, finalizeSelection, finalizeFailure,
} = require('./routing-pipeline-receipts');
const { planRoute, selectRoute } = require('./routing-pipeline-stages');
const { createSystemClock } = require('./routing-planner');
const { createRoutingStages } = require('./routing-stages');

const ROUTING_BOOTSTRAP_TIMEOUT_MS = 90_000;

function createRoutingPipeline(dependencies) {
  const {
    config, planner, catalogue, policy = {}, loadConversation, executor, observer,
    routerIdentity = {}, clock = createSystemClock(), random = Math.random,
    eligibilityStore = proxyEligibilityStore, eligibilityScope, codingTiers = DEFAULT_CODING_TIERS,
    adaptive, priceRoute = () => null, writeAdaptiveReceipt = writeAdaptiveSelection,
  } = dependencies;
  const stageDependencies = {
    config, planner, catalogue, policy, loadConversation, executor, observer,
    routerIdentity, clock, random, codingTiers, adaptive, priceRoute, writeAdaptiveReceipt,
  };

  function pinEligibility(options) {
    const eligibilityRequest = { awfEligibility: eligibilityStore.pin(), awfEligibilityScope: eligibilityScope };
    pinRequestEligibility(eligibilityRequest);
    const startedAt = clock.now();
    const jobDeadline = Number.isFinite(options.jobDeadlineMs) ? options.jobDeadlineMs : Infinity;
    const deadline = Math.min(startedAt + ROUTING_BOOTSTRAP_TIMEOUT_MS, jobDeadline);
    const signal = options.signal;
    return {
      eligibilityRequest, startedAt, deadline, signal, catalogueOverlap: null, modelList: options.modelList,
      stages: createRoutingStages({ signal, deadline, clock, random }),
    };
  }

  return async function execute(options = {}) {
    const state = pinEligibility(options);
    try {
      await planRoute(state, stageDependencies);
      await selectRoute(state, stageDependencies);
      if (state.signal?.aborted) throw createRoutingError('routing_cancelled', 'Model routing was cancelled');
      if (clock.now() >= state.deadline) throw createRoutingError('routing_timeout', 'Model routing exceeded its deadline');
      try {
        finalizeReceipt(state, stageDependencies);
        persistReceipt(state, stageDependencies);
      } catch {
        // A lost receipt costs adaptive routing one sample. It must not cost the run.
      }
      return finalizeSelection(state, stageDependencies);
    } catch (error) {
      return finalizeFailure(error, state, stageDependencies);
    }
  };
}

module.exports = { createRoutingPipeline, ROUTING_BOOTSTRAP_TIMEOUT_MS };
