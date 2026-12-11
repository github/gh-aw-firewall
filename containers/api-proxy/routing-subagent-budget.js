'use strict';

function createAttemptReservation(getMaxRunsState, getReservedRuns) {
  let inFlight = 0;
  return () => {
    const state = getMaxRunsState?.();
    if (state && Number.isInteger(state.maxRuns) &&
        state.invocationCount + inFlight + getReservedRuns() >= state.maxRuns) {
      return null;
    }
    // The proxy charges upstream calls on completion, so concurrent attempts need a reservation.
    inFlight++;
    return () => { inFlight--; };
  };
}

module.exports = { createAttemptReservation };
