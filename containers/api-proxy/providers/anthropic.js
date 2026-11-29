'use strict';

/**
 * Anthropic provider adapter.
 *
 * Port: 10001
 * Auth: x-api-key or Authorization header, plus optional anthropic-version
 *       and anthropic-beta headers
 * Credentials: ANTHROPIC_API_KEY or AWF_AUTH_TYPE=github-oidc + AWF_AUTH_PROVIDER=anthropic
 * Target: ANTHROPIC_API_TARGET  (default: api.anthropic.com)
 * Base path: ANTHROPIC_API_BASE_PATH
 * Body transforms: model alias rewriting + optional prompt-cache optimisations
 *                 + AWF Claude hosted web search/fetch domain policy
 */

const { createStandardProviderAdapter } = require('../adapter-factory');
const { ANTHROPIC_ENV } = require('../provider-env-constants');
const { createAnthropicAuth } = require('./anthropic/auth');
const { parseAnthropicOptimisationConfig } = require('./anthropic/optimisation-config');
const { createAnthropicTransformPipeline } = require('./anthropic/transform-pipeline');

/**
 * Create the Anthropic provider adapter.
 *
 * @param {Record<string, string|undefined>} env - Environment variables
 * @param {{ bodyTransform: ((body: Buffer) => Buffer|null)|null }} deps - Injected dependencies
 * @returns {import('./index').ProviderAdapter}
 */
function createAnthropicAdapter(env, deps = {}) {
  const auth = createAnthropicAuth(env);
  const optimisationConfig = parseAnthropicOptimisationConfig(env);
  const pipeline = createAnthropicTransformPipeline(env, optimisationConfig);

  return createStandardProviderAdapter(env, deps, {
    ...auth,
    envVars: {
      keyEnvVar: ANTHROPIC_ENV.KEY,
      targetEnvVar: ANTHROPIC_ENV.TARGET,
      basePathEnvVar: ANTHROPIC_ENV.BASE_PATH,
    },
    name: 'anthropic',
    port: 10001,
    defaultTarget: 'api.anthropic.com',
    prepareConfig: (config) => ({
      ...config,
      bodyTransform: pipeline.compose(config.bodyTransform),
    }),
    buildAdapterOptions: (context) => ({
      ...auth.buildAdapterOptions(context),
      extra: {
        // Exposed for introspection (logging, tests)
        _autoCache: optimisationConfig.autoCache,
        _cacheTailTtl: optimisationConfig.cacheTailTtl,
        _dropTools: optimisationConfig.dropTools,
        _stripAnsi: optimisationConfig.stripAnsi,
        _transformFile: optimisationConfig.transformFile,
        _customTransformLoaded: !!pipeline.customTransform,
        _hostedWebPolicy: pipeline.hostedWebPolicy,
        _optimisationsTransform: pipeline.optimisationsTransform,
      },
    }),
    getAuthHeaders: (context) => auth.getAuthHeaders(context, {
      autoCache: optimisationConfig.autoCache,
      extendedCacheBeta: pipeline.extendedCacheBeta,
    }),
  });
}

module.exports = { createAnthropicAdapter };
