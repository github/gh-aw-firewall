'use strict';

/**
 * GitHub Copilot provider adapter.
 *
 * Port: 10002
 * Auth: bearer token (COPILOT_GITHUB_TOKEN or COPILOT_PROVIDER_API_KEY)
 * Credentials: COPILOT_GITHUB_TOKEN (GitHub OAuth, higher trust) or COPILOT_PROVIDER_API_KEY (BYOK)
 * Target: COPILOT_API_TARGET  (auto-derived from GITHUB_SERVER_URL if not set)
 * Base path: optional `COPILOT_API_BASE_PATH` for prefixed BYOK routers
 *
 * Special routing: GET /models (and /models/*) always uses COPILOT_GITHUB_TOKEN
 * regardless of which auth mode is active, because the /models endpoint only
 * accepts OAuth tokens, not API keys.
 *
 * BYOK configuration, credentials, and startup validation live in
 * `copilot-byok.js`, `copilot-auth.js`, and `copilot-validation.js`.
 */

const { normalizeBasePath } = require('../proxy-utils');
const { createOidcAwareProviderAdapter } = require('../adapter-factory');
const { deriveCopilotApiTarget, isGithubCopilotCatalogTarget } = require('./copilot-auth');
const { selectCopilotAuth } = require('./copilot/auth-selection');
const { createCopilotBodyTransforms } = require('./copilot/body-transforms');
const { createCopilotModelsMethods } = require('./copilot/models-fetch');
const { COPILOT_ENV } = require('../provider-env-constants');
const { isTokenBrokerEnabled } = require('./token-broker');
const { createCopilotTokenBrokerAdapter } = require('./copilot-token-broker');

/**
 * Create the GitHub Copilot provider adapter.
 *
 * @param {Record<string, string|undefined>} env - Environment variables
 * @param {{ bodyTransform: ((body: Buffer) => Buffer|null)|null }} deps - Injected dependencies
 * @returns {import('./index').ProviderAdapter}
 */
function createCopilotAdapter(env, deps = {}) {
  if (isTokenBrokerEnabled(env)) return createCopilotTokenBrokerAdapter(env, deps);
  const rawTarget = deriveCopilotApiTarget(env);
  const basePath = normalizeBasePath(env[COPILOT_ENV.API_BASE_PATH]);
  const auth = selectCopilotAuth(env, rawTarget, basePath);
  const { githubToken, apiKey, staticAuthToken: authToken, integrationId, integrationIdSource,
    databricksSelected, oidcAuthOptions, reflectionExtra } = auth;
  const { bodyTransform, hostedWebPolicy, hostedWebTransform } = createCopilotBodyTransforms(
    env, deps, rawTarget, basePath, auth.byokBodyFieldTransform,
  );

  // Copilot has dual auth modes (GitHub OAuth vs BYOK) with different validation
  // and model-fetch rules, so we override those two methods while still sharing
  // the common reflection method shape from createAdapterMethods.
  return createOidcAwareProviderAdapter({
    env,
    oidcAuthOptions,
    buildOidcHeaders: auth.buildOidcHeaders,
    buildStaticHeaders: auth.buildStaticHeaders,
    createAdapterMethodsOptions: (context) => {
      const models = createCopilotModelsMethods({ rawTarget, basePath, auth, ...context });
      return {
        apiKey: authToken,
        rawTarget,
        basePath,
        provider: 'copilot',
        port: 10002,
        ...models,
        reflectionConfigured: !!authToken || context.oidcConfigured,
        reflectionModelsPath: models.modelsPath,
        reflectionExtra,
      };
    },
    buildAdapterOptions: ({ authProvider, oidcConfigured, oidcProvider, awsOidcProvider }) => ({
      name: 'copilot',
      port: 10002,
      isManagementPort: false,
      bodyTransform,
      missingCredentialResponse: {
        kind: 'provider_not_configured',
        message: 'Credentials for GitHub Copilot (port 10002) are not configured. Set COPILOT_GITHUB_TOKEN or COPILOT_PROVIDER_API_KEY to enable this provider.',
      },
      unconfiguredResponseWhen: () => (oidcConfigured
        ? {
            kind: 'provider_not_configured',
            message: `Copilot OIDC token (${authProvider}) unavailable; retry shortly`,
            retryable: true,
          }
        : databricksSelected ? {
            kind: 'provider_not_configured',
            message: 'Databricks OIDC requires an explicit target matching the HTTPS workspace origin; first-party and conflicting targets are refused.',
          } : null),
      healthServiceName: 'awf-api-proxy-copilot',
      missingCredentialMessage: 'COPILOT_GITHUB_TOKEN or COPILOT_PROVIDER_API_KEY not configured in api-proxy sidecar',
      unavailableWhen: () => oidcConfigured ? { message: `Copilot OIDC token (${authProvider}) not yet available in api-proxy sidecar` } : null,
      extra: {
        getRoutingProviderIdentity: () => (
          !oidcConfigured && githubToken && !apiKey && isGithubCopilotCatalogTarget(rawTarget)
            ? 'github-copilot'
            : null
        ),
        // Exposed for introspection / testing
        _githubToken: githubToken,
        _apiKey: apiKey,
        _integrationId: integrationId,
        _integrationIdSource: integrationIdSource,
        _rawTarget: rawTarget,
        _basePath: basePath,
        ...(hostedWebPolicy ? { _hostedWebPolicy: hostedWebPolicy, _enforceHostedWeb: hostedWebTransform } : {}),
        _oidcProvider: oidcProvider,
        _awsOidcProvider: awsOidcProvider,
      },
    }),
    getAuthHeaders: auth.getAuthHeaders,
  });
}

module.exports = {
  createCopilotAdapter,
};
