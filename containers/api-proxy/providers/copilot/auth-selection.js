'use strict';

const { URL } = require('url');
const { resolveCopilotCredentials, isGithubCopilotCatalogTarget } = require('../copilot-auth');
const { resolveCopilotByokConfig } = require('../copilot-byok');
const { COPILOT_MODELS_API_VERSION } = require('../copilot-validation');
const { bearerAuthHeaders, tokenAuthHeaders, buildAuthHeaderFn, withCopilotIntegration } = require('../auth-headers');
const { attachCopilotAuthDiagnostic } = require('../../copilot-auth-diagnostics');

const COPILOT_LEGACY_AUTO_API_VERSION = '2025-07-16';
const COPILOT_AUTO_API_VERSION = '2026-08-01';

function getDefaultAutoApiVersion(req, pathname, rawTarget) {
  if (
    req.method !== 'POST'
    || Object.keys(req.headers || {}).some(header => header.toLowerCase() === 'x-github-api-version')
    || !isGithubCopilotCatalogTarget(rawTarget)
  ) {
    return undefined;
  }

  if (pathname === '/auto') return COPILOT_AUTO_API_VERSION;
  if (pathname === '/models/session' || pathname === '/models/session/intent') {
    return COPILOT_LEGACY_AUTO_API_VERSION;
  }
  return undefined;
}

function selectCopilotAuth(env, rawTarget, basePath) {
  const credentials = resolveCopilotCredentials(env, rawTarget);
  const {
    githubToken, apiKey, staticAuthToken, integrationId, integrationIdSource,
    databricksSelected, githubTokenAuthPrefix, authPrefix, inferenceCredentialSource,
  } = credentials;
  const { byokExtraHeaders, byokBodyFieldTransform } = resolveCopilotByokConfig(env, apiKey);

  return {
    ...credentials,
    byokBodyFieldTransform,
    buildOidcHeaders: (token) => withCopilotIntegration(bearerAuthHeaders(token), integrationId),
    buildStaticHeaders: () => withCopilotIntegration(
      buildAuthHeaderFn({ prefix: authPrefix })(staticAuthToken, apiKey ? byokExtraHeaders : undefined),
      integrationId
    ),
    getAuthHeaders({ req, resolveHeaders }) {
      let reqPathname;
      try {
        reqPathname = new URL(req.url, 'http://localhost').pathname;
      } catch {
        reqPathname = req.url || '';
      }

      const isModelsPath = reqPathname === '/models' || reqPathname.startsWith('/models/');
      const useGithubToken = !databricksSelected && isModelsPath && req.method === 'GET' && githubToken;
      attachCopilotAuthDiagnostic(req, {
        env,
        source: useGithubToken ? 'github_token' : inferenceCredentialSource,
        token: useGithubToken ? githubToken : staticAuthToken,
        rawTarget, basePath, integrationIdSource,
      });
      if (useGithubToken) {
        return withCopilotIntegration(tokenAuthHeaders(
          githubTokenAuthPrefix,
          githubToken,
          isGithubCopilotCatalogTarget(rawTarget) ? { 'X-GitHub-Api-Version': COPILOT_MODELS_API_VERSION } : undefined
        ), integrationId);
      }

      const headers = resolveHeaders();
      const autoApiVersion = getDefaultAutoApiVersion(req, reqPathname, rawTarget);
      if (autoApiVersion) headers['X-GitHub-Api-Version'] = autoApiVersion;
      return headers;
    },
  };
}

// Startup discovery for third-party targets must never fall back to GitHub OAuth.
function getByokModelsHeaders(apiKey) {
  return apiKey ? bearerAuthHeaders(apiKey) : null;
}

module.exports = { selectCopilotAuth, getByokModelsHeaders };
