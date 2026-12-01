/**
 * Adapter factory — credential-injection infrastructure for provider adapters.
 *
 * Public facade for the shared adapter scaffolding, standard provider builder,
 * and OIDC-aware provider builder. Provider modules import only this module.
 *
 * Isolated from proxy-utils.js so that the security-critical credential path
 * can be reviewed independently of the general-purpose proxy utilities.
 */

'use strict';

const {
  buildUnconfiguredResponse,
  createBaseAdapterConfig,
  createAdapterMethods,
} = require('./adapter-base');
const { createProviderAuthScaffold, createStandardProviderAdapter } = require('./adapter-standard');
const { createOidcAwareProviderAdapter } = require('./adapter-oidc');
const { makeUnconfiguredHealthResponse } = require('./proxy-utils');

/**
 * Assemble a provider adapter object from its constituent parts.
 *
 * Every provider adapter returns the same outer object shape:
 *   { name, port, isManagementPort, alwaysBind, getAuthHeaders, getBodyTransform,
 *     ...adapterMethods, getUnconfiguredResponse?, getUnconfiguredHealthResponse? }
 *
 * This helper centralises that boilerplate so each adapter only needs to supply
 * its provider-specific values and callbacks.  Provider-specific logic (auth
 * header construction, OIDC plumbing, body transforms, introspection fields, etc.)
 * is passed in via the `getAuthHeaders`, `bodyTransform`, and `extra` parameters.
 *
 * @param {object} opts
 * @param {string}  opts.name              - Unique provider slug (e.g. 'openai')
 * @param {number}  opts.port              - Port the adapter listens on
 * @param {boolean} [opts.isManagementPort=false] - True only for port 10000 (OpenAI)
 * @param {boolean} [opts.alwaysBind=true] - Start a stub server even when isEnabled() is false
 * @param {object}  opts.adapterMethods    - Result of createAdapterMethods()
 * @param {(req?: import('http').IncomingMessage) => Record<string,string>} opts.getAuthHeaders - Auth header factory
 * @param {((body: Buffer) => Buffer|null)|null} [opts.bodyTransform=null] - Body transform wrapped into getBodyTransform()
 * @param {(() => boolean)} [opts.isEnabled]                   - Optional isEnabled override (must be provided either here or via `extra`)
 * @param {((url: string) => string)} [opts.transformRequestUrl] - Optional URL transformer
 * @param {(() => import('./providers/index').UnconfiguredResponse)} [opts.getUnconfiguredResponse]       - Optional not-configured response
 * @param {{
 *   kind: 'plain_error',
 *   message: string,
 *   statusCode: number
 * }|{
 *   kind: 'provider_not_configured',
 *   message: string,
 *   statusCode?: number,
 *   retryable?: boolean
 * }} [opts.missingCredentialResponse] - Declarative default request-time not-configured response
 * @param {(() => ({
 *   kind: 'plain_error',
 *   message: string,
 *   statusCode: number
 * }|{
 *   kind: 'provider_not_configured',
 *   message: string,
 *   statusCode?: number,
 *   retryable?: boolean
 * }|null))} [opts.unconfiguredResponseWhen] - Optional override callback for request-time not-configured response
 * @param {(() => import('./providers/index').UnconfiguredResponse)} [opts.getUnconfiguredHealthResponse] - Optional explicit not-configured /health response (takes precedence over declarative metadata)
 * @param {string}  [opts.healthServiceName]        - Service name for auto-generated /health response (e.g. 'awf-api-proxy-gemini'); requires missingCredentialMessage
 * @param {string}  [opts.missingCredentialMessage] - Default error message when credentials are absent; requires healthServiceName
 * @param {(() => { message: string, status?: string }|null)} [opts.unavailableWhen] - Optional callback; when it returns a non-null object the /health response uses that message (and optional status, e.g. 'unavailable') instead of missingCredentialMessage
 * @param {object} [opts.extra={}]         - Extra fields spread into the returned object last (e.g. OIDC runtime methods, introspection fields, overrides)
 * @returns {import('./providers/index').ProviderAdapter}
 */
function buildProviderAdapter({
  name,
  port,
  isManagementPort = false,
  alwaysBind = true,
  adapterMethods,
  getAuthHeaders,
  bodyTransform = null,
  isEnabled,
  transformRequestUrl,
  getUnconfiguredResponse,
  missingCredentialResponse,
  unconfiguredResponseWhen,
  getUnconfiguredHealthResponse,
  healthServiceName,
  missingCredentialMessage,
  unavailableWhen,
  extra = {},
}) {
  const hasDeclarativeRequestMetadata =
    missingCredentialResponse !== undefined || unconfiguredResponseWhen !== undefined;
  if (getUnconfiguredResponse === undefined && hasDeclarativeRequestMetadata) {
    if (missingCredentialResponse === undefined) {
      throw new TypeError(
        `Provider adapter "${name}" declarative request metadata requires missingCredentialResponse`,
      );
    }
    getUnconfiguredResponse = () => {
      const override = unconfiguredResponseWhen ? unconfiguredResponseWhen() : null;
      return buildUnconfiguredResponse(name, port, override || missingCredentialResponse);
    };
  }

  // Auto-generate getUnconfiguredHealthResponse from declarative metadata when
  // no explicit function is provided.  The optional unavailableWhen callback
  // allows providers with OIDC to surface a dynamic message/status.
  const hasDeclarativeHealthMetadata =
    healthServiceName !== undefined || missingCredentialMessage !== undefined || unavailableWhen !== undefined;
  if (getUnconfiguredHealthResponse === undefined && hasDeclarativeHealthMetadata) {
    if (healthServiceName === undefined || missingCredentialMessage === undefined) {
      throw new TypeError(
        `Provider adapter "${name}" declarative health metadata requires both healthServiceName and missingCredentialMessage`,
      );
    }
    getUnconfiguredHealthResponse = () => {
      if (unavailableWhen) {
        const override = unavailableWhen();
        if (override) {
          return makeUnconfiguredHealthResponse(healthServiceName, override.message, override.status);
        }
      }
      return makeUnconfiguredHealthResponse(healthServiceName, missingCredentialMessage);
    };
  }
  const adapter = {
    name,
    port,
    isManagementPort,
    alwaysBind,
    ...(isEnabled !== undefined ? { isEnabled } : {}),
    getAuthHeaders,
    ...(transformRequestUrl !== undefined ? { transformRequestUrl } : {}),
    getBodyTransform() { return bodyTransform; },
    ...adapterMethods,
    ...(getUnconfiguredResponse !== undefined ? { getUnconfiguredResponse } : {}),
    ...(getUnconfiguredHealthResponse !== undefined ? { getUnconfiguredHealthResponse } : {}),
    ...extra,
  };

  if (typeof adapter.isEnabled !== 'function') {
    throw new TypeError(`Provider adapter "${name}" must define an isEnabled() function`);
  }

  return adapter;
}

module.exports = {
  createBaseAdapterConfig,
  createProviderAuthScaffold,
  createStandardProviderAdapter,
  createOidcAwareProviderAdapter,
  createAdapterMethods,
  buildProviderAdapter,
};
