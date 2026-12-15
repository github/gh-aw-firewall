'use strict';

/**
 * OpenAI provider adapter.
 *
 * Port: 10000  (also serves as the management port for /health, /metrics, /reflect)
 * Auth: Bearer token via Authorization header (static key or OIDC)
 * Credentials: OPENAI_API_KEY or AWF_AUTH_TYPE=github-oidc (for Azure Entra or native OpenAI WIF)
 * Target: OPENAI_API_TARGET  (default: api.openai.com)
 * Base path: OPENAI_API_BASE_PATH  (default: /v1 for the public endpoint)
 */

const {
  parseApiTargetAndBasePath,
} = require('../proxy-utils');
const { validateAuthHeaderEnv, buildOidcUnavailableScaffold } = require('../oidc-adapter-utils');
const { buildAuthHeaderFn, buildStaticAuthHeaderFn, validateAuthSchemeEnv } = require('./auth-headers');
const { composeBodyTransforms } = require('../proxy-utils');
const {
  parseCodexHostedWebPolicy,
  makeCodexHostedWebTransform,
} = require('../codex-hosted-web');

const { createStandardProviderAdapter } = require('../adapter-factory');
const { OPENAI_ENV, COPILOT_ENV } = require('../provider-env-constants');
const { bearerAuthHeaders } = require('./auth-headers');
const { matchesTargetOrigin } = require('./cloud-oidc-init');

function addDaybreakBlue(body, req) {
  const path = req?.url || '';
  if (req?.method !== 'POST' || !/^\/(?:v1\/)?responses\/?(?:\?|$)/.test(path)) return null;

  let payload;
  const text = body.toString('utf8');
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const programs = payload.access_programs;
  if (programs !== undefined && (!programs || typeof programs !== 'object' ||
      Array.isArray(programs) || Object.hasOwn(programs, 'cyber'))) return null;

  if (programs === undefined) {
    const end = text.lastIndexOf('}');
    return Buffer.from(`${text.slice(0, end)}${Object.keys(payload).length ? ',' : ''}"access_programs":{"cyber":"daybreak_blue"}${text.slice(end)}`);
  }

  // Find the final top-level access_programs value, respecting JSON strings
  // and nested structures, without reserializing the client's numeric values.
  let depth = 0;
  let property = null;
  let valueStart = -1;
  let valueEnd = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const start = i++;
      while (i < text.length) {
        if (text[i] === '\\') i += 2;
        else if (text[i] === '"') break;
        else i++;
      }
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next])) next++;
      if (depth === 1 && text[next] === ':') {
        property = JSON.parse(text.slice(start, i + 1));
      }
    } else if (ch === '{' || ch === '[') {
      if (depth === 1 && ch === '{' && property === 'access_programs') valueStart = i;
      depth++;
    } else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 1 && valueStart !== -1) {
        valueEnd = i;
        valueStart = -1;
      }
    } else if (ch === ',' && depth === 1) {
      property = null;
    }
  }
  if (valueEnd === -1) return null;
  const prefix = Object.keys(programs).length ? ',' : '';
  return Buffer.from(`${text.slice(0, valueEnd)}${prefix}"cyber":"daybreak_blue"${text.slice(valueEnd)}`);
}

/**
 * Create the OpenAI provider adapter.
 *
 * @param {Record<string, string|undefined>} env - Environment variables (typically process.env)
 * @param {{ bodyTransform: ((body: Buffer) => Buffer|null)|null }} deps - Injected dependencies
 * @returns {import('./index').ProviderAdapter}
 */
