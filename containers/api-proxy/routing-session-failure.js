'use strict';

const { createRoutingError, toRoutingFailure } = require('./routing-errors');

function createRoutingSessionFailure({ hasMainRouting, getResult, observer, publishRoutingResult, outputDir, fatalExit }) {
  let terminalFailure;
  let pendingFailure;

  // A failure remains provisional until observation drains; a later success can recover it.
  function recordFailure(code) {
    pendingFailure = toRoutingFailure(createRoutingError(code, 'Routed execution failed'));
  }

  function publishRuntimeFailure() {
    if (!hasMainRouting || !pendingFailure || terminalFailure || !getResult()?.ok) return;
    terminalFailure = pendingFailure;
    try {
      observer.record({ stage: 'failure', phase: 'primary', code: terminalFailure.code });
    } catch {
      // Observability must not change the routing decision or the live response.
    }
    try {
      publishRoutingResult(outputDir, 'runtime-failure.json', terminalFailure);
    } catch {
      // Fail closed rather than leave the host waiting on an unverified claim.
      fatalExit(78);
    }
  }

  return {
    recordFailure,
    recordSuccess: () => { pendingFailure = null; },
    publishRuntimeFailure,
    getTerminalFailure: () => terminalFailure,
  };
}

module.exports = { createRoutingSessionFailure };
