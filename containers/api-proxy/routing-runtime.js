/**
 * Production wiring for private model routing in the AWF API proxy.
 *
 * Assembles the routing controller from environment configuration and the live
 * Copilot adapter, then exposes it as a session that startup.js starts once and
 * drains on shutdown.
 *
 * Session lifecycle:
 *   start()            → load the model list again if it is missing → plan → write selection.json
 *   observation        → advisory: record requested vs. selected model per request
 *   shutdown()         → abort in-flight work, drain, then write complete.json
 */

'use strict';

const { parseRoutingConfig } = require('./routing-config');
const { createRoutingError, RoutingError, toRoutingFailure } = require('./routing-errors');
const { ensureModelList } = require('./routing-model-list');
const { runBoundedOperation } = require('./routing-planner');
const { createRoutingObservation } = require('./routing-observation');
const { recordSubagentSelection } = require('./routing-observation-records');
const { createRoutingRouterClient } = require('./routing-router-client');
const {
  buildProductionSubagentClassifier,
  createAdaptivePrice,
  createProductionRoutingController,
  createRoutingObserver,
  defaultRouterTracing,
} = require('./routing-runtime-factories');
const {
  adaptiveJob,
  assertFreshRoutingOutput,
  hasRoutingDecision,
  loadAdaptiveInput,
  loadRoutingConversation,
  loadRoutingSubagents,
  publishRoutingResult,
  readPrivateRoutingJson,
} = require('./routing-runtime-io');
const { createRoutingSessionFailure } = require('./routing-session-failure');
const { getReflectState: deriveReflectState } = require('./routing-session-reflect');
const { createRoutingSessionSubagents } = require('./routing-session-subagents');
const { SUBAGENT_STARTUP_TIMEOUT_MS } = require('./routing-subagents');

/**
 * Build the routing session the proxy owns for the lifetime of the run.
 *
 * Returns null when routing is not configured. The returned object also spreads
 * the observation surface (observeRequest, drain) so callers hold a single
 * routing handle.
 *
 * @returns {object|null}
 */
