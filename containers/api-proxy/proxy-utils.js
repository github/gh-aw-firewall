/**
 * Shared proxy utilities — pure functions with no provider-specific logic.
 * Used by both server.js (core) and provider adapters.
 *
 * Note: the provider adapter factory functions (createBaseAdapterConfig,
 * createAdapterMethods) live in adapter-factory.js.
 */

'use strict';

const { URL } = require('url');

const SYSTEM_ONE_PATH = '/v1/systemone';
const DECISIONS_PATH = '/v1/decisions';

/**
 * Normalizes an API target value to a host (including its port), optionally prefixed with an
 * explicit `http://` scheme.
 * Accepts either a hostname or a full URL and extracts the host,
 * discarding any path, query, fragment, or credentials. Path
 * configuration must be provided separately via the existing
 * *_API_BASE_PATH environment variables.
 *
 * A bare hostname or an explicit `https://` URL both normalize to the bare
 * hostname (HTTPS is the implicit default, matching existing behavior).
 * An explicit `http://` URL preserves the `http://` prefix so that
 * downstream consumers (see getTargetScheme/stripTargetScheme) can dial the
 * target in cleartext instead of always assuming HTTPS —
 * this mirrors the runner-side allowlist, which already treats `http://`
 * targets as a supported, explicitly opted-in configuration.
 *
 * @param {string|undefined} value - Raw env var value
 * @returns {string|undefined} Hostname (optionally `http://`-prefixed), the original falsy value if input is falsy (e.g. '' stays ''), or undefined if parsing fails
 */
function normalizeApiTarget(value) {
  if (!value) return value;

  const parsed = parseApiTargetUrl(value);
  if (parsed.kind === 'empty') return undefined;
  if (parsed.kind === 'invalid') {
    console.warn('Invalid API target; expected a hostname (e.g. \'api.example.com\') or URL');
    return undefined;
  }

  if (parsed.kind === 'ok') {
    if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
      const displayTarget = parsed.hostname
        ? `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`
        : '<unknown target>';
      console.warn(
        `Ignoring unsupported API target URL components in ${displayTarget}; ` +
        'configure path prefixes via the corresponding *_API_BASE_PATH environment variable.'
      );
    }

    if (!parsed.hostname) return undefined;
    return formatApiTarget(parsed);
  }

  return undefined;
}

function formatApiTarget(parsed) {
  const host = parsed.hostname + (parsed.port ? `:${parsed.port}` : '');
  return parsed.protocol === 'http:' ? `http://${host}` : host;
}

/** Return only the hostname for provider identity checks, excluding scheme/port. */
function getTargetHostname(value) {
  if (!value) return undefined;
  const parsed = parseApiTargetUrl(value);
  return parsed.kind === 'ok' ? parsed.hostname : undefined;
}

/**
 * Returns the scheme implied by a normalized API target (see normalizeApiTarget):
 * 'http' when the target carries the explicit `http://` prefix, 'https' otherwise
 * (the default).
 *
 * @param {string|undefined} rawTarget - Value returned by normalizeApiTarget (or a default hostname)
 * @returns {'http'|'https'}
 */
function getTargetScheme(rawTarget) {
  return typeof rawTarget === 'string' && rawTarget.startsWith('http://') ? 'http' : 'https';
}

/**
 * Strips the explicit `http://` scheme prefix added by normalizeApiTarget (if
 * present), recovering the host (including its port) for use in Host headers, request
 * signing, logging, and other places that must never see a scheme prefix.
 *
 * @param {string|undefined} rawTarget - Value returned by normalizeApiTarget (or a default hostname)
 * @returns {string|undefined} Host including any non-default port
 */
function stripTargetScheme(rawTarget) {
  if (typeof rawTarget === 'string' && rawTarget.startsWith('http://')) {
    return rawTarget.slice('http://'.length);
  }
  return rawTarget;
}

/**
 * Parse a target URL/hostname into hostname + normalized pathname.
 * Intended for BYOK-style base URLs where path components are expected and valid.
 *
 * @param {string|undefined} value - Raw env var value
 * @returns {{ target: string|undefined, basePath: string }} Parsed hostname and normalized base path
 */
function parseApiTargetAndBasePath(value) {
  if (!value) return { target: undefined, basePath: '' };

  const parsed = parseApiTargetUrl(value);
  if (parsed.kind !== 'ok') return { target: undefined, basePath: '' };

  return {
    target: parsed.hostname ? formatApiTarget(parsed) : undefined,
    basePath: normalizeBasePath(parsed.pathname),
  };
}

function parseApiTargetUrl(value) {
  const trimmed = value.trim();
  if (!trimmed) return { kind: 'empty' };

  const candidate = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  try {
    const parsed = new URL(candidate);
    return {
      kind: 'ok',
      hostname: parsed.hostname,
      protocol: parsed.protocol,
      pathname: parsed.pathname,
      search: parsed.search,
      hash: parsed.hash,
      username: parsed.username,
      password: parsed.password,
      port: parsed.port,
    };
  } catch {
    return { kind: 'invalid' };
  }
}