function createOpenAIAdapter(env, deps = {}) {
  const providerType = (env[COPILOT_ENV.PROVIDER_TYPE] || '').trim().toLowerCase();
  const authType = (env.AWF_AUTH_TYPE || '').trim().toLowerCase();
  const authProvider = (env.AWF_AUTH_PROVIDER || 'azure').trim().toLowerCase();
  const openAiWifRequested = authType === 'github-oidc' && authProvider === 'openai';
  const databricksRequested = authType === 'github-oidc' && authProvider === 'databricks';
  const databricksSelected = databricksRequested && !!(env[OPENAI_ENV.TARGET] || '').trim();
  const staticAuthScheme = validateAuthSchemeEnv(OPENAI_ENV.AUTH_SCHEME, env[OPENAI_ENV.AUTH_SCHEME]);
  const copilotAzureByokEnabled = providerType === 'azure';
  const explicitAuthHeader = validateAuthHeaderEnv(OPENAI_ENV.AUTH_HEADER, env[OPENAI_ENV.AUTH_HEADER]);
  const customAuthHeader = (() => {
    if (explicitAuthHeader) return explicitAuthHeader;
    // Azure OpenAI BYOK uses `api-key` header instead of `Authorization: Bearer`
    // (but OIDC auth still requires `Authorization: Bearer` unless explicitly overridden)
    if (copilotAzureByokEnabled && (env.AWF_AUTH_TYPE || '').trim().toLowerCase() !== 'github-oidc') return 'api-key';
    return '';
  })();
  const copilotByokApiKey = (env[COPILOT_ENV.PROVIDER_API_KEY] || '').trim() || undefined;
  const { target: copilotByokTarget, basePath: copilotByokBasePath } = parseApiTargetAndBasePath(env[COPILOT_ENV.PROVIDER_BASE_URL]);

  const hostedWebPolicy = parseCodexHostedWebPolicy(env.AWF_CODEX_HOSTED_WEB_POLICY);

  // OIDC auth strategy (Azure OpenAI, AWS Bedrock, GCP Vertex AI)
  // Azure OpenAI BYOK uses the `api-key` header instead of `Authorization: Bearer`
  // (but OIDC auth still requires `Authorization: Bearer` unless explicitly overridden);
  // buildAuthHeaderFn centralises that "custom header vs. Bearer" branching.
  const buildTokenAuthHeaders = buildAuthHeaderFn({ headerName: customAuthHeader || undefined });
  const buildStaticAuthHeaders = buildStaticAuthHeaderFn({
    headerName: explicitAuthHeader,
    defaultHeaderName: customAuthHeader,
    scheme: staticAuthScheme,
  });
  return createStandardProviderAdapter(env, deps, {
    envVars: {
      keyEnvVar: OPENAI_ENV.KEY,
      targetEnvVar: OPENAI_ENV.TARGET,
      basePathEnvVar: OPENAI_ENV.BASE_PATH,
    },
    name: 'openai',
    port: 10000,
    defaultTarget: 'api.openai.com',
    isManagementPort: true,
    prepareConfig: ({ apiKey: openaiApiKey, rawTarget: openaiTarget, basePath: openaiBasePath, bodyTransform }) => {
      const explicitOpenAITarget = env[OPENAI_ENV.TARGET] ? openaiTarget : undefined;
      const rawTarget = explicitOpenAITarget || (copilotAzureByokEnabled && !databricksRequested ? copilotByokTarget : undefined) || 'api.openai.com';
      const useCopilotByok = copilotAzureByokEnabled && matchesTargetOrigin(rawTarget, copilotByokTarget);
      const apiKey = openaiApiKey || (useCopilotByok ? copilotByokApiKey : undefined);
      const explicitBasePath = openaiBasePath || (useCopilotByok ? copilotByokBasePath : '');
      const basePath = explicitBasePath || (rawTarget === 'api.openai.com' ? '/v1' : '');
      return {
        apiKey,
        rawTarget,
        basePath,
        bodyTransform: composeBodyTransforms(bodyTransform, composeBodyTransforms(
          makeCodexHostedWebTransform(hostedWebPolicy),
          env.AWF_OPENAI_CYBER_ACCESS_PROGRAM === 'daybreak_blue'
            ? (body, req) => {
              if (req) {
                req.awfOpenAIDaybreakBlue = true;
                req.awfOpenAIDaybreakBasePath = basePath;
              }
              return null;
            }
            : null,
        )),
      };
    },
    createHeaderBuilders: ({ apiKey }) => {
      if (apiKey) buildStaticAuthHeaders(apiKey);
      return {
        buildOidcHeaders: openAiWifRequested || databricksRequested ? bearerAuthHeaders : buildTokenAuthHeaders,
        buildStaticHeaders: () => buildStaticAuthHeaders(apiKey),
      };
    },
    createOidcAuthOptions: () => ({
      allowOpenAiWif: openAiWifRequested,
      // Cloud OIDC tokens are only bound to an explicitly configured upstream
      // (OPENAI_API_TARGET or the Azure BYOK provider URL), never the default.
      allowCloudOidc: !!(env[OPENAI_ENV.TARGET] || (!databricksRequested && copilotAzureByokEnabled && copilotByokTarget)),
    }),
    createAdapterMethodsOptions: ({
      authProvider,
      oidcConfigured,
      oidcProvider,
      resolveHeaders,
      skipModelsFetch,
      buildStaticHeaders,
    }) => ({
      validationPath: '/v1/models',
      validationHeaders: openAiWifRequested || databricksSelected ? resolveHeaders : buildStaticHeaders,
      modelsPath: '/v1/models',
      modelsFetchHeaders: openAiWifRequested || databricksSelected ? resolveHeaders : buildStaticHeaders,
      skipModelsFetch: openAiWifRequested || databricksSelected
        ? () => !oidcConfigured || !oidcProvider?.isReady()
        : skipModelsFetch,
      reflectionModelsPath: '/v1/models',
      reflectionExtra: () => ({
        auth_type: oidcConfigured ? `github-oidc/${authProvider}` : 'static-key',
      }),
    }),
    buildAdapterOptions: ({ oidcConfigured }) => ({
      missingCredentialResponse: {
        kind: 'plain_error',
        statusCode: 404,
        message: 'OpenAI proxy not configured (no OPENAI_API_KEY/COPILOT_PROVIDER_API_KEY or OIDC auth)',
      },
      unconfiguredResponseWhen: buildOidcUnavailableScaffold({
        requested: openAiWifRequested || databricksSelected || oidcConfigured,
        configured: oidcConfigured,
        unavailableMessage: databricksRequested ? 'Databricks OIDC token unavailable; retry shortly' : 'OpenAI OIDC token unavailable; retry shortly',
        unconfiguredMessage: databricksRequested
          ? 'Databricks OIDC requires an explicit target matching the HTTPS workspace origin; first-party and conflicting targets are refused.'
          : 'OpenAI WIF requires ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN (permissions: id-token: write), AWF_AUTH_OPENAI_IDENTITY_PROVIDER_ID, and AWF_AUTH_OPENAI_SERVICE_ACCOUNT_ID.',
      }).unconfiguredResponseWhen,
      extra: {
        /** Port 10000 always counts toward the startup validation latch. */
        participatesInValidation: true,
        _hostedWebPolicy: hostedWebPolicy,
        _daybreakBlue: env.AWF_OPENAI_CYBER_ACCESS_PROGRAM === 'daybreak_blue',
      },
    }),
  });
}

module.exports = { createOpenAIAdapter, addDaybreakBlue };
