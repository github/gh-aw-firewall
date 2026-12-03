'use strict';

/**
 * Shared factory for Google provider adapters (Gemini, Vertex).
 *
 * Both providers support static API keys via `x-goog-api-key` and GCP
 * Workload Identity Federation via a bearer Authorization header.
 */

const { createStandardProviderAdapter } = require('../adapter-factory');
const { bearerAuthHeaders, providerKeyHeaders } = require('./auth-headers');
const { GOOGLE_PROVIDER_SPECS } = require('./google-provider-specs');
const { buildOidcUnavailableScaffold } = require('../oidc-adapter-utils');
const { hasSelectedCloudOidcTarget } = require('./cloud-oidc-init');
const { composeBodyTransforms } = require('../proxy-utils');
const { parseGeminiHostedWebPolicy, makeGeminiHostedWebTransform } = require('../gemini-hosted-web');
const { parseClaudeHostedWebPolicy, makeClaudeHostedWebTransform } = require('../claude-hosted-web');

function isGcpOidcRequested(env) {
  return (env.AWF_AUTH_TYPE || '').trim().toLowerCase() === 'github-oidc'
    && (env.AWF_AUTH_PROVIDER || '').trim().toLowerCase() === 'gcp';
}

function vertexTargetForLocation(location) {
  if (location === 'global') return 'aiplatform.googleapis.com';
  if (location === 'us' || location === 'eu') return `aiplatform.${location}.rep.googleapis.com`;
  return `${location}-aiplatform.googleapis.com`;
}

/**
 * Create a Google provider adapter with static API-key and GCP WIF auth support.
 *
 * @param {Record<string, string|undefined>} env - Environment variables
 * @param {{ bodyTransform?: ((body: Buffer) => (Buffer | null | Promise<Buffer | null>))|null }} [deps={}] - Injected dependencies
 * @param {object} opts
 * @param {string} opts.name                    - Provider slug (e.g. 'gemini')
 * @param {string} opts.label                   - Human-readable provider label
 * @param {number} opts.port                    - Proxy port (e.g. 10003)
 * @param {{ KEY: string, TARGET: string, BASE_PATH: string }} opts.envConstants - Env var name constants
 * @param {string} opts.defaultTarget           - Default upstream hostname
 * @param {string} opts.validationPath          - URL path for health/validation probe
 * @param {string|null} opts.modelsPath         - URL path for models fetch, or null if unsupported
 * @param {string} opts.healthServiceName       - Service name for health response (e.g. 'awf-api-proxy-gemini')
 * @param {string} opts.unconfiguredErrorMessage - Error body when no API key is configured
 * @param {string} opts.healthErrorMessage      - Health error message when not configured
 * @param {((url: string) => string)} [opts.transformRequestUrl] - Optional URL transformer
 * @returns {import('./index').ProviderAdapter}
 */
function createGoogleAuthAdapter(env, deps = {}, opts) {
  const {
    name,
    label,
    port,
    envConstants,
    defaultTarget,
    validationPath,
    modelsPath,
    healthServiceName,
    unconfiguredErrorMessage,
    healthErrorMessage,
    transformRequestUrl,
  } = opts;

  const gcpOidcRequested = isGcpOidcRequested(env);
  const hostedWebPolicy = parseGeminiHostedWebPolicy(env.AWF_GEMINI_HOSTED_WEB_POLICY);
  const geminiTransform = makeGeminiHostedWebTransform(hostedWebPolicy);
  const claudeTransform = name === 'vertex'
    ? makeClaudeHostedWebTransform(parseClaudeHostedWebPolicy(env.AWF_CLAUDE_HOSTED_WEB_POLICY))
    : null;
  const hostedWebTransform = (body, req) => {
    const path = decodeURIComponent(new URL(req?.awfUpstreamPath || req?.url || '/', 'http://localhost').pathname).replace(/\/+$/, '');
    if (claudeTransform && /\/publishers\/anthropic\/models\/[^/:]+:(?:rawPredict|streamRawPredict)$/.test(path)) {
      return claudeTransform(body, req);
    }
    return geminiTransform(body, req);
  };

  return createStandardProviderAdapter(env, deps, {
    envVars: {
      keyEnvVar: envConstants.KEY,
      targetEnvVar: envConstants.TARGET,
      basePathEnvVar: envConstants.BASE_PATH,
    },
    name,
    port,
    defaultTarget,
    prepareConfig: (config) => ({
      ...config,
      bodyTransform: composeBodyTransforms(config.bodyTransform, hostedWebTransform),
    }),
    createOidcAuthOptions: () => ({ skipWhen: !gcpOidcRequested, allowCloudOidc: gcpOidcRequested }),
    createHeaderBuilders: ({ apiKey }) => ({
      buildOidcHeaders: bearerAuthHeaders,
      buildStaticHeaders: () => providerKeyHeaders('x-goog-api-key', apiKey),
    }),
    createAdapterMethodsOptions: ({ authProvider, oidcConfigured, buildStaticHeaders }) => ({
      validationPath,
      validationHeaders: buildStaticHeaders,
      modelsPath,
      modelsFetchHeaders: modelsPath ? buildStaticHeaders : null,
      reflectionExtra: () => ({
        auth_type: oidcConfigured ? `github-oidc/${authProvider}` : 'static-key',
      }),
    }),
    buildAdapterOptions: ({ authProvider, oidcConfigured, oidcProvider }) => {
      // When GCP WIF was requested but could not be initialised (missing
      // ACTIONS_ID_TOKEN_REQUEST_* or workload identity provider), report the
      // incomplete configuration instead of falling through to the
      // static-key-only message.
      const oidcScaffold = buildOidcUnavailableScaffold({
        requested: gcpOidcRequested,
        configured: oidcConfigured,
        unavailableMessage: `${label} OIDC token (${authProvider}) unavailable; retry shortly`,
        unconfiguredMessage: `${label} GCP OIDC requires ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN (permissions: id-token: write) plus AWF_AUTH_GCP_WORKLOAD_IDENTITY_PROVIDER.`,
      });
      return {
        missingCredentialResponse: {
          kind: 'plain_error',
          statusCode: 503,
          message: unconfiguredErrorMessage,
        },
        unconfiguredResponseWhen: oidcScaffold.unconfiguredResponseWhen,
        healthServiceName,
        missingCredentialMessage: healthErrorMessage,
        unavailableWhen: oidcScaffold.unavailableWhen,
        ...(transformRequestUrl !== undefined ? { transformRequestUrl } : {}),
        extra: {
          _oidcProvider: oidcProvider,
          _hostedWebPolicy: hostedWebPolicy,
        },
      };
    },
  });
}

