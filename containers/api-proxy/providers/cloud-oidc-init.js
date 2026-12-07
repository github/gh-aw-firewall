'use strict';

const {
  createOidcRuntimeAdapterMethods,
  resolveAuthHeadersWithFallback,
} = require('../oidc-adapter-utils');
const { logRequest } = require('../logging');
const {
  matchesTargetOrigin,
  hasSelectedCloudOidcTarget,
  isCloudOidcTargetAllowed,
} = require('./cloud-oidc-target');
const { decideCloudOidcPermit } = require('./cloud-oidc-permit');
const {
  createDatabricksOidcProvider,
  createCloudOidcProvider,
} = require('./cloud-oidc-factories');

const CLOUD_OIDC_PROVIDERS = new Set(['azure', 'aws', 'gcp', 'databricks']);

/**
 * @typedef {object} OidcAuthProvider
 * @property {() => boolean} isReady
 * @property {() => string} getToken
 */

/**
 * Resolve cloud and native OpenAI OIDC providers from environment variables.
 *
 * Cloud providers (Azure/AWS/GCP) are opt-in per adapter: they are only
 * resolved when the caller sets `allowCloudOidc` (the adapter's upstream is the
 * explicitly configured cloud target), `targetHost` passes
 * `isCloudOidcTargetAllowed`, and it matches the selected upstream origin.
 *
 * @param {Record<string, string|undefined>} env
 * @param {{ skipWhen?: boolean, allowOpenAiWif?: boolean, allowCloudOidc?: boolean, targetHost?: string, adapterName?: string }} [options]
 * @returns {{ authProvider: string, oidcProvider: any, awsOidcProvider: any, oidcConfigured: boolean }}
 */
function resolveCloudOidcProviders(env, options = {}) {
  const {
    skipWhen = false,
    allowOpenAiWif = false,
    allowCloudOidc = false,
    targetHost = undefined,
    adapterName = undefined,
  } = options;
  const authType = (env.AWF_AUTH_TYPE || '').trim().toLowerCase();
  const authProvider = (env.AWF_AUTH_PROVIDER || 'azure').trim().toLowerCase();
  let oidcProvider = null;
  let awsOidcProvider = null;

  let databricksConfig, databricksProvider;
  if (authType === 'github-oidc' && authProvider === 'databricks' && !skipWhen) {
    ({ config: databricksConfig, provider: databricksProvider } = createDatabricksOidcProvider(env));
    // Validate even on unbound adapters: incomplete configuration must not fall back to static auth.
  }

  let cloudOidcPermitted = true;
  if (authType === 'github-oidc' && !skipWhen && CLOUD_OIDC_PROVIDERS.has(authProvider)) {
    const decision = decideCloudOidcPermit({
      env,
      authProvider,
      allowCloudOidc,
      targetHost,
      adapterName,
      databricksConfig,
    });
    cloudOidcPermitted = decision.permitted;
    if (decision.logEvent) {
      const { level, event, details } = decision.logEvent;
      logRequest(level, event, details);
    }
  }

  if (authType === 'github-oidc' && !skipWhen && cloudOidcPermitted) {
    if (env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
      if (authProvider === 'databricks') {
        oidcProvider = databricksProvider;
      } else {
        const created = createCloudOidcProvider(authProvider, env, { allowOpenAiWif });
        if (created) {
          oidcProvider = created.oidcProvider || null;
          awsOidcProvider = created.awsOidcProvider || null;
        }
      }
    }
  }

  if (databricksProvider && !oidcProvider) databricksProvider.shutdown();
  return {
    authProvider,
    oidcProvider,
    awsOidcProvider,
    oidcConfigured: !!(oidcProvider || awsOidcProvider),
  };
}

