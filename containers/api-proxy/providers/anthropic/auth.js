'use strict';

const { validateAuthHeaderEnv } = require('../../oidc-adapter-utils');
const { ANTHROPIC_ENV } = require('../../provider-env-constants');
const { buildStaticAuthHeaderFn, validateAuthSchemeEnv } = require('../auth-headers');
const { markCredentialHeaders, getHeaderCredentials } = require('../../credential-protection');
const { mergeAnthropicBetas } = require('./beta-headers');
const { createAnthropicOidcAuth } = require('./oidc-auth');

function createAnthropicAuth(env) {
  const authHeaderName = validateAuthHeaderEnv(ANTHROPIC_ENV.AUTH_HEADER, env[ANTHROPIC_ENV.AUTH_HEADER], 'x-api-key');
  const staticAuthScheme = validateAuthSchemeEnv(ANTHROPIC_ENV.AUTH_SCHEME, env[ANTHROPIC_ENV.AUTH_SCHEME]);
  const buildStaticAuthHeaders = buildStaticAuthHeaderFn({
    headerName: (env[ANTHROPIC_ENV.AUTH_HEADER] || '').trim() ? authHeaderName : undefined,
    defaultHeaderName: 'x-api-key',
    scheme: staticAuthScheme,
  });
  const oidc = createAnthropicOidcAuth(env);

  return {
    createOidcAuthOptions: oidc.createOidcAuthOptions,
    createHeaderBuilders: ({ apiKey }) => {
      if (apiKey) buildStaticAuthHeaders(apiKey);
      return {
        buildOidcHeaders: oidc.buildOidcHeaders,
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
        auth_type: oidcConfigured ? `github-oidc/${authProvider}` : (oidc.oidcRequested && !apiKey ? 'github-oidc/anthropic' : 'static-key'),
      }),
    }),
    buildAdapterOptions: ({ oidcConfigured }) => ({
      ...oidc.buildUnavailableScaffold(oidcConfigured),
      missingCredentialResponse: {
        kind: 'provider_not_configured',
        message: 'Credentials for Anthropic (port 10001) are not configured. Set ANTHROPIC_API_KEY to enable this provider.',
      },
      healthServiceName: 'awf-api-proxy-anthropic',
      missingCredentialMessage: 'ANTHROPIC_API_KEY not configured in api-proxy sidecar',
    }),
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
