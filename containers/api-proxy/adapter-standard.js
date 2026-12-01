'use strict';

const { readTrustedService } = require('./trusted-service');
const { createBaseAdapterConfig } = require('./adapter-base');
const { createOidcAwareProviderAdapter } = require('./adapter-oidc');

/**
 * Bundle the repeated env-reading and deps-extraction boilerplate common to
 * all non-Copilot provider adapters:
 *
 *   createBaseAdapterConfig(env, envVars)   → { apiKey, rawTarget, basePath }
 *   deps.bodyTransform ?? null              → bodyTransform
 *
 * Centralising this pattern reduces the number of places where
 * security-sensitive credential env-var names are referenced directly and
 * makes it easier to add cross-cutting concerns (e.g. audit logging,
 * key-validation hooks) in one place rather than in every provider file.
 *
 * @param {Record<string, string|undefined>} env - Environment variables
 * @param {{ bodyTransform?: ((body: Buffer) => (Buffer | null | Promise<Buffer | null>)) | null }} [deps={}] - Injected dependencies
 * @param {object} envVars
 * @param {string} envVars.keyEnvVar      - e.g. 'GEMINI_API_KEY'
 * @param {string} envVars.targetEnvVar   - e.g. 'GEMINI_API_TARGET'
 * @param {string} envVars.basePathEnvVar - e.g. 'GEMINI_API_BASE_PATH'
 * @param {string} envVars.defaultTarget  - e.g. 'generativelanguage.googleapis.com'
 * @returns {{ apiKey: string|undefined, rawTarget: string, basePath: string,
 *             bodyTransform: ((body: Buffer) => (Buffer | null | Promise<Buffer | null>)) | null }}
 */
function createProviderAuthScaffold(env, deps = {}, { keyEnvVar, targetEnvVar, basePathEnvVar, defaultTarget }) {
  const { apiKey, rawTarget, basePath } = createBaseAdapterConfig(env, {
    keyEnvVar, targetEnvVar, basePathEnvVar, defaultTarget,
  });
  const bodyTransform = (deps != null && deps.bodyTransform != null) ? deps.bodyTransform : null;
  return { apiKey, rawTarget, basePath, bodyTransform };
}

/**
 * Bootstrap a standard API-key/OIDC provider adapter.
 *
 * Provider hooks receive the prepared credential scaffold together with the
 * resolved OIDC context and header builders. They only need to supply behavior
 * that differs from the shared credential, validation, and reflection wiring.
 *
 * @param {Record<string, string|undefined>} env
 * @param {object} deps
 * @param {object} opts
 * @returns {import('./providers/index').ProviderAdapter}
 */
function createStandardProviderAdapter(env, deps = {}, {
  envVars,
  name,
  port,
  defaultTarget,
  isManagementPort = false,
  prepareConfig = (config) => config,
  createOidcAuthOptions,
  createHeaderBuilders,
  createAdapterMethodsOptions = {},
  buildAdapterOptions = {},
  getAuthHeaders,
}) {
  const config = prepareConfig(createProviderAuthScaffold(env, deps, {
    ...envVars,
    defaultTarget,
  }));
  const trustedService = ['openai', 'anthropic'].includes(name) ? readTrustedService(env, name) : null;
  if (trustedService) {
    config.rawTarget = trustedService.target;
    config.basePath = trustedService.basePath;
  }
  const headerBuilders = createHeaderBuilders(config);
  if (trustedService) {
    for (const name of ['buildStaticHeaders', 'buildOidcHeaders']) {
      const build = headerBuilders[name];
      headerBuilders[name] = (...args) => trustedService.inject(build(...args));
    }
  }
  const oidcAuthOptions = {
    staticAuthToken: config.apiKey,
    targetHost: config.rawTarget,
    adapterName: name,
    ...(createOidcAuthOptions ? createOidcAuthOptions(config) : {}),
  };
  const resolveOptions = (options, context) => (
    typeof options === 'function' ? options(context) : options
  );

  const adapter = createOidcAwareProviderAdapter({
    env,
    oidcAuthOptions,
    ...headerBuilders,
    createAdapterMethodsOptions: (oidcContext) => {
      const context = { ...config, ...headerBuilders, ...oidcContext };
      const credentialConfigured = !!config.apiKey || oidcContext.oidcConfigured;
      return {
        apiKey: config.apiKey,
        rawTarget: config.rawTarget,
        basePath: config.basePath,
        trustedService: !!trustedService,
        provider: name,
        port,
        defaultTarget,
        credentialConfigured,
        reflectionConfigured: credentialConfigured,
        validationSkip: oidcContext.validationSkip,
        skipModelsFetch: oidcContext.skipModelsFetch,
        ...resolveOptions(createAdapterMethodsOptions, context),
      };
    },
    buildAdapterOptions: (oidcContext) => {
      const context = { ...config, ...headerBuilders, ...oidcContext };
      return {
        name,
        port,
        isManagementPort,
        bodyTransform: config.bodyTransform,
        ...resolveOptions(buildAdapterOptions, context),
      };
    },
    getAuthHeaders: getAuthHeaders
      ? (oidcContext) => getAuthHeaders({ ...config, ...headerBuilders, ...oidcContext })
      : undefined,
  });
  if (trustedService) adapter.trustedService = true;
  return adapter;
}

module.exports = {
  createProviderAuthScaffold,
  createStandardProviderAdapter,
};
