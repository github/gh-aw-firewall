'use strict';

const fs = require('fs');
const { createProtectedAuditLog } = require('../../bounded-execution/protected-audit');
const { createEnclaveInformationBudgetLedger } = require('../../bounded-execution/sensitivity-ledger');
const { createRealClock } = require('../../bounded-execution/fixed-timing');
const { createRuntimeTelemetry } = require('../script-executor/runtime-telemetry');
const { loadSeedMap } = require('./config');
const { runStartupStage } = require('./startup-diagnostics');
const { createToolCallBudget } = require('./tool-call-budget');

async function initializeRunState(reporter, serverConfig) {
  const { audit, telemetry, clock } = await runStartupStage(
    reporter, 'audit', 'audit-initialization-failed', () => {
      fs.rmSync(serverConfig.readyPath, { force: true });
      return {
        audit: createProtectedAuditLog(serverConfig.auditDir, 'enclave.jsonl'),
        telemetry: createRuntimeTelemetry(serverConfig.auditDir),
        clock: createRealClock(),
      };
    },
  );
  const { runId, seeds } = await runStartupStage(
    reporter, 'seed-map', 'seed-catalog-invalid', () => {
      // Dynamic-only runs have no staged seed catalog.
      const seedData = serverConfig.seedMapEnabled
        ? loadSeedMap(serverConfig.seedMapPath)
        : { runId: serverConfig.runId, seeds: new Map() };
      if (!seedData.runId) throw new Error('Run identity is unavailable');
      return seedData;
    },
  );
  return { audit, telemetry, clock, runId, seeds };
}

async function initializeExecutorState(reporter, serverConfig, seeds) {
  // Both executor kinds share one disclosure budget and serialization lane per run.
  const { ledger, lane } = await runStartupStage(
    reporter, 'executor-state', 'executor-state-initialization-failed', () => ({
      ledger: createEnclaveInformationBudgetLedger(seeds),
      lane: { tail: Promise.resolve() },
    }),
  );
  const hostExecutorAudit = createProtectedAuditLog(serverConfig.auditDir, 'enclave-host-executor.jsonl');
  return { ledger, lane, hostExecutorAudit };
}

function initializeToolBudget(reporter, serverConfig, { runId, audit }) {
  return runStartupStage(reporter, 'tool-budget', 'tool-budget-initialization-failed', () => {
    const budget = createToolCallBudget({
      maxToolCalls: serverConfig.maxToolCalls,
      runId,
      statePath: serverConfig.toolCallBudgetPath,
    });
    if (budget) audit.lifecycle('tool-call-cap', `max=${budget.limit} used=${budget.used()}`);
    return budget;
  });
}

module.exports = { initializeRunState, initializeExecutorState, initializeToolBudget };
