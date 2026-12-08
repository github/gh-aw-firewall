'use strict';

const { performance } = require('perf_hooks');

function createHostExecutorDiagnostics(deps = {}) {
  let sequence = 0;
  const started = performance.now();
  return function diagnose(record) {
    if (!deps.audit || sequence > 4096) return;
    sequence += 1;
    deps.audit.lifecycle('host-executor', {
      sequence, elapsedMs: Math.max(0, Math.round(performance.now() - started)),
      ...(sequence === 4097 ? { phase: 'diagnostics', status: 'limit-reached' } : record),
    });
  };
}

module.exports = { createHostExecutorDiagnostics };
