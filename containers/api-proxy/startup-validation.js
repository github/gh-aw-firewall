'use strict';

function createListenerReadyGate({
  adaptersToStart,
  oidcInitPromises,
  validateApiKeys,
  fetchStartupModels,
  writeModelsJson,
  validateRequestedModel,
  setKeyValidationComplete,
  setModelFetchComplete,
  logRequest,
  routing,
  catalogueReady,
}) {
  const expectedListeners = adaptersToStart.filter(a => a.participatesInValidation).length;
  let readyListeners = 0;
  let stopping = false;
  let startupComplete = false;
  let startupWork;
  const reportModels = () => {
    writeModelsJson();
    validateRequestedModel();
  };

  function onListenerReady() {
    readyListeners++;
    if (!stopping && readyListeners === expectedListeners) {
      logRequest('info', 'startup_complete', {
        message: `All ${expectedListeners} validation-participating listeners ready, starting key validation`,
      });

      startupWork = Promise.all(oidcInitPromises).then(() => {
        const checks = new Map();
        const fetches = new Map();
        const strict = process.env.AWF_VALIDATE_KEYS?.toLowerCase() === 'strict';
        const validation = validateApiKeys(adaptersToStart, checks).catch((err) => {
          logRequest('error', 'key_validation_error', { message: 'Unexpected error during key validation', error: String(err) });
          setKeyValidationComplete(true);
          return !strict;
        });
        let discoveryComplete = false;
        const reporting = fetchStartupModels(adaptersToStart, fetches).then(() => {
          discoveryComplete = true;
          reportModels();
        }).catch((err) => {
          discoveryComplete = true;
          logRequest('error', 'model_fetch_error', { message: 'Unexpected error fetching startup models', error: String(err) });
          setModelFetchComplete(true);
          writeModelsJson();
        }).catch((err) => {
          logRequest('error', 'model_fetch_error', { message: 'Failed to write startup models', error: String(err) });
        });
        if (routing) {
          (async () => {
            // Implementations without per-provider promises retain the global barrier.
            if (strict || checks.size === 0) {
              if (await validation === false) return;
            }
            if (fetches.size === 0) await reporting;
            if (stopping) return;
            // Failed discovery is terminal: the route owns retry and failure handling.
            await routing.start({
              catalogueReady,
              waitForProvider: provider => Promise.allSettled([checks.get(provider), fetches.get(provider)]),
              onModelListReloaded: () => {
                if (discoveryComplete) reportModels();
              },
            });
          })().catch(() => {
            logRequest('error', 'model_routing_bootstrap_error', { message: 'Private model routing bootstrap failed' });
          });
        }
        return Promise.all([validation, reporting]).then(() => { startupComplete = true; });
      }).catch(() => {
        logRequest('error', 'startup_reporting_error', { message: 'Startup reporting failed' });
      });
    }
  }
  onListenerReady.stop = () => { stopping = true; };
  onListenerReady.drain = () => startupWork;
  onListenerReady.writeIncomplete = () => {
    if (!startupComplete) writeModelsJson(undefined, { startupIncomplete: true });
  };
  return onListenerReady;
}

module.exports = { createListenerReadyGate };
