'use strict';

const { normalizeApiTarget } = require('../../proxy-utils');
const {
  validateAuthHeaderEnv,
  buildOidcUnavailableScaffold,
} = require('../../oidc-adapter-utils');
const { AnthropicOidcTokenProvider } = require('../../anthropic-oidc-token-provider');
const { ANTHROPIC_ENV } = require('../../provider-env-constants');
const { bearerAuthHeaders, buildStaticAuthHeaderFn, validateAuthSchemeEnv } = require('../auth-headers');
const { markCredentialHeaders, getHeaderCredentials } = require('../../credential-protection');

const OAUTH_API_BETA = 'oauth-2025-04-20';

function mergeAnthropicBetas(...values) {
  const merged = [];
  const seen = new Set();
  for (const value of values) {
    const normalized = Array.isArray(value) ? value.join(',') : value;
    if (!normalized) continue;
    for (const beta of normalized.split(',').map(item => item.trim()).filter(Boolean)) {
      if (!seen.has(beta)) {
        seen.add(beta);
        merged.push(beta);
      }
    }
  }
  return merged.join(',');
}

function createAnthropicAuth(env) {
  const authHeaderName = validateAuthHeaderEnv(ANTHROPIC_ENV.AUTH_HEADER, env[ANTHROPIC_ENV.AUTH_HEADER], 'x-api-key');
  const staticAuthScheme = validateAuthSchemeEnv(ANTHROPIC_ENV.AUTH_SCHEME, env[ANTHROPIC_ENV.AUTH_SCHEME]);
  const buildStaticAuthHeaders = buildStaticAuthHeaderFn({
    headerName: (env[ANTHROPIC_ENV.AUTH_HEADER] || '').trim() ? authHeaderName : undefined,
    defaultHeaderName: 'x-api-key',
    scheme: staticAuthScheme,
  });
  const authType = (env.AWF_AUTH_TYPE || '').trim().toLowerCase();
  const authProvider = (env.AWF_AUTH_PROVIDER || '').trim().toLowerCase();
  const databricksRequested = authType === 'github-oidc' && authProvider === 'databricks';
  const databricksSelected = databricksRequested && !!(env[ANTHROPIC_ENV.TARGET] || '').trim();

  // Track the request even without token env vars so unconfigured responses
  // explain why Anthropic OIDC could not be fully initialised.
  const oidcRequested = authType === 'github-oidc' && authProvider === 'anthropic';

  return {
    createOidcAuthOptions: () => ({
      // Cloud OIDC tokens are only bound to an explicitly configured upstream.
      allowCloudOidc: !!normalizeApiTarget(env[ANTHROPIC_ENV.TARGET]),
      oidcProviderFactory: oidcRequested ? (env) => {
        const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
        const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
        if (!requestUrl || !requestToken) return null;
        const workspaceId = env.AWF_AUTH_ANTHROPIC_WORKSPACE_ID;
        const tokenEndpoint = (env.AWF_AUTH_ANTHROPIC_TOKEN_URL || '').trim();
        return new AnthropicOidcTokenProvider({
          requestUrl,
          requestToken,
          federationRuleId: env.AWF_AUTH_ANTHROPIC_FEDERATION_RULE_ID,
          organizationId: env.AWF_AUTH_ANTHROPIC_ORGANIZATION_ID,
          serviceAccountId: env.AWF_AUTH_ANTHROPIC_SERVICE_ACCOUNT_ID,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          ...(tokenEndpoint ? { tokenEndpoint } : {}),
          oidcAudience: env.AWF_AUTH_OIDC_AUDIENCE || 'https://api.anthropic.com',
        });
      } : null,
    }),
    createHeaderBuilders: ({ apiKey }) => {
      if (apiKey) buildStaticAuthHeaders(apiKey);
      return {
        buildOidcHeaders: (token) => bearerAuthHeaders(token, databricksRequested ? undefined : {
          'anthropic-beta': OAUTH_API_BETA,
        }),
        buildStaticHeaders: () => buildStaticAuthHeaders(apiKey),
      };
    },
    createAdapterMethodsOptions: ({ apiKey, authProvider, oidcConfigured, oidcProvider, awsOidcProvider, validationSkip, resolveHeaders }) => ({
      validationPath: '/v1/messages',
      validationMethod: 'POST',
      validationBody: '{}',
      validationHeaders: () => {
        const headers = resolveHeaders();
        return markCredentialHeaders({
          ...headers,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        }, getHeaderCredentials(headers));
      },
      validationSkip: () => {
        if (!oidcConfigured) return null;
        if (awsOidcProvider) return validationSkip();
        // After OIDC init, validate using the acquired token
        if (oidcProvider?.isReady()) return null;
        return { skip: true, reason: 'OIDC auth; token not yet available' };
      },
      skipModelsFetch: () => oidcConfigured && !oidcProvider?.isReady(),
      modelsPath: '/v1/models',
      modelsFetchHeaders: () => {
        const headers = resolveHeaders();
        return markCredentialHeaders({
          ...headers,
          'anthropic-version': '2023-06-01',
        }, getHeaderCredentials(headers));
      },
      reflectionExtra: () => ({
        auth_type: oidcConfigured ? `github-oidc/${authProvider}` : (oidcRequested && !apiKey ? 'github-oidc/anthropic' : 'static-key'),
      }),
    }),
    buildAdapterOptions: ({ oidcConfigured }) => {
      const oidcScaffold = buildOidcUnavailableScaffold({
        requested: oidcRequested || databricksSelected,
        configured: oidcConfigured,
        unavailableMessage: databricksRequested ? 'Databricks OIDC token unavailable; retry shortly' : 'Anthropic OIDC token unavailable; retry shortly',
        unconfiguredMessage: databricksRequested
          ? 'Databricks OIDC requires an explicit target matching the HTTPS workspace origin; first-party and conflicting targets are refused.'
          : 'Anthropic OIDC requires ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN (permissions: id-token: write).',
      });
      return {
        missingCredentialResponse: {
          kind: 'provider_not_configured',
          message: 'Credentials for Anthropic (port 10001) are not configured. Set ANTHROPIC_API_KEY to enable this provider.',
        },
        unconfiguredResponseWhen: oidcScaffold.unconfiguredResponseWhen,
        healthServiceName: 'awf-api-proxy-anthropic',
        missingCredentialMessage: 'ANTHROPIC_API_KEY not configured in api-proxy sidecar',
        unavailableWhen: oidcScaffold.unavailableWhen,
      };
    },
    /**
     * Build Anthropic auth headers for this request.
     * Merges in the anthropic-version default and required anthropic-beta
     * values without dropping values already set by the client.
     *
     * @param {{ resolveHeaders: () => Record<string,string>, req: import('http').IncomingMessage }} params
     * @param {{ autoCache: boolean, extendedCacheBeta: string|undefined }} options
     * @returns {Record<string, string>}
     */
    getAuthHeaders({ resolveHeaders, req }, { autoCache, extendedCacheBeta }) {
      const headers = resolveHeaders();

      // OIDC configured but token not yet ready: fail closed so static creds are not leaked.
      if (Object.keys(headers).length === 0) {
        return {};
      }
      const mergedHeaders = markCredentialHeaders({ ...headers }, getHeaderCredentials(headers));
      const authBeta = mergedHeaders['anthropic-beta'];
      delete mergedHeaders['anthropic-beta'];

      if (!req.headers['anthropic-version']) {
        mergedHeaders['anthropic-version'] = '2023-06-01';
      }

      const mergedBeta = mergeAnthropicBetas(
        req.headers['anthropic-beta'],
        authBeta,
        autoCache ? extendedCacheBeta : undefined
      );
      if (authBeta || (autoCache && extendedCacheBeta)) {
        mergedHeaders['anthropic-beta'] = mergedBeta;
      }

      return mergedHeaders;
    },
  };
}

module.exports = { createAnthropicAuth };