/**
 * Normalizes a base path for use as a URL path prefix.
 * Ensures the path starts with '/' (if non-empty) and has no trailing '/'.
 * Returns '' for empty, null, or undefined inputs.
 *
 * @param {string|undefined|null} rawPath - The raw path value from env or config
 * @returns {string} Normalized path prefix (e.g. '/serving-endpoints') or ''
 */
function normalizeBasePath(rawPath) {
  if (!rawPath) return '';
  let p = rawPath.trim();
  if (!p) return '';
  if (!p.startsWith('/')) {
    p = '/' + p;
  }
  if (p !== '/' && p.endsWith('/')) {
    p = p.slice(0, -1);
  }
  return p;
}

/**
 * Build the full upstream path by joining basePath, reqUrl's pathname, and query string.
 * Applies provider-safe defaults and avoids duplicate prefixing when the incoming
 * path already includes the configured base path.
 *
 * Examples:
 *   buildUpstreamPath('/v1/chat/completions', 'api.openai.com', '/v1')
 *     → '/v1/chat/completions'  (no double-prefix)
 *   buildUpstreamPath('/chat/completions', 'api.openai.com', '/v1')
 *     → '/v1/chat/completions'
 *   buildUpstreamPath('/v1/messages?stream=true', 'host.com', '/anthropic')
 *     → '/anthropic/v1/messages?stream=true'
 *
 * @param {string} reqUrl - The incoming request URL (must start with '/' and not '//')
 * @param {string} targetHost - The upstream hostname (used only to parse the URL)
 * @param {string} basePath - Normalized base path prefix (e.g. '/v1' or '')
 * @returns {string} Full upstream path including query string
 */
function buildUpstreamPath(reqUrl, targetHost, basePath) {
  if (typeof reqUrl !== 'string' || !reqUrl.startsWith('/') || reqUrl.startsWith('//')) {
    throw new Error('URL must be a relative origin-form path');
  }

  const targetUrl = new URL(reqUrl, `https://${targetHost}`);
  const pathname = targetUrl.pathname;
  const prefix = basePath === '/' ? '' : basePath;

  if (prefix && (pathname === prefix || pathname.startsWith(`${prefix}/`))) {
    return pathname + targetUrl.search;
  }

  return prefix + pathname + targetUrl.search;
}

