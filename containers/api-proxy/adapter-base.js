'use strict';

const {
  normalizeApiTarget,
  normalizeBasePath,
  makeProviderNotConfiguredResponse,
  getTargetScheme,
  stripTargetScheme,
  buildUpstreamPath,
} = require('./proxy-utils');

/**
 * @param {string} provider
 * @param {number} port
 * @param {{
 *   kind: 'plain_error',
 *   message: string,
 *   statusCode: number
 * }|{
 *   kind: 'provider_not_configured',
 *   message: string,
 *   statusCode?: number,
 *   retryable?: boolean
 * }} spec
 * @returns {import('./providers/index').UnconfiguredResponse}
 */
function buildUnconfiguredResponse(provider, port, spec) {
  if (spec.kind === 'plain_error') {
    return { statusCode: spec.statusCode, body: { error: spec.message } };
  }
  const response = makeProviderNotConfiguredResponse(provider, port, spec.message, {
    retryable: spec.retryable === true,
  });
  if (spec.statusCode !== undefined) {
    response.statusCode = spec.statusCode;
  }
  return response;
}

/**
 *
 * Every non-Copilot adapter repeats the same three-line pattern to read
 * an API key, normalize a target hostname, and normalize a base path.
 * This helper centralizes that logic so each adapter only specifies env
 * var names and a default target.
 *
 * @param {Record<string, string|undefined>} env - Environment variables
 * @param {object} opts
 * @param {string} opts.keyEnvVar      - e.g. 'OPENAI_API_KEY'
 * @param {string} opts.targetEnvVar   - e.g. 'OPENAI_API_TARGET'
 * @param {string} opts.basePathEnvVar - e.g. 'OPENAI_API_BASE_PATH'
 * @param {string} opts.defaultTarget  - e.g. 'api.openai.com'
 * @returns {{ apiKey: string|undefined, rawTarget: string, basePath: string }}
 */
function createBaseAdapterConfig(env, { keyEnvVar, targetEnvVar, basePathEnvVar, defaultTarget }) {
  const apiKey = (env[keyEnvVar] || '').trim() || undefined;
  const rawTarget = normalizeApiTarget(env[targetEnvVar]) || defaultTarget;
  const basePath = normalizeBasePath(env[basePathEnvVar]);
  return { apiKey, rawTarget, basePath };
}

/**
 * Build common structural adapter methods with optional provider overrides.
 *
 * @param {object} opts
 * @param {string|undefined} [opts.apiKey]
 * @param {string} opts.rawTarget
 * @param {string} [opts.basePath]
 * @param {RegExp[]} [opts.allowedRequestPaths] - Restrict POST HTTP requests to resolved inference paths
 * @param {string} opts.provider
 * @param {number} opts.port
 * @param {string|null} opts.modelsPath
 * @param {string} [opts.defaultTarget]
 * @param {string} [opts.validationPath]
 * @param {'GET'|'POST'} [opts.validationMethod]
 * @param {Record<string,string>|(() => Record<string,string>)} [opts.validationHeaders]
 * @param {string} [opts.validationBody]
 * @param {() => ({ skip: true, reason: string }|null)} [opts.validationSkip]
 * @param {() => boolean} [opts.skipModelsFetch]
 * @param {Record<string,string>|(() => Record<string,string>)} [opts.modelsFetchHeaders]
 * @param {string|null} [opts.modelsCacheKey]
 * @param {boolean} [opts.credentialConfigured]
 * @param {boolean} [opts.participatesInValidation]
 * @param {boolean} [opts.trustedService]
 * @param {boolean} [opts.reflectionConfigured]
 * @param {string|null} [opts.reflectionModelsPath]
 * @param {Record<string, unknown>|(() => Record<string, unknown>)} [opts.reflectionExtra]
 * @param {() => ({ url: string, opts: object }|{ skip: true, reason: string }|null)} [opts.getValidationProbe]
 * @param {() => ({ url: string, opts: object, cacheKey: string }|null)} [opts.getModelsFetchConfig]
 * @param {() => object} [opts.getReflectionInfo]
 * @returns {{
 *   getTargetHost: (req?: import('http').IncomingMessage) => string,
 *   getBasePath: (req?: import('http').IncomingMessage) => string,
 *   participatesInValidation: boolean,
 *   getValidationProbe: () => ({ url: string, opts: object }|{ skip: true, reason: string }|null),
 *   getModelsFetchConfig: () => ({ url: string, opts: object, cacheKey: string }|null),
 *   getReflectionInfo: () => object
 * }}
 */
