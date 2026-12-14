'use strict';

const exact = require('../../catalogue-contract/exact-pricing');

function roundCredits(value) {
  return exact.number(value);
}

/** floor(log10(value)) of a positive exact value. */
function decimalExponent(value) {
  let exponent = value.n.toString().length - value.d.toString().length;
  const atLeast = exponent >= 0
    ? value.n >= value.d * 10n ** BigInt(exponent)
    : value.n * 10n ** BigInt(-exponent) >= value.d;
  if (!atLeast) exponent -= 1;
  return exponent;
}

/** `units` at `places` decimals, without trailing zeros. */
function formatCreditUnits(units, places) {
  const scale = 10n ** BigInt(places);
  const fraction = places ? (units % scale).toString().padStart(places, '0').replace(/0+$/, '') : '';
  return fraction ? `${units / scale}.${fraction}` : `${units / scale}`;
}

/**
 * "<used> of <ceiling>", with about three significant digits of the ceiling
 * (300 -> 0 decimals, 25 -> 1, 1 -> 2, 0.0000001 -> 9). Used credits are
 * rounded up and the ceiling down, so a notice never overstates what is
 * left; while the ceiling is not exceeded, used is shown as at most the
 * ceiling.
 */
function formatCreditsUsedOf(used, ceiling) {
  const places = Math.max(0, 2 - decimalExponent(ceiling));
  const scale = 10n ** BigInt(places);
  const ceilingUnits = (ceiling.n * scale) / ceiling.d;
  let usedUnits = (used.n * scale + used.d - 1n) / used.d;
  if (usedUnits > ceilingUnits && exact.compare(used, ceiling) <= 0) usedUnits = ceilingUnits;
  return `${formatCreditUnits(usedUnits, places)} of ${formatCreditUnits(ceilingUnits, places)}`;
}

function buildAiCreditsLimitError(aiCreditsBlockState) {
  const isHardCap = aiCreditsBlockState.hardCap === true;
  return {
    error: {
      type: 'ai_credits_limit_exceeded',
      message: isHardCap
        ? `Hard cap on AI credits reached (${aiCreditsBlockState.totalAiCredits.toFixed(6)} / ${aiCreditsBlockState.maxAiCredits}). This limit is set by the operator and cannot be raised from inside the run.`
        : `Maximum AI credits exceeded (${aiCreditsBlockState.totalAiCredits.toFixed(6)} / ${aiCreditsBlockState.maxAiCredits}).`,
      total_ai_credits: aiCreditsBlockState.totalAiCredits,
      max_ai_credits: aiCreditsBlockState.maxAiCredits,
      hard_cap: isHardCap,
    },
  };
}

module.exports = { roundCredits, formatCreditsUsedOf, buildAiCreditsLimitError };
