'use strict';

const { CANONICAL_ERROR_RESPONSE_JSON } = require('../../bounded-execution/finite-disclosure');
const { waitForBucket } = require('../../bounded-execution/fixed-timing');

function createExecutorAdmission({
  config, audit, clock, state, lane, runner, timing, emitInvocationTelemetry,
  uniformTiming, responseJitterSource,
}) {
  let invocationsUsed = 0;

  function rejectExhausted(safeRespond) {
    timing(undefined, clock.nowMs(), { phase: 'admission', status: 'rejected',
      reason: 'invocation-count-exhausted' });
    audit.failure('budget', 'invocation-count-exhausted', `max=${config.maxInvocations}`);
    emitInvocationTelemetry('invocation-count-exhausted');
    if (!uniformTiming) {
      safeRespond(CANONICAL_ERROR_RESPONSE_JSON);
      return Promise.resolve();
    }

    const queued = lane.tail.then(async () => {
      const startMs = clock.nowMs();
      await waitForBucket(startMs, clock.nowMs() - startMs, clock, responseJitterSource);
      safeRespond(CANONICAL_ERROR_RESPONSE_JSON);
    });
    lane.tail = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  // Return a completion promise for a rejection, or null to dispatch.
  function reserve(safeRespond) {
    if (!state.accepting || lane.closed) {
      timing(undefined, clock.nowMs(), { phase: 'admission', status: 'rejected',
        reason: 'admissions-closed', accepting: state.accepting, laneClosed: lane.closed === true });
      safeRespond(CANONICAL_ERROR_RESPONSE_JSON);
      return Promise.resolve();
    }

    // Reserve synchronously before queueing: the cap counts responses, not
    // launches, so even a later rejection consumes the slot independently of the bit ledger.
    if (invocationsUsed >= config.maxInvocations) return rejectExhausted(safeRespond);
    invocationsUsed += 1;
    return null;
  }

  function canStart(signal, safeRespond) {
    if (!state.accepting || lane.closed || (runner.hostOwned && signal?.aborted)) {
      timing(undefined, clock.nowMs(), { phase: 'admission', status: 'rejected',
        reason: signal?.aborted ? 'cancelled' : 'admissions-closed',
        accepting: state.accepting, laneClosed: lane.closed === true, aborted: signal?.aborted === true });
      safeRespond(CANONICAL_ERROR_RESPONSE_JSON);
      return false;
    }
    return true;
  }

  return {
    reserve,
    canStart,
    get invocationsUsed() {
      return invocationsUsed;
    },
  };
}

module.exports = { createExecutorAdmission };