/**
 * Create a Google provider adapter from its declarative spec.
 *
 * Error/health messaging is derived from the spec so each Google-family
 * provider only needs a config entry in GOOGLE_PROVIDER_SPECS.
 *
 * @param {string} providerKey - Key into GOOGLE_PROVIDER_SPECS (e.g. 'gemini')
 * @param {Record<string, string|undefined>} env - Environment variables
 * @param {{ bodyTransform?: ((body: Buffer) => (Buffer | null | Promise<Buffer | null>))|null }} [deps={}] - Injected dependencies
 * @returns {import('./index').ProviderAdapter}
 */
function createGoogleProviderAdapter(providerKey, env, deps = {}) {
  const spec = GOOGLE_PROVIDER_SPECS[providerKey];
  if (!spec) {
    throw new Error(`Unknown Google provider spec: ${providerKey}`);
  }

  const keyEnvVar = spec.envConstants.KEY;
  const vertexOidc = providerKey === 'vertex' && isGcpOidcRequested(env);
  const project = (env.AWF_AUTH_GCP_PROJECT || '').trim();
  const location = (env.AWF_AUTH_GCP_LOCATION || '').trim();
  if (vertexOidc && location && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(location)) {
    throw new Error('Invalid AWF_AUTH_GCP_LOCATION');
  }
  const defaultTarget = vertexOidc && location
    ? vertexTargetForLocation(location)
    : spec.defaultTarget;
  const transformRequestUrl = vertexOidc && project && location
    ? (url) => url.replace(
      /^\/(v1(?:beta1)?)\/(publishers\/google\/models\/[^/?]+:[^/?]+)(\?.*)?$/,
      (_, version, modelPath, query = '') =>
        `/${version}/projects/${encodeURIComponent(project)}/locations/${location}/${modelPath}${query}`,
    )
    : spec.transformRequestUrl;

  const adapter = createGoogleAuthAdapter(env, deps, {
    name: spec.name,
    label: spec.label,
    port: spec.port,
    envConstants: spec.envConstants,
    defaultTarget,
    validationPath: spec.validationPath,
    modelsPath: spec.modelsPath,
    healthServiceName: `awf-api-proxy-${spec.name}`,
    unconfiguredErrorMessage: `${spec.label} proxy not configured (no ${keyEnvVar}). Set ${keyEnvVar} in the AWF runner environment to enable credential isolation.`,
    healthErrorMessage: `${keyEnvVar} not configured in api-proxy sidecar`,
    ...(transformRequestUrl !== undefined ? { transformRequestUrl } : {}),
  });

  if (vertexOidc && !(env[spec.envConstants.TARGET] || '').trim()
      && !(adapter.getOidcProvider() && hasSelectedCloudOidcTarget(env))) {
    const getConfiguredTargetHost = adapter.getTargetHost;
    adapter.getTargetHost = (req) => {
      const match = req?.url?.match(/^\/v1(?:beta1)?\/projects\/[^/]+\/locations\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\/|$)/);
      return match ? vertexTargetForLocation(match[1]) : getConfiguredTargetHost(req);
    };
  }

  return adapter;
}

/**
 * Create a named Google provider adapter factory.
 *
 * @param {string} providerKey - Key into GOOGLE_PROVIDER_SPECS (e.g. 'gemini')
 * @returns {(env: Record<string, string|undefined>, deps?: { bodyTransform?: ((body: Buffer) => (Buffer | null | Promise<Buffer | null>))|null }) => import('./index').ProviderAdapter}
 */
function makeGoogleProviderFactory(providerKey) {
  return (env, deps = {}) => createGoogleProviderAdapter(providerKey, env, deps);
}

const GOOGLE_PROVIDER_ADAPTER_FACTORIES = Object.fromEntries(
  Object.keys(GOOGLE_PROVIDER_SPECS).map((providerKey) => [
    providerKey,
    makeGoogleProviderFactory(providerKey),
  ]),
);

module.exports = {
  createGoogleAuthAdapter,
  createGoogleProviderAdapter,
  makeGoogleProviderFactory,
  GOOGLE_PROVIDER_ADAPTER_FACTORIES,
};
