'use strict';

const {
  CLASSIFIER_ATTEMPT_TIMEOUT_MS, CLASSIFIER_MAX_ATTEMPTS, PURPOSE, ROUTER_PHASE_RESERVE_MS,
} = require('./routing-classifier-attempts');
const { createRoutingPipeline, ROUTING_BOOTSTRAP_TIMEOUT_MS } = require('./routing-controller-pipeline');

function createRoutingController(dependencies) {
  const execute = createRoutingPipeline(dependencies);
  let runPromise;

  return Object.freeze({
    run(options) {
      if (!runPromise) runPromise = execute(options);
      return runPromise;
    },
  });
}

module.exports = {
  CLASSIFIER_ATTEMPT_TIMEOUT_MS,
  CLASSIFIER_MAX_ATTEMPTS,
  PURPOSE,
  ROUTER_PHASE_RESERVE_MS,
  ROUTING_BOOTSTRAP_TIMEOUT_MS,
  createRoutingController,
};