/**
 * Create the OIDC auth bundle for a provider adapter.
 *
 * Bundles provider resolution, runtime adapter methods, and header-resolution
 * helpers into a single call so each provider adapter does not need to repeat
 * the same three-step OIDC setup.
 *
 * @param {Record<string, string|undefined>} env - Environment variables
 * @param {object} [options]
 * @param {string|undefined} [options.staticAuthToken]
 *   Static credential used by `runtimeMethods.isEnabled()`.
 * @param {boolean} [options.skipWhen=false]
 *   Skip cloud OIDC initialisation (e.g. when static auth takes precedence).
 *   Only used when `oidcProviderFactory` is not provided.
 * @param {boolean} [options.allowOpenAiWif=false]
 *   Allow native OpenAI WIF initialization for the OpenAI adapter only.
 * @param {boolean} [options.allowCloudOidc=false]
 *   Bind Azure/AWS/GCP OIDC to this adapter. Set only when the adapter's
 *   upstream is the explicitly configured cloud target.
 * @param {string} [options.targetHost]
 *   The adapter's upstream target, checked by `isCloudOidcTargetAllowed`.
 * @param {string} [options.adapterName]
 *   Adapter name used in refusal logs.
 * @param {((env: Record<string, string|undefined>) => OidcAuthProvider|null|undefined)|null} [options.oidcProviderFactory]
 *   Optional factory for providers that use a custom OIDC token class (e.g.
 *   Anthropic). When provided, takes precedence over `resolveCloudOidcProviders`.
 *   The factory receives `env` and should return a provider instance or
 *   `null`/`undefined` when not configured. Returned providers must implement
 *   `isReady()` and `getToken()`.
 * @returns {{
 *   authProvider: string,
 *   oidcProvider: any,
 *   awsOidcProvider: any,
 *   oidcConfigured: boolean,
 *   runtimeMethods: { isEnabled: () => boolean, getOidcProvider: () => any, getAwsOidcProvider: () => any, getRequestSigner: () => (Function|null) },
 *   validationSkip: () => ({ skip: true, reason: string }|null),
 *   skipModelsFetch: () => boolean,
 *   resolveAuthHeaders: (buildOidcHeaders: (token: string) => Record<string, string>, staticHeaders: Record<string, string>) => Record<string, string>,
 * }}
 */
function createProviderOidcAuth(env, {
  staticAuthToken = undefined,
  skipWhen = false,
  allowOpenAiWif = false,
  allowCloudOidc = false,
  targetHost = undefined,
  adapterName = undefined,
  oidcProviderFactory = null,
} = {}) {
  let authProvider, oidcProvider, awsOidcProvider, oidcConfigured;

  if (typeof oidcProviderFactory === 'function') {
    authProvider = (env.AWF_AUTH_PROVIDER || '').trim().toLowerCase() || 'unknown';
    oidcProvider = oidcProviderFactory(env) || null;
    awsOidcProvider = null;
    oidcConfigured = !!oidcProvider;
  } else {
    ({ authProvider, oidcProvider, awsOidcProvider, oidcConfigured } =
      resolveCloudOidcProviders(env, {
        skipWhen, allowOpenAiWif, allowCloudOidc, targetHost, adapterName,
      }));
  }

  const databricksRequested = !skipWhen && (env.AWF_AUTH_TYPE || '').trim().toLowerCase() === 'github-oidc'
    && authProvider === 'databricks';
  const databricksSelected = databricksRequested && (allowCloudOidc
    || !!(env[`${(adapterName || '').toUpperCase()}_API_TARGET`] || '').trim());
  const runtimeMethods = createOidcRuntimeAdapterMethods({
    staticAuthToken: databricksSelected ? undefined : staticAuthToken,
    oidcProvider,
    awsOidcProvider,
  });

  return {
    authProvider,
    oidcProvider,
    awsOidcProvider,
    oidcConfigured,
    runtimeMethods,

    /** Skip startup validation when OIDC is configured; token is acquired asynchronously. */
    validationSkip() {
      return oidcConfigured
        ? { skip: true, reason: 'OIDC auth; validation via token acquisition' }
        : null;
    },

    /** Skip startup model fetch when OIDC is configured; models fetched after OIDC init. */
    skipModelsFetch() {
      return oidcConfigured;
    },

    /**
     * Resolve auth headers for a request: OIDC when configured, otherwise static.
     *
     * Returns the OIDC-built headers when a bearer-compatible token is available,
     * an empty object when OIDC is configured but the token is not yet ready, or
     * `staticHeaders` when OIDC is not configured at all.
     *
     * @param {(token: string) => Record<string, string>} buildOidcHeaders
     * @param {Record<string, string>} staticHeaders
     * @returns {Record<string, string>}
     */
    resolveAuthHeaders(buildOidcHeaders, staticHeaders) {
      if (databricksSelected && !oidcConfigured) return {};
      return resolveAuthHeadersWithFallback({
        oidcProvider,
        awsOidcProvider,
        buildOidcHeaders,
        staticHeaders,
      });
    },
  };
}

