'use strict';

function initializeOidcProviders(adapters, logRequest) {
  const oidcInitPromises = [];
  for (const adapter of adapters) {
    if (typeof adapter.getOidcProvider === 'function') {
      const provider = adapter.getOidcProvider();
      if (provider) {
        logRequest('info', 'oidc_startup', {
          message: `Initializing OIDC token provider for ${adapter.name}`,
        });
        oidcInitPromises.push(
          provider.initialize().catch((err) => {
            logRequest('error', 'oidc_startup_failed', {
              adapter: adapter.name,
              error: String(err),
            });
          })
        );
      }
    }
    if (typeof adapter.getAwsOidcProvider === 'function') {
      const awsProvider = adapter.getAwsOidcProvider();
      if (awsProvider) {
        logRequest('info', 'oidc_startup', {
          message: `Initializing AWS OIDC credential provider for ${adapter.name}`,
        });
        oidcInitPromises.push(
          awsProvider.initialize().catch((err) => {
            logRequest('error', 'oidc_startup_failed', {
              adapter: adapter.name,
              provider: 'aws',
              error: String(err),
            });
          })
        );
      }
    }
  }
  return oidcInitPromises;
}

module.exports = { initializeOidcProviders };
