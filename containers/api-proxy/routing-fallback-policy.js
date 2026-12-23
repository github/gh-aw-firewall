'use strict';

const { getCatalogueLoader } = require('./catalogue-loader');
const { getModelMultiplierCapBlockState } = require('./guards/max-model-multiplier-guard');
const { toRoutingError } = require('./routing-errors');
const { ensureActive } = require('./routing-planner');
const { createSelection } = require('./routing-selection-receipts');
const { rankTierFallbackPool } = require('./tier-model-selector');

const ROUTER_METADATA = Object.freeze({ selectionSource: 'router', fallbackReason: null, fallbackTier: null });

// Any ranking failure falls back to coding tiers, so a new error can't stop a run that is still active.
function resolveRouterFallback(error, { signal, clock, deadline }) {
  ensureActive(signal, deadline, clock);
  return toRoutingError(error).code;
}

function createFallbackCandidates(pool, { objective, classification, codingTiers, fallbackReason }) {
  return rankTierFallbackPool(pool, {
    objective,
    classification,
    codingTiers,
    applyPreflight: false,
  }).map(entry => ({
    choice: entry.choice,
    metadata: { selectionSource: 'fallback', fallbackReason, fallbackTier: entry.tier },
  }));
}

// The cap matches native wire IDs, not router IDs.
function withinModelCap({ id }, pool) {
  const { wireModel, provider } = pool.byId[id];
  return !getModelMultiplierCapBlockState(wireModel, provider);
}

function createGuardedSelection({ pool, executor, runPhase, eligibilityRequest, assertActive }) {
  const checkedChoices = new Map();
  const pricingCache = new Map();
  let firstChoiceError = null;
  let pinnedPricingCatalogue;
  let hasPinnedPricingCatalogue = false;
  const getPinnedPricingCatalogue = () => {
    if (!hasPinnedPricingCatalogue) {
      pinnedPricingCatalogue = getCatalogueLoader().capture();
      hasPinnedPricingCatalogue = true;
    }
    return pinnedPricingCatalogue;
  };

  async function checkChoice(choice, metadata) {
    if (checkedChoices.has(choice.id)) {
      return checkedChoices.get(choice.id);
    }
    const candidateSelection = createSelection(choice, pool.byId[choice.id], metadata);
    const awfCatalogue = getPinnedPricingCatalogue();
    try {
      await runPhase(({ signal: phaseSignal }) =>
        executor.checkBeforePrimary({
          selection: candidateSelection, signal: phaseSignal, awfEligibility: eligibilityRequest.awfEligibility,
          awfEligibilityScope: eligibilityRequest.awfEligibilityScope, awfCatalogue, awfPricingCache: pricingCache,
        }));
      const passed = { ok: true, choice, selection: candidateSelection };
      checkedChoices.set(choice.id, passed);
      return passed;
    } catch (error) {
      assertActive();
      // Run-wide limits are checked first and reject every model, so the first error names the limit.
      const rejection = toRoutingError(error);
      firstChoiceError ||= rejection;
      const rejected = { ok: false, error: rejection };
      checkedChoices.set(choice.id, rejected);
      return rejected;
    }
  }

  async function selectFirstPassing(candidates) {
    for (const { choice, metadata } of candidates) {
      const result = await checkChoice(choice, metadata);
      if (result.ok) return { choice: result.choice, selection: result.selection };
    }
    return null;
  }

  return {
    checkedChoices,
    checkChoice,
    selectFirstPassing,
    getPinnedPricingCatalogue,
    getFirstChoiceError: () => firstChoiceError,
  };
}

module.exports = {
  ROUTER_METADATA,
  createFallbackCandidates,
  createGuardedSelection,
  resolveRouterFallback,
  withinModelCap,
};
