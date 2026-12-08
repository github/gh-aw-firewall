'use strict';

const crypto = require('crypto');
const { performance } = require('perf_hooks');
const { createHostExecutorClient } = require('./host-executor-client');
const { createHostExecutorDiagnostics } = require('./host-executor-diagnostics');
const { createHostExecutorInvocationRunner } = require('./host-executor-invocation');

/**
 * Internal broker adapter. AWF constructs the listener only after trusted
 * prerequisite checks. Repository staging and result files belong to AWF.
 */
function usesHostExecutor(config) {
  return config.executorTransport === 'host'
    || config.executorBackend === 'docker' || config.executorBackend === 'cloud-hypervisor';
}

function createHostExecutorRunner(config, deps = {}) {
  if (!usesHostExecutor(config)
      || !/^[a-z0-9](?:[a-z0-9-]{0,62})$/.test(config.entryId || '')) {
    throw new Error('Invalid trusted host executor configuration');
  }
  const requestTimeoutMs = deps.requestTimeoutMs ?? 4_000;
  const pollMs = deps.pollMs ?? 10_000;
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1
      || !Number.isSafeInteger(pollMs) || pollMs < 1
      || requestTimeoutMs + pollMs > 14_000) {
    throw new Error('Invalid trusted host executor polling bounds');
  }
  const diagnose = createHostExecutorDiagnostics(deps);
  const client = createHostExecutorClient({
    socketPath: config.hostExecutorSocketPath,
    capabilityPath: config.hostExecutorCapabilityPath,
    runId: config.runId,
    timeoutMs: requestTimeoutMs,
    onDiagnostic: diagnose,
  });
  const nowMs = deps.nowMs || (() => performance.now());
  const drainMs = deps.drainMs || 10_000;
  const state = { closed: false };
  const runInvocation = createHostExecutorInvocationRunner({
    client, config, diagnose, nowMs, drainMs, pollMs, state,
  });

  return {
    hostOwned: true,
    async assertAvailable() {
      if (state.closed) throw new Error('Host executor admissions are closed');
      try {
        diagnose({ phase: 'availability', status: 'started' });
        const response = await client.status({
          entryId: config.entryId,
          invocationId: crypto.randomBytes(16).toString('hex'),
        });
        if (!response || response.ok || response.error !== 'unknown-invocation') {
          throw new Error('Host executor did not confirm authenticated startup');
        }
        diagnose({ phase: 'availability', status: 'passed' });
      } catch {
        diagnose({ phase: 'availability', status: 'failed' });
        state.closed = true;
        throw new Error('Enclave host executor is unavailable; no runtime fallback');
      }
    },
    async reconcileRun() {
      diagnose({ phase: 'reconcile', status: state.closed ? 'failed' : 'passed' });
      if (state.closed) throw new Error('Host executor lifecycle is unresolved');
    },
    runInvocation,
  };
}

module.exports = { createHostExecutorRunner, usesHostExecutor };