function createProductionRoutingSession({
  rawConfig = process.env.AWF_ROUTING_CONFIG,
  getAdapter,
  getCopilotAdapter,
  outputDir = '/run/awf-routing/output',
  createController = createProductionRoutingController,
  createSubagents = buildProductionSubagentClassifier,
  observer = createRoutingObserver(),
  fatalExit = code => process.exit(code),
  routerTransport,
  routerTracing = defaultRouterTracing,
  subagentStartupTimeoutMs = SUBAGENT_STARTUP_TIMEOUT_MS,
} = {}) {
  if (rawConfig === undefined) return null;
  let parsedConfig = null;
  let configuredEndpointScope = null;
  let selectorRouterClient = null;
  try {
    parsedConfig = parseRoutingConfig(rawConfig);
    if (parsedConfig) {
      selectorRouterClient = createRoutingRouterClient({
        transport: routerTransport,
        tracing: routerTracing,
      });
      if (parsedConfig.endpoints) {
        configuredEndpointScope = Object.freeze({
          provider: parsedConfig.provider,
          endpoints: parsedConfig.endpoints,
        });
      }
    }
  } catch {
    // Malformed routing config is reported by execute(); /reflect remains callable.
  }
  // Treat unparseable rawConfig as main-agent routing so execute() surfaces the bootstrap failure.
  const hasMainRouting = parsedConfig === null || Boolean(parsedConfig.task);
  const hasSubagents = Boolean(parsedConfig?.subagentsFile);
  const abortController = new AbortController();
  const bootTime = Date.now();
  const deadline = bootTime + 90_000;
  const subagentDeadline = bootTime + subagentStartupTimeoutMs;
  let runPromise;
  let result;
  let mainDone = false;
  let drained = false;

  const subagents = createRoutingSessionSubagents({
    hasSubagents, parsedConfig, createSubagents, readPrivateRoutingJson, publishRoutingResult,
    outputDir, getAdapter, getCopilotAdapter, routerTransport, routerTracing, observer,
    // Keep room for main-agent classification + first primary turn while main routing is active.
    getReservedRuns: () => (hasMainRouting && !mainDone ? 3 : 1),
    subagentDeadline,
  });
  const failureState = createRoutingSessionFailure({
    hasMainRouting, getResult: () => result, observer, publishRoutingResult, outputDir, fatalExit,
  });

  const getSelection = () => hasMainRouting && result?.ok ? result.selection : null;
  const getFailure = () => hasMainRouting
    ? (failureState.getTerminalFailure() || (result && !result.ok ? result.failure : null))
    : null;

  // Agent-visible view of the selection. Advisory: the agent/harness seeds its
  // model, effort, and endpoint from it, but may send any policy-permitted model.
  const getReflectState = () => deriveReflectState(hasMainRouting, getFailure(), getSelection());
  const observation = createRoutingObservation({
    getSelection, recordFailure: failureState.recordFailure, recordSuccess: failureState.recordSuccess, observer,
  });

  async function executeMain(modelListPromise) {
    try {
      const modelList = await modelListPromise;
      assertFreshRoutingOutput(outputDir);
      const controller = createController({ rawConfig, getAdapter, getCopilotAdapter, observer, routerTransport, routerTracing });
      result = await controller.run({ signal: abortController.signal, jobDeadlineMs: deadline, modelList });
      if (result.ok) {
        // The bounded options are host-only; do not attach them to the live selection.
        publishRoutingResult(outputDir, 'selection.json', result.routeOptions
          ? { ...result.selection, routeOptions: result.routeOptions } : result.selection);
      } else {
        subagents.abort();
        publishRoutingResult(outputDir, 'failure.json', result.failure);
      }
    } catch (error) {
      subagents.abort();
      result = Object.freeze({ ok: false, failure: toRoutingFailure(error instanceof RoutingError ? error :
        createRoutingError('routing_configuration_error', 'Private routing bootstrap failed')) });
      try {
        if (!hasRoutingDecision(outputDir)) {
          publishRoutingResult(outputDir, 'failure.json', result.failure);
        }
      } catch {
        // Unpublishable: exit 78 (routing-failure) rather than leave the host
        // waiting on a claim nobody verified.
        fatalExit(78);
      }
    } finally {
      mainDone = true;
    }
    return result;
  }

  async function prepareModelList(waitForProvider, onModelListReloaded, catalogueReady) {
    if (!parsedConfig?.task) return;
    if (waitForProvider || catalogueReady) {
      await runBoundedOperation(() => Promise.all([
        waitForProvider?.(parsedConfig.provider), catalogueReady,
      ]), {
        signal: abortController.signal, deadline, timeoutMs: Infinity,
      });
    }
    return ensureModelList({
      provider: parsedConfig.provider,
      adapter: getAdapter?.(parsedConfig.provider),
      signal: abortController.signal,
      deadline,
      onReloaded: onModelListReloaded,
    });
  }

  async function execute({ onModelListReloaded, waitForProvider, catalogueReady } = {}) {
    const modelList = prepareModelList(waitForProvider, onModelListReloaded, catalogueReady);
    const mainPromise = hasMainRouting ? executeMain(modelList) : Promise.resolve(null);
    // Only roles using the main provider need to wait for its catalogue retry.
    const subagentsPromise = hasSubagents ? subagents.execute(provider =>
      parsedConfig.task && provider === parsedConfig.provider ? modelList
        : Promise.all([waitForProvider?.(provider), catalogueReady])
    ) : Promise.resolve(null);
    const [mainResult, subagentsResult] = await Promise.all([mainPromise, subagentsPromise]);
    return hasMainRouting ? mainResult : subagentsResult;
  }

  return Object.freeze({
    start(options) {
      if (!runPromise) runPromise = execute(options);
      return runPromise;
    },
    async shutdown() {
      subagents.clearDeadlineTimer();
      abortController.abort();
      subagents.abort();
      await runPromise;
      await observation.drain();
      failureState.publishRuntimeFailure();
      drained = true;
    },
    completeShutdown() {
      if (!drained) throw createRoutingError('routing_contract_error', 'Routing shutdown is incomplete');
      if (hasMainRouting && result?.ok) {
        publishRoutingResult(outputDir, 'complete.json', { schema: 'awf-routing-complete/v1' });
      }
    },
    getSelection,
    getFailure,
    getReflectState,
    getSubagentClassification: subagents.getClassification,
    recordSubagentSelection: selection => recordSubagentSelection(observer, selection),
    getConfiguredEndpointScope: () => configuredEndpointScope,
    getSelectorRouterClient: () => selectorRouterClient,
    ...observation,
  });
}

module.exports = {
  adaptiveJob,
  createAdaptivePrice,
  loadAdaptiveInput,
  createProductionRoutingController,
  createRoutingObserver,
  loadRoutingConversation,
  loadRoutingSubagents,
  createProductionRoutingSession,
  readPrivateRoutingJson,
};
