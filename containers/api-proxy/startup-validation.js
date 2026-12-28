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
}) {
  const expectedListeners = adaptersToStart.filter(a => a.participatesInValidation).length;
  let readyListeners = 0;
  const reportModels = () => {
    writeModelsJson();
    validateRequestedModel();
  };

  return function onListenerReady() {
    readyListeners++;
    if (readyListeners === expectedListeners) {
      logRequest('info', 'startup_complete', {
        message: `All ${expectedListeners} validation-participating listeners ready, starting key validation`,
      });

      Promise.all(oidcInitPromises).then(async () => {
        const checks = new Map();
        const fetches = new Map();
        const strict = process.env.AWF_VALIDATE_KEYS?.toLowerCase() === 'strict';
        const validation = validateApiKeys(adaptersToStart, checks).catch((err) => {
          logRequest('error', 'key_validation_error', { message: 'Unexpected error during key validation', error: String(err) });
          setKeyValidationComplete(true);
          return !strict;
        });
        let isReported = false;
        const reporting = fetchStartupModels(adaptersToStart, fetches).then(() => {
          isReported = true;
          reportModels();
        }).catch((err) => {
          isReported = true;
          logRequest('error', 'model_fetch_error', { message: 'Unexpected error fetching startup models', error: String(err) });
          setModelFetchComplete(true);
          writeModelsJson();
        });
        if (!routing) return;
        if ((strict || !checks.size) && await validation === false) return;
        if (!fetches.size) await reporting;

        // Failed discovery is also terminal: the route owns retry and failure handling.
        await routing.start({
          waitForProvider: provider => Promise.allSettled([checks.get(provider), fetches.get(provider)]),
          onModelListReloaded: () => {
            if (isReported) reportModels();
          },
        });
      }).catch(() => {
        logRequest('error', 'model_routing_bootstrap_error', { message: 'Private model routing bootstrap failed' });
      });
    }
  };
}

module.exports = { createListenerReadyGate };
