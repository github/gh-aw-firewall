'use strict';

const { createAdapterMethods } = require('./adapter-base');

/**
 * Create an OIDC-aware adapter using the shared auth/header/runtime scaffold.
 *
 * @param {object} opts
 * @param {Record<string, string|undefined>} opts.env
 * @param {object} [opts.oidcAuthOptions]
 * @param {(token: string) => Record<string,string>} opts.buildOidcHeaders
 * @param {() => Record<string,string>} opts.buildStaticHeaders
 * @param {object|((ctx: object) => object)} opts.createAdapterMethodsOptions
 * @param {object|((ctx: object) => object)} opts.buildAdapterOptions
 * @param {(ctx: object) => Record<string,string>} [opts.getAuthHeaders]
 * @returns {import('./providers/index').ProviderAdapter}
 */
function createOidcAwareProviderAdapter({
  env,
  oidcAuthOptions = {},
  buildOidcHeaders,
  buildStaticHeaders,
  createAdapterMethodsOptions,
  buildAdapterOptions,
  getAuthHeaders,
}) {
  // Resolve the facade at call time so either module can be loaded first.
  const { buildProviderAdapter } = require('./adapter-factory');
  const { createProviderOidcHeaderStrategy } = require('./providers/cloud-oidc-init');
  const oidc = createProviderOidcHeaderStrategy(env, oidcAuthOptions, {
    buildOidcHeaders,
    buildStaticHeaders,
  });
  const {
    authProvider,
    oidcProvider,
    awsOidcProvider,
    oidcConfigured,
    runtimeMethods,
    validationSkip,
    skipModelsFetch,
    resolveHeaders,
  } = oidc;
  const context = {
    authProvider,
    oidcProvider,
    awsOidcProvider,
    oidcConfigured,
    runtimeMethods,
    validationSkip,
    skipModelsFetch,
    resolveHeaders,
  };
  const adapterMethods = createAdapterMethods(typeof createAdapterMethodsOptions === 'function'
    ? createAdapterMethodsOptions(context)
    : createAdapterMethodsOptions);
  if (oidcConfigured && authProvider === 'databricks') {
    const { isDatabricksPathAllowed, isDatabricksRequestAllowed } = require('./providers/databricks-routes');
    adapterMethods.isRequestAllowed = req => isDatabricksRequestAllowed(
      req, adapterMethods.getTargetHost(req), adapterMethods.getBasePath(req),
    );
    for (const method of ['getValidationProbe', 'getModelsFetchConfig']) {
      const original = adapterMethods[method];
      adapterMethods[method] = () => {
        const request = original();
        if (!request || request.skip) return request;
        try {
          const url = new URL(request.url);
          return isDatabricksPathAllowed(request.opts.method, url.pathname + url.search) ? request : null;
        } catch {
          return null;
        }
      };
    }
  }
  const adapterOptions = typeof buildAdapterOptions === 'function'
    ? buildAdapterOptions({ ...context, adapterMethods })
    : buildAdapterOptions;

  return buildProviderAdapter({
    ...adapterOptions,
    adapterMethods,
    getAuthHeaders: getAuthHeaders
      ? (req) => getAuthHeaders({ ...context, req })
      : (() => resolveHeaders()),
    extra: {
      ...runtimeMethods,
      ...(adapterOptions.extra || {}),
    },
  });
}

module.exports = {
  createOidcAwareProviderAdapter,
};