function getDecisionProtocol(endpoint) {
  return typeof endpoint === 'string'
    ? /^\/?(?:v1\/)?(decisions|systemone)\/*$/.exec(endpoint)?.[1]
    : undefined;
}

function getPricingEndpoint(upstreamPath) {
  const path = upstreamPath.startsWith('/') ? upstreamPath : `/${upstreamPath}`;
  const pathname = new URL(`http://localhost${path}`).pathname.replace(/\/+$/, '');
  return getDecisionProtocol(pathname.slice(pathname.lastIndexOf('/') + 1));
}

/**
 * Strip all known Gemini API-key query parameters from a request URL.
 *
 * The @google/genai SDK (and older Gemini SDK versions) may append auth params
 * (`?key=`, `?apiKey=`, or `?api_key=`) to every request URL in addition to
 * setting the `x-goog-api-key` header.  The proxy injects the real key via the
 * header, so any placeholder param must be removed before forwarding to Google
 * to prevent API_KEY_INVALID errors.
 *
 * @param {string} reqUrl - The incoming request URL (must start with exactly one '/')
 * @returns {string} URL with all Gemini auth query parameters removed
 */
function stripGeminiKeyParam(reqUrl) {
  if (typeof reqUrl !== 'string' || !reqUrl.startsWith('/') || reqUrl.startsWith('//')) {
    return reqUrl;
  }
  const parsed = new URL(reqUrl, 'http://localhost');
  parsed.searchParams.delete('key');
  parsed.searchParams.delete('apiKey');
  parsed.searchParams.delete('api_key');
  return parsed.pathname + parsed.search;
}

/**
 * Headers that must never be forwarded from the client.
 * The proxy controls authentication — client-supplied auth/proxy headers are stripped.
 */
const STRIPPED_HEADERS = new Set([
  'host',
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'forwarded',
  'via',
  // Caller attribution metadata for AWF only; never forwarded, valid or not.
  'x-awf-caller',
]);

/** Returns true if the header name should be stripped (case-insensitive). */
function shouldStripHeader(name) {
  const lower = name.toLowerCase();
  return STRIPPED_HEADERS.has(lower) || lower.startsWith('x-forwarded-')
    || ['AWF_OPENAI_AUTH_HEADER', 'AWF_ANTHROPIC_AUTH_HEADER']
      .some(envVar => (process.env[envVar] || '').trim().toLowerCase() === lower);
}

/**
 * Compose two body-transform functions into a single transform.
 * Each transform accepts a Buffer and returns a Buffer (modified) or null (no change).
 *
 * Chain semantics:
 *   - If first returns null (no change), pass the original buffer to second.
 *   - If second returns null, return whatever first returned.
 *   - If both return null, return null.
 *
 * @param {((body: Buffer) => (Buffer | null | Promise<Buffer | null>)) | null} first
 * @param {((body: Buffer) => (Buffer | null | Promise<Buffer | null>)) | null} second
 * @returns {((body: Buffer) => (Buffer | null | Promise<Buffer | null>)) | null}
 */
function composeBodyTransforms(first, second) {
  if (!first && !second) return null;
  if (!first) return second;
  if (!second) return first;
  const isPromise = (v) => v && typeof v.then === 'function';
  return (body, ...args) => {
    const a = first(body, ...args);
    if (isPromise(a)) {
      return Promise.resolve(a).then((aResolved) => {
        const b = second(aResolved !== null ? aResolved : body, ...args);
        if (isPromise(b)) {
          return Promise.resolve(b).then((bResolved) => {
            if (bResolved !== null) return bResolved;
            if (aResolved !== null) return aResolved;
            return null;
          });
        }
        if (b !== null) return b;
        if (aResolved !== null) return aResolved;
        return null;
      });
    }

    const b = second(a !== null ? a : body, ...args);
    if (isPromise(b)) {
      return Promise.resolve(b).then((bResolved) => {
        if (bResolved !== null) return bResolved;
        if (a !== null) return a;
        return null;
      });
    }
    if (b !== null) return b;
    if (a !== null) return a;
    return null;
  };
}

/**
 * Build a standard provider-not-configured proxy response payload.
 *
 * Missing credentials are a **terminal** run-level misconfiguration: the slot
 * cannot become configured mid-run, so every retry is guaranteed to fail again.
 * A 503 invites LLM SDK clients to retry with backoff, which has produced
 * multi-minute non-terminating retry loops. Such responses therefore use HTTP
 * `403` and carry `retryable: false` so clients fast-fail. Genuinely transient
 * states (e.g. an OIDC token that is not minted yet) pass `retryable: true` and
 * keep the retry-friendly `503`.
 *
 * @param {string} provider
 * @param {number} port
 * @param {string} message
 * @param {{ retryable?: boolean }} [opts]
 * @returns {{ statusCode: number, body: { error: { message: string, type: string, provider: string, port: number, retryable: boolean } } }}
 */
function makeProviderNotConfiguredResponse(provider, port, message, opts = {}) {
  const retryable = opts.retryable === true;
  return {
    statusCode: retryable ? 503 : 403,
    body: {
      error: {
        message,
        type: 'provider_not_configured',
        provider,
        port,
        retryable,
      },
    },
  };
}

/**
 * Build the standard health-endpoint response for an unconfigured provider.
 * @param {string} service - Service identifier (e.g. 'awf-api-proxy-anthropic')
 * @param {string} error - Human-readable error message
 * @param {string} [status='not_configured'] - Status string ('not_configured' or 'unavailable')
 */
function makeUnconfiguredHealthResponse(service, error, status = 'not_configured') {
  return { statusCode: 503, body: { status, service, error } };
}

/**
 * Encodings that the token tracker can decompress for response inspection.
 * If the upstream responds with an encoding not in this set, the tracker
 * receives raw compressed bytes and fails to extract usage data.
 */
const SUPPORTED_ENCODINGS = new Set(['gzip', 'deflate', 'br', 'identity']);

/**
 * Sanitize Accept-Encoding to only include encodings the token tracker can
 * decompress. This prevents upstream APIs from responding with unsupported
 * encodings (e.g. zstd) that the tracker cannot parse.
 *
 * @param {string|undefined} value - Original Accept-Encoding header value
 * @returns {string} Filtered Accept-Encoding value
 */
function sanitizeAcceptEncoding(value) {
  if (!value) return 'gzip, deflate, br';
  const parts = value.split(',').map(p => p.trim()).filter(Boolean);
  const supported = parts.filter(p => {
    // Extract encoding name (strip quality value like ";q=0.5")
    const encoding = p.split(';')[0].trim().toLowerCase();
    return SUPPORTED_ENCODINGS.has(encoding);
  });
  return supported.length > 0 ? supported.join(', ') : 'identity';
}

module.exports = {
  normalizeApiTarget,
  getTargetScheme,
  getTargetHostname,
  stripTargetScheme,
  parseApiTargetAndBasePath,
  normalizeBasePath,
  buildUpstreamPath,
  SYSTEM_ONE_PATH,
  DECISIONS_PATH,
  getDecisionProtocol,
  getPricingEndpoint,
  stripGeminiKeyParam,
  shouldStripHeader,
  composeBodyTransforms,
  makeProviderNotConfiguredResponse,
  makeUnconfiguredHealthResponse,
  sanitizeAcceptEncoding,
};
