'use strict';

const { routingPairName, shortlistPrimaryOptions } = require('./routing-candidates');
const { createRoutingError, RoutingError, toRoutingFailure } = require('./routing-errors');
const { withinModelCap } = require('./routing-fallback-policy');
const { recordSelection, recordFailure } = require('./routing-observation-records');
const { finalizeAdaptiveReceipt, modelEffortPair } = require('./routing-selection-receipts');
const { deepFreezeJson } = require('./routing-stages');

function finalizeReceipt(state, dependencies) {
  const { adaptive } = dependencies;
  if (!adaptive) return;
  state.adaptiveReceipt = finalizeAdaptiveReceipt({
    adaptive, receipt: state.adaptiveReceipt, hasValidSummary: state.hasValidSummary,
    winningPair: state.adaptiveReceipt ? undefined : routingPairName(state.pool.byId[state.winner.choice.id]),
    route: state.route,
  });
}

function persistReceipt(state, dependencies) {
  const { adaptive, writeAdaptiveReceipt } = dependencies;
  if (adaptive) writeAdaptiveReceipt(state.adaptiveReceipt);
}

function finalizeSelection(state, dependencies) {
  const { config, observer, clock } = dependencies;
  const {
    winner: { choice: selectedChoice, selection }, adaptiveReceipt, adaptiveOrdinaryChoice,
    resolvedTopKRank, checkedChoices, pool, classification, successfulClassifier,
    rawCapabilities, route, conversation, degradedReason, actualAttempts, catalogueOverlap, modelList, startedAt,
  } = state;
  const useAdaptiveRouteOptions = Boolean(adaptiveReceipt && adaptiveReceipt.role !== 'ordinary');
  let routeOptions;
  if (selection.selection_source === 'router' && config.topK !== undefined && resolvedTopKRank) {
    const startIndex = useAdaptiveRouteOptions
      ? 0
      : resolvedTopKRank.findIndex(choice => choice.id === selectedChoice.id);
    const remainingRank = startIndex >= 0 ? resolvedTopKRank.slice(startIndex) : resolvedTopKRank;
    const permitted = useAdaptiveRouteOptions
      ? remainingRank.filter(choice => checkedChoices.get(choice.id)?.ok === true)
      : remainingRank.filter(choice => checkedChoices.get(choice.id)?.ok !== false && withinModelCap(choice, pool));
    routeOptions = deepFreezeJson({
      ordinaryPick: modelEffortPair(useAdaptiveRouteOptions ? adaptiveOrdinaryChoice : selectedChoice),
      options: shortlistPrimaryOptions(permitted, config.topK).map(modelEffortPair),
    });
  }
  recordSelection(observer, {
    config, selection, classification, successfulClassifier, rawCapabilities, route,
    conversation, degradedReason, actualAttempts, pool, catalogueOverlap, modelList, clock, startedAt,
  });
  return Object.freeze({
    ok: true, selection,
    ...(routeOptions ? { routeOptions } : {}),
    ...(adaptiveReceipt ? { adaptiveReceipt } : {}),
    degradedClassification: classification === null,
    ...(degradedReason ? { degradedReason } : {}),
  });
}

function finalizeFailure(error, state, dependencies) {
  const { config, observer, clock } = dependencies;
  const normalized = error instanceof RoutingError
    ? error
    : createRoutingError('routing_configuration_error', 'Model routing failed before selection');
  const failure = toRoutingFailure(normalized);
  recordFailure(observer, {
    config, failure, catalogueOverlap: state.catalogueOverlap, modelList: state.modelList, clock, startedAt: state.startedAt,
  });
  return Object.freeze({ ok: false, failure });
}

module.exports = { finalizeReceipt, persistReceipt, finalizeSelection, finalizeFailure };
