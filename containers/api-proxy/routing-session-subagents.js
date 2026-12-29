'use strict';

const fs = require('fs');
const path = require('path');
const { MAX_SUBAGENTS_FILE_BYTES } = require('./routing-contract');

function createRoutingSessionSubagents({
  hasSubagents, parsedConfig, createSubagents, readPrivateRoutingJson, publishRoutingResult,
  outputDir, getAdapter, getCopilotAdapter, routerTransport, routerTracing, observer,
  getReservedRuns, subagentDeadline,
}) {
  const abortController = new AbortController();
  let classifier = null;
  let deadlineTimer = null;

  function publishReady(status) {
    try {
      if (!fs.existsSync(path.join(outputDir, 'subagents-ready.json'))) {
        publishRoutingResult(outputDir, 'subagents-ready.json', {
          schema: 'awf-routing-subagents-ready/v1',
          status: status === 'ready' ? 'ready' : 'degraded',
        });
      }
    } catch {
      // Non-fatal: host wait degrades cleanly on timeout if readiness cannot be written.
    }
  }

  function clearDeadlineTimer() {
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
  }

  if (hasSubagents) {
    let initialSubagents;
    try {
      initialSubagents = readPrivateRoutingJson(parsedConfig.subagentsFile, MAX_SUBAGENTS_FILE_BYTES);
    } catch {
      initialSubagents = undefined;
    }
    try {
      classifier = createSubagents({
        subagentsFile: parsedConfig.subagentsFile,
        initialSubagents,
        getAdapter,
        getCopilotAdapter,
        routerTransport,
        routerTracing,
        observer,
        getReservedRuns,
      });
    } catch {
      classifier = null;
    }
    // Anchor readiness to proxy boot, even when discovery is slow.
    deadlineTimer = setTimeout(() => {
      deadlineTimer = null;
      abortController.abort();
      publishReady('degraded');
    }, Math.max(0, subagentDeadline - Date.now()));
    deadlineTimer.unref?.();
  }

  async function execute(waitForProvider) {
    let summary = { status: 'degraded' };
    try {
      if (classifier && !abortController.signal.aborted) {
        summary = await classifier.run({
          waitForProvider,
          signal: abortController.signal,
          jobDeadlineMs: subagentDeadline,
        });
      }
    } catch {
      // Sub-agent startup classification is non-fatal; keep degraded readiness.
    } finally {
      clearDeadlineTimer();
    }
    if (!abortController.signal.aborted) {
      publishReady(summary?.status);
    }
    return summary;
  }

  return {
    execute,
    clearDeadlineTimer,
    abort() {
      clearDeadlineTimer();
      abortController.abort();
    },
    getClassification: role => classifier?.get(role) ?? null,
  };
}

module.exports = { createRoutingSessionSubagents };