function createAdapterMethods(opts) {
  const {
    apiKey,
    rawTarget,
    basePath = '',
    allowedRequestPaths,
    provider,
    port,
    modelsPath,
    defaultTarget,
    validationPath = modelsPath || '',
    validationMethod = 'GET',
    validationHeaders = {},
    validationBody,
    validationSkip,
    skipModelsFetch,
    modelsFetchHeaders = validationHeaders,
    modelsCacheKey = provider,
    credentialConfigured = !!apiKey,
    participatesInValidation = credentialConfigured,
    trustedService = false,
    reflectionConfigured = !!apiKey,
    reflectionModelsPath = modelsPath,
    reflectionExtra = {},
    getValidationProbe,
    getModelsFetchConfig,
    getReflectionInfo,
  } = opts;

  const resolveValue = (value) => (typeof value === 'function' ? value() : value);
  const targetScheme = getTargetScheme(rawTarget);
  const targetHost = stripTargetScheme(rawTarget);

  const builtValidationProbe = getValidationProbe || (() => {
    const skip = validationSkip ? validationSkip() : null;
    if (skip) return skip;
    if (!credentialConfigured) return null;
    if (defaultTarget && rawTarget !== defaultTarget) {
      return { skip: true, reason: 'Custom target; validation skipped' };
    }
    return {
      url: `${targetScheme}://${targetHost}${validationPath}`,
      opts: {
        method: validationMethod,
        headers: resolveValue(validationHeaders),
        ...(validationBody !== undefined ? { body: validationBody } : {}),
      },
    };
  });

  const builtModelsFetchConfig = getModelsFetchConfig || (() => {
    if (skipModelsFetch && skipModelsFetch()) return null;
    if (!credentialConfigured || !modelsPath || !modelsCacheKey) return null;
    // Startup model fetch follows provider behavior of honoring explicit basePath
    // prefixes for OpenAI-compatible gateways, while validation probes use the
    // canonical default-target endpoint path.
    const modelsPrefix = basePath === '/' ? '' : basePath;
    const path = trustedService
      ? buildUpstreamPath(modelsPath, targetHost, basePath)
      : (modelsPrefix ? `${modelsPrefix}/models` : modelsPath);
    return {
      url: `${targetScheme}://${targetHost}${path}`,
      opts: { method: 'GET', headers: resolveValue(modelsFetchHeaders) },
      cacheKey: modelsCacheKey,
    };
  });

  const builtReflectionInfo = getReflectionInfo || (() => ({
    provider,
    port,
    base_url: `http://api-proxy:${port}`,
    configured: reflectionConfigured,
    models_cache_key: modelsCacheKey,
    models_url: reflectionModelsPath ? `http://api-proxy:${port}${reflectionModelsPath}` : null,
    ...resolveValue(reflectionExtra),
  }));

  return {
    getTargetHost() { return targetHost; },
    getTargetScheme() { return targetScheme; },
    getBasePath() { return basePath; },
    participatesInValidation,
    getValidationProbe: builtValidationProbe,
    getModelsFetchConfig: builtModelsFetchConfig,
    getReflectionInfo: builtReflectionInfo,
    ...(allowedRequestPaths ? {
      isRequestAllowed(req) {
        if (req.method !== 'POST' || req.headers?.upgrade) return false;
        try {
          // Reject ambiguous paths before URL parsing can normalize them.
          const pathname = req.url.split('?')[0];
          if (/[\\%#\s]/.test(pathname) || /\/\/|\/\.{1,2}(?:\/|$)/.test(pathname)) return false;
          const upstreamPath = buildUpstreamPath(req.url, targetHost, basePath).split('?')[0];
          return allowedRequestPaths.some(pattern => pattern.test(upstreamPath));
        } catch {
          return false;
        }
      },
    } : {}),
  };
}

module.exports = {
  buildUnconfiguredResponse,
  createBaseAdapterConfig,
  createAdapterMethods,
};