/**
 * Build a shared OIDC/static auth-header resolver for provider adapters.
 *
 * @param {object} options
 * @param {(buildOidcHeaders: (token: string) => Record<string, string>, staticHeaders: Record<string, string>) => Record<string, string>} options.resolveAuthHeaders
 * @param {(token: string) => Record<string, string>} options.buildOidcHeaders
 * @param {() => Record<string, string>} options.buildStaticHeaders
 * @returns {{ resolveHeaders: () => Record<string, string> }}
 */
function createProviderOidcHeaderResolver({
  resolveAuthHeaders,
  buildOidcHeaders,
  buildStaticHeaders,
}) {
  return {
    resolveHeaders() {
      return resolveAuthHeaders(
        buildOidcHeaders,
        buildStaticHeaders(),
      );
    },
  };
}

/**
 * Combined OIDC auth initialisation + header resolver for provider adapters.
 *
 * Eliminates the repeated two-step pattern of calling `createProviderOidcAuth`
 * followed by `createProviderOidcHeaderResolver` in every provider adapter.
 * Providers pass their provider-specific header builders; the common
 * credential-resolution lifecycle is handled once in this function.
 *
 * @param {Record<string, string|undefined>} env - Environment variables
 * @param {object} [oidcAuthOptions] - Options forwarded to createProviderOidcAuth
 * @param {string|undefined} [oidcAuthOptions.staticAuthToken]
 * @param {boolean} [oidcAuthOptions.skipWhen=false]
 * @param {boolean} [oidcAuthOptions.allowOpenAiWif=false]
 * @param {((env: Record<string, string|undefined>) => OidcAuthProvider|null|undefined)|null} [oidcAuthOptions.oidcProviderFactory]
 * @param {object} headerOptions - Provider-specific header builders
 * @param {(token: string) => Record<string, string>} headerOptions.buildOidcHeaders
 * @param {() => Record<string, string>} headerOptions.buildStaticHeaders
 * @returns {{
 *   authProvider: string,
 *   oidcProvider: any,
 *   awsOidcProvider: any,
 *   oidcConfigured: boolean,
 *   runtimeMethods: { isEnabled: () => boolean, getOidcProvider: () => any, getAwsOidcProvider: () => any, getRequestSigner: () => (Function|null) },
 *   validationSkip: () => ({ skip: true, reason: string }|null),
 *   skipModelsFetch: () => boolean,
 *   resolveAuthHeaders: (buildOidcHeaders: (token: string) => Record<string, string>, staticHeaders: Record<string, string>) => Record<string, string>,
 *   resolveHeaders: () => Record<string, string>,
 * }}
 */
function createProviderOidcHeaderStrategy(env, oidcAuthOptions = {}, {
  buildOidcHeaders,
  buildStaticHeaders,
}) {
  const oidcAuth = createProviderOidcAuth(env, oidcAuthOptions);
  const { resolveHeaders } = createProviderOidcHeaderResolver({
    resolveAuthHeaders: oidcAuth.resolveAuthHeaders,
    buildOidcHeaders,
    buildStaticHeaders,
  });
  return { ...oidcAuth, resolveHeaders };
}

module.exports = {
  isCloudOidcTargetAllowed,
  matchesTargetOrigin,
  hasSelectedCloudOidcTarget,
  resolveCloudOidcProviders,
  createProviderOidcAuth,
  createProviderOidcHeaderResolver,
  createProviderOidcHeaderStrategy,
};
