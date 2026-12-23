'use strict';

const { cachedModels, keyValidationResults, refreshProviderModelsForResolution } = require('./key-validation');
const { isNativeAdapter } = require('./routing-catalogue');
const { createSystemClock, runBoundedOperation } = require('./routing-planner');

const MODEL_LIST_RETRY_DELAY_MS = 2_000;

function describeModelList(provider) {
  const models = cachedModels[provider];
  if (Array.isArray(models) && models.length > 0) return 'loaded';
  if (keyValidationResults[provider]?.status === 'auth_rejected') return 'auth_rejected';
  return Array.isArray(models) ? 'empty' : 'error';
}

/**
 * Ask the routed provider for its model list once more when startup discovery left none.
 * Call after key validation, which is what tells a rejected credential from a brief failure.
 *
 * @returns {Promise<{ attempts: number, result: string }|undefined>} How the list loaded, or
 *   undefined when the provider is not configured and so was never asked.
 */
async function ensureModelList({ provider, adapter, signal, deadline, onReloaded, clock = createSystemClock() }) {
  if (!isNativeAdapter(adapter, provider)) return undefined;
  let attempts = 1;
  if (['empty', 'error'].includes(describeModelList(provider))) {
    try {
      await runBoundedOperation(async ({ signal: retrySignal }) => {
        await clock.sleep(MODEL_LIST_RETRY_DELAY_MS, retrySignal);
        attempts = 2;
        await refreshProviderModelsForResolution(provider);
        // A list that arrives after routing gave up must not contradict the recorded failure.
        if (!retrySignal.aborted) onReloaded?.();
      }, { signal, deadline, clock, timeoutMs: deadline - clock.now() });
    } catch {
      // Routing runs next and reports a missing list, cancellation, or expired deadline itself.
    }
  }
  return { attempts, result: describeModelList(provider) };
}

module.exports = { MODEL_LIST_RETRY_DELAY_MS, ensureModelList };
