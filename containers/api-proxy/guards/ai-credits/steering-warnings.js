'use strict';

const {
  STEERING_DIRECTIVE,
  describeSteeringRank,
  selectSteeringThreshold,
  acknowledgeSteeringThreshold,
  claimSteeringThreshold,
} = require('../steering-thresholds');
const { formatCreditsUsedOf } = require('./steering-format');
const exact = require('../../catalogue-contract/exact-pricing');

function createAiCreditsSteeringWarnings({
  getState,
  throwAccountingFailure,
  getEffectiveAiCreditsCeiling,
  updateAiCreditSteeringThresholds,
  averageRecentRequestCost,
  remainingAiCredits,
}) {
  /**
   * Facts of an AI-credit notice, from the current totals: "247 of 300 AI
   * credits are used; at the current rate about 12 more model requests fit."
   * The estimate is the remaining credits divided by the average cost of the
   * run's recent priced model requests, rounded down, and is left out when no
   * recent request cost anything.
   */
  function buildAiCreditSteeringMessage() {
    const ceiling = getEffectiveAiCreditsCeiling();
    let facts = `${formatCreditsUsedOf(getState().totalAiCredits, ceiling)} AI credits are used`;
    const average = averageRecentRequestCost();
    if (average) {
      const quotient = exact.divide(remainingAiCredits(ceiling), average);
      const requests = Number(quotient.n / quotient.d);
      facts += requests === 0
        ? '; at the current rate less than one more model request fits'
        : `; at the current rate about ${requests} more model ${requests === 1 ? 'request fits' : 'requests fit'}`;
    }
    return `[AWF AI CREDIT WARNING] ${facts}. ${STEERING_DIRECTIVE}`;
  }

  /**
   * @param {string|null} [conversation] - Conversation key; omit for the
   *   run-level notice (each notice once per run).
   */
  function getPendingAiCreditSteeringWarning(conversation = null) {
    try {
      updateAiCreditSteeringThresholds();
    } catch (error) {
      throwAccountingFailure(error);
    }
    const aiCreditsState = getState();
    const rank = selectSteeringThreshold(
      aiCreditsState.steeringDelivery, aiCreditsState.emittedThresholds, conversation);
    if (rank === null) return null;
    let message;
    try {
      message = buildAiCreditSteeringMessage();
    } catch (error) {
      throwAccountingFailure(error);
    }
    return { ...describeSteeringRank(rank), message };
  }

  /**
   * Whether any AI-credit threshold has been crossed in this run, updating the
   * crossed thresholds first. Unlike the run-level pending notices, this stays
   * true after a notice is delivered, since other conversations may still need it.
   */
  function hasCrossedAiCreditSteeringThreshold() {
    try {
      updateAiCreditSteeringThresholds();
    } catch (error) {
      throwAccountingFailure(error);
    }
    return getState().emittedThresholds.size > 0;
  }

  /** @param {number} rank - Notice rank (warning.rank) */
  function acknowledgeAiCreditSteeringWarning(rank) {
    acknowledgeSteeringThreshold(getState().steeringDelivery.pending, rank);
  }

  /** @param {number} rank - Notice rank (warning.rank) */
  function claimAiCreditSteeringWarning(rank, conversation = null) {
    return claimSteeringThreshold(getState().steeringDelivery, rank, conversation);
  }

  return {
    getPendingAiCreditSteeringWarning,
    hasCrossedAiCreditSteeringThreshold,
    acknowledgeAiCreditSteeringWarning,
    claimAiCreditSteeringWarning,
  };
}

module.exports = { createAiCreditsSteeringWarnings };
