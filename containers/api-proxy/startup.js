'use strict';

const { initializeOidcProviders } = require('./startup-oidc');
const { createListenerReadyGate } = require('./startup-validation');
const { createGracefulShutdown } = require('./startup-shutdown');

function bootPrimary({
  registeredAdapters,
  createProviderServer,
  validateApiKeys,
  fetchStartupModels,
  writeModelsJson,
  validateRequestedModel,
  setKeyValidationComplete,
  setModelFetchComplete,
  closeLogStream,
  otelShutdown,
  logRequest,
  HTTPS_PROXY,
  routing,
  catalogue,
}) {
  const catalogueReady = catalogue?.start();
  logRequest('info', 'startup', {
    message: 'Starting AWF API proxy sidecar',
    squid_proxy: HTTPS_PROXY || 'not configured',
    providers_configured: registeredAdapters.filter(a => a.isEnabled()).map(a => a.name),
  });

  const oidcInitPromises = initializeOidcProviders(registeredAdapters, logRequest);
  const adaptersToStart = registeredAdapters.filter(a => a.alwaysBind || a.isEnabled());
  const startedServers = [];
  const onListenerReady = createListenerReadyGate({
    adaptersToStart, oidcInitPromises, validateApiKeys, fetchStartupModels,
    writeModelsJson, validateRequestedModel, setKeyValidationComplete,
    setModelFetchComplete, logRequest, routing, catalogueReady,
  });

  for (const adapter of adaptersToStart) {
    const server = createProviderServer(adapter, catalogueReady);
    startedServers.push(server);
    server.listen(adapter.port, '0.0.0.0', () => {
      logRequest('info', 'server_start', {
        message: `${adapter.name} proxy listening on port ${adapter.port}`,
        target: adapter.isEnabled() ? adapter.getTargetHost() : '(not configured)',
      });
      if (adapter.isEnabled() && adapter.getTargetScheme && adapter.getTargetScheme() === 'http') {
        logRequest('warn', 'insecure_api_target', {
          message: `${adapter.name} target is configured with an explicit http:// scheme; ` +
            'the provider credential injected by this sidecar will be sent in cleartext to that host.',
          target: adapter.getTargetHost(),
        });
      }
      if (adapter.participatesInValidation) {
        onListenerReady();
      }
    });
  }

  const shutdownGracefully = createGracefulShutdown({
    catalogue, routing, startup: onListenerReady, startedServers, registeredAdapters, closeLogStream, otelShutdown, logRequest,
  });

  process.on('SIGTERM', async () => shutdownGracefully('SIGTERM'));
  process.on('SIGINT', async () => shutdownGracefully('SIGINT'));
}

module.exports = {
  bootPrimary,
};
