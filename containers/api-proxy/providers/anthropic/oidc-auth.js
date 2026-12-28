'use strict';

const { normalizeApiTarget } = require('../../proxy-utils');
const { buildOidcUnavailableScaffold } = require('../../oidc-adapter-utils');
const { AnthropicOidcTokenProvider } = require('../../anthropic-oidc-token-provider');
const { ANTHROPIC_ENV } = require('../../provider-env-constants');
const { bearerAuthHeaders } = require('../auth-headers');
const { OAUTH_API_BETA } = require('./beta-headers');

function createAnthropicOidcProvider(env) {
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
}

function createAnthropicOidcAuth(env) {
  const authType = (env.AWF_AUTH_TYPE || '').trim().toLowerCase();
  const authProvider = (env.AWF_AUTH_PROVIDER || '').trim().toLowerCase();
  const databricksRequested = authType === 'github-oidc' && authProvider === 'databricks';
  const databricksSelected = databricksRequested && !!(env[ANTHROPIC_ENV.TARGET] || '').trim();

  // Track the request even without token env vars so unconfigured responses
  // explain why Anthropic OIDC could not be fully initialised.
  const oidcRequested = authType === 'github-oidc' && authProvider === 'anthropic';

  return {
    oidcRequested,
    createOidcAuthOptions: () => ({
      // Cloud OIDC tokens are only bound to an explicitly configured upstream.
      allowCloudOidc: !!normalizeApiTarget(env[ANTHROPIC_ENV.TARGET]),
      oidcProviderFactory: oidcRequested ? createAnthropicOidcProvider : null,
    }),
    buildOidcHeaders: (token) => bearerAuthHeaders(token, databricksRequested ? undefined : {
      'anthropic-beta': OAUTH_API_BETA,
    }),
    buildUnavailableScaffold: (oidcConfigured) => buildOidcUnavailableScaffold({
      requested: oidcRequested || databricksSelected,
      configured: oidcConfigured,
      unavailableMessage: databricksRequested ? 'Databricks OIDC token unavailable; retry shortly' : 'Anthropic OIDC token unavailable; retry shortly',
      unconfiguredMessage: databricksRequested
        ? 'Databricks OIDC requires an explicit target matching the HTTPS workspace origin; first-party and conflicting targets are refused.'
        : 'Anthropic OIDC requires ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN (permissions: id-token: write).',
    }),
  };
}

module.exports = { createAnthropicOidcAuth };
