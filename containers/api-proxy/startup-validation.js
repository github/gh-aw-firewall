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

      Promise.all(oidcInitPromises).then(() => {
        const validation = validateApiKeys(adaptersToStart).catch((err) => {
          logRequest('error', 'key_validation_error', { message: 'Unexpected error during key validation', error: String(err) });
          setKeyValidationComplete(true);
        });
        fetchStartupModels(adaptersToStart).then(reportModels).catch((err) => {
          logRequest('error', 'model_fetch_error', { message: 'Unexpected error fetching startup models', error: String(err) });
          setModelFetchComplete(true);
          writeModelsJson();
        }).then(async () => {
          // Routing needs a validated key to reach /models and the fetched
          // catalogue to build candidates, so it waits on both.
          if (routing) {
            await validation;
            await routing.start({ onModelListReloaded: reportModels });
          }
        }).catch(() => {
          logRequest('error', 'model_routing_bootstrap_error', { message: 'Private model routing bootstrap failed' });
        });
      });
    }
  };
}

module.exports = { createListenerReadyGate };
