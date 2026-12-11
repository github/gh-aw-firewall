'use strict';

const { createAttemptReservation } = require('./routing-subagent-budget');

test('counts outstanding attempts until release and reads the current upstream budget', () => {
  const state = { invocationCount: 0, maxRuns: 2 };
  const reserveAttempt = createAttemptReservation(() => state, () => 1);
  const release = reserveAttempt();
  expect(reserveAttempt()).toBeNull();

  release();
  const releaseRetry = reserveAttempt();
  state.invocationCount++;
  releaseRetry();
  expect(reserveAttempt()).toBeNull();
});
