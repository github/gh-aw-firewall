'use strict';

/**
 * AWF API Proxy — Model Discovery
 *
 * Responsibilities:
 *   1. Fetch JSON from upstream API endpoints (fetchJson)
 *   2. Probe an endpoint and return its HTTP status (httpProbe)
 *   3. Extract model IDs from provider API list responses (extractModelIds)
 *   4. Build the models.json payload from cached state (buildModelsJson)
 *   5. Write the models.json snapshot to disk (writeModelsJson)
 *
 * buildModelsJson / writeModelsJson accept provider state as explicit parameters
 * so that this module has no direct dependency on server.js module-level state.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { sanitizeForLog, logRequest } = require('./logging');
const { parseProviderModelMetadata } = require('./runtime-model-catalog');
const { rememberInjectedCredentials, redactCredentialText, redactCredentialError } = require('./credential-protection');
const { adapterReasoningScope, buildRoutingModelMetadata } = require('./management/reflection');

// ── Shared proxy agent ────────────────────────────────────────────────────────
const { proxyAgent } = require('./http-client');
const { TRUSTED_SERVICE } = require('./trusted-service');

const MODELS_LOG_DIR = process.env.AWF_API_PROXY_LOG_DIR || '/var/log/api-proxy';

const GEMINI_MODEL_NAME_PREFIX = 'models/';
const MAX_MODELS_RESPONSE_BYTES = 4 * 1024 * 1024;

// ── buildRequest ──────────────────────────────────────────────────────────────
/**
 * Shared HTTP/HTTPS request setup used by fetchJson and httpProbe.
 * Parses the URL, selects the appropriate module, and builds request options.
 *
 * @param {string} url
 * @param {{ method: string, headers: Record<string,string> }} opts
 * @param {number} timeoutMs
 * @returns {{ mod: object, reqOpts: object }}
 */
function buildRequest(url, opts, timeoutMs) {
  const parsed = new URL(url);
  const isHttps = parsed.protocol === 'https:';
  const mod = isHttps ? https : http;
  const reqOpts = {
    hostname: parsed.hostname,
    port: parsed.port || (isHttps ? 443 : 80),
    path: parsed.pathname + parsed.search,
    method: opts.method,
    headers: { ...opts.headers },
    // proxyAgent (HttpsProxyAgent) tunnels via CONNECT regardless of target
    // scheme — it only upgrades the tunnelled socket to TLS when the request
    // itself is dispatched through the `https` module (secureEndpoint=true).
    // So it must be attached for plain-HTTP targets too, or an explicit
    // `http://` target (which the runner-side allowlist opens on port 80
    // for) bypasses Squid entirely and dials the host directly. See
    // github-oidc.js's getProxyAgent() for the same pattern.
    ...(proxyAgent ? { agent: proxyAgent } : {}),
    timeout: timeoutMs,
    ...(opts.headers?.[TRUSTED_SERVICE] ? { rejectUnauthorized: true } : {}),
  };
  return { mod, reqOpts };
}

// ── fetchJson ─────────────────────────────────────────────────────────────────
function redactJsonCredentials(context, value) {
  if (typeof value === 'string') return redactCredentialText(context, value);
  if (Array.isArray(value)) return value.map(item => redactJsonCredentials(context, item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      redactCredentialText(context, key), redactJsonCredentials(context, item),
    ]));
  }
  if (value !== null) {
    const serialized = JSON.stringify(value);
    const redacted = redactCredentialText(context, serialized);
    if (redacted !== serialized) return redacted;
  }
  return value;
}

/**
 * Make an HTTPS/HTTP request through the proxy and return parsed JSON response.
 * Returns null on any error, non-2xx status, or parse failure.
 *
 * @param {string} url
 * @param {{ method: string, headers: Record<string,string> }} opts
 * @param {number} timeoutMs
 * @returns {Promise<object|null>}
 */
function fetchJson(url, opts, timeoutMs) {
  const credentialContext = {};
  rememberInjectedCredentials(credentialContext, opts.headers || {});
  return new Promise((resolve) => {
    let mod, reqOpts;
    try {
      ({ mod, reqOpts } = buildRequest(url, opts, timeoutMs));
    } catch (err) {
      if (err && err.code === 'ERR_INVALID_URL') {
        resolve(null);
        return;
      }
      throw redactCredentialError(credentialContext, err);
    }

    let settled = false;
    let deadlineTimer = null;
    const resolveOnce = (value) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      resolve(value);
    };

    const req = mod.request(reqOpts, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); resolveOnce(null); return; }
      const chunks = [];
      let totalBytes = 0;
      res.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_MODELS_RESPONSE_BYTES) {
          resolveOnce(null);
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const json = JSON.parse(Buffer.concat(chunks).toString());
          resolveOnce(redactJsonCredentials(credentialContext, json));
        } catch { resolveOnce(null); }
      });
      res.on('error', (err) => {
        logRequest('debug', 'fetch_json_error', {
          url: redactCredentialText(credentialContext, sanitizeForLog(url)),
          error: redactCredentialText(credentialContext, String(err && err.message ? err.message : err)),
        });
        resolveOnce(null);
      });
      res.on('close', () => resolveOnce(null));
    });

    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      deadlineTimer = setTimeout(() => {
        const err = new Error(`fetchJson timed out after ${timeoutMs}ms`);
        logRequest('debug', 'fetch_json_timeout', {
          url: redactCredentialText(credentialContext, sanitizeForLog(url)),
          timeout_ms: timeoutMs,
        });
        req.destroy(err);
        resolveOnce(null);
      }, timeoutMs);
      deadlineTimer.unref?.();
    }

    req.on('timeout', () => {
      const err = new Error(`fetchJson timed out after ${timeoutMs}ms`);
      logRequest('debug', 'fetch_json_timeout', { url: sanitizeForLog(url), timeout_ms: timeoutMs });
      req.destroy(err);
    });
    req.on('error', (err) => {
      logRequest('debug', 'fetch_json_error', {
        url: redactCredentialText(credentialContext, sanitizeForLog(url)),
        error: redactCredentialText(credentialContext, String(err && err.message ? err.message : err)),
      });
      resolveOnce(null);
    });
    req.end();
  });
}

// ── httpProbe ─────────────────────────────────────────────────────────────────
/**
 * Probe the provider and return its HTTP status code, rejecting failed proxy tunnels.
 *
 * @param {string} url
 * @param {{ method: string, headers: Record<string,string>, body?: string }} opts
 * @param {number} timeoutMs
 * @returns {Promise<number>}
 */
function httpProbe(url, opts, timeoutMs) {
  return new Promise((resolve, reject) => {
    const { mod, reqOpts } = buildRequest(url, opts, timeoutMs);

    let settled = false;
    const resolveOnce = (statusCode) => { if (settled) return; settled = true; resolve(statusCode); };
    const rejectOnce = (err) => { if (settled) return; settled = true; reject(err); };

    const req = mod.request(reqOpts, (res) => {
      res.resume();
      res.on('end', () => resolveOnce(res.statusCode));
      res.on('error', rejectOnce);
      res.on('close', () => resolveOnce(res.statusCode));
    });

    // The proxy agent replays a failed CONNECT as a synthetic HTTP response.
    req.on('proxyConnect', ({ statusCode }) => {
      if (statusCode !== 200) {
        rejectOnce(new Error(`Probe could not connect through the egress proxy (HTTP ${statusCode})`));
      }
    });
    req.on('timeout', () => { req.destroy(new Error(`Probe timed out after ${timeoutMs}ms`)); });
    req.on('error', rejectOnce);

    if (opts.body) req.write(opts.body);
    req.end();
  });
}

// ── extractModelIds ───────────────────────────────────────────────────────────
function extractDataModelId(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.id === 'string' && entry.id.trim().length > 0) return entry.id;
  if (typeof entry.name === 'string' && entry.name.trim().length > 0) return entry.name;
  return null;
}

function extractGeminiModelId(entry) {
  if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string') return null;
  const id = entry.name.startsWith(GEMINI_MODEL_NAME_PREFIX)
    ? entry.name.slice(GEMINI_MODEL_NAME_PREFIX.length)
    : entry.name;
  return id.trim().length > 0 ? id : null;
}

/**
 * Extract sorted, deduplicated model IDs from a provider API response.
 * Handles:
 *   - OpenAI / Anthropic / Copilot: { data: [{ id }, ...] }
 *   - Gemini: { models: [{ name: "models/gemini-..." }, ...] }
 *
 * Returns `[]` for a valid empty inventory and `null` for null, malformed, or
 * unrecognized payloads (including non-empty arrays with no usable model IDs).
 *
 * @param {object|null} json
 * @returns {string[]|null}
 */
function extractModelIds(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;

  if (Array.isArray(json.data)) {
    const ids = json.data.map(extractDataModelId).filter(Boolean);
    if (json.data.length > 0 && ids.length === 0) return null;
    return [...new Set(ids)].sort();
  }

  if (Array.isArray(json.models)) {
    const ids = json.models.map(extractGeminiModelId).filter(Boolean);
    if (json.models.length > 0 && ids.length === 0) return null;
    return [...new Set(ids)].sort();
  }

  return null;
}

/**
 * Inspect a single models-list response page and extract its entries and
 * optional pagination cursor.
 *
 * Supports:
 *   - Anthropic/OpenAI-style `{ data: [...], has_more, last_id }` (`after_id`)
 *   - Gemini-style `{ models: [...], nextPageToken }` (`pageToken`)
 *
 * Returns `null` when the payload is null, non-object, has malformed pagination
 * fields, mismatches the expected list shape, or contains a non-empty entry
 * list with no usable model IDs.
 *
 * @param {object|null} json
 * @param {'data'|'models'|null} [expectedListKey=null]
 * @returns {{ listKey: 'data'|'models', entries: Array<object>, hasMore: boolean, cursor: string|null, cursorParam: string|null }|null}
 */
function parseModelsPage(json, expectedListKey = null) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;

  if ((expectedListKey === null || expectedListKey === 'data') && Array.isArray(json.data)) {
    const validHasMore = expectedListKey === 'data'
      ? typeof json.has_more === 'boolean'
      : (json.has_more === undefined || typeof json.has_more === 'boolean');
    if (!validHasMore) return null;
    if (json.data.length > 0 && !json.data.some((entry) => extractDataModelId(entry) !== null)) {
      return null;
    }
    const hasMore = json.has_more === true;
    const cursor = hasMore && typeof json.last_id === 'string' && json.last_id.trim().length > 0
      ? json.last_id
      : null;
    return {
      listKey: 'data',
      entries: json.data,
      hasMore,
      cursor,
      cursorParam: hasMore ? 'after_id' : null,
    };
  }

  if ((expectedListKey === null || expectedListKey === 'models') && Array.isArray(json.models)) {
    if (json.nextPageToken !== undefined && json.nextPageToken !== null) {
      if (typeof json.nextPageToken !== 'string') return null;
      if (json.nextPageToken.length > 0 && json.nextPageToken.trim().length === 0) return null;
    }
    if (json.models.length > 0 && !json.models.some((entry) => extractGeminiModelId(entry) !== null)) {
      return null;
    }
    const cursor = typeof json.nextPageToken === 'string' && json.nextPageToken.length > 0
      ? json.nextPageToken
      : null;
    return {
      listKey: 'models',
      entries: json.models,
      hasMore: cursor !== null,
      cursor,
      cursorParam: cursor !== null ? 'pageToken' : null,
    };
  }

  return null;
}

function extractModelMetadata(provider, json, options = {}) {
  return parseProviderModelMetadata(provider, json, options);
}

// ── buildModelsJson ───────────────────────────────────────────────────────────
/**
 * Build the models.json payload from current cached state.
 *
 * @param {Array<object>} adapters - Registered provider adapters
 * @param {Record<string, string[]|null>} cachedModels - Populated model cache
 * @param {object|null} modelAliases - Parsed MODEL_ALIASES (or null)
 * @returns {object}
 */
function buildModelsJson(adapters, cachedModels, modelAliases, runtimeModelMetadata = {}, options = {}) {
  const providers = {};
  for (const adapter of adapters) {
    const info = adapter.getReflectionInfo();
    const models = info.models_cache_key !== null
      ? (cachedModels[info.models_cache_key] !== undefined ? cachedModels[info.models_cache_key] : null)
      : null;
    providers[adapter.name] = {
      configured: info.configured,
      models,
      model_metadata: runtimeModelMetadata[adapter.name] || null,
      target: adapter.isEnabled() ? adapter.getTargetHost() : null,
    };
    if (options.routingModelMetadata) {
      const records = options.routingModelMetadata[adapter.name];
      const routing = buildRoutingModelMetadata(
        adapter.name, models, records,
        adapterReasoningScope(adapter),
        options.routingEndpointScope?.provider === adapter.name ? options.routingEndpointScope.endpoints : null,
      );
      const recordsById = new Map((Array.isArray(records) ? records : [])
        .filter(record => typeof record?.id === 'string')
        .map(record => [record.id.toLowerCase(), record]));
      providers[adapter.name].routing_models = routing === null ? null : routing
        .filter(model => safeIdentifier(model.model_id))
        .map(model => projectRoutingModel(model, recordsById.get(model.model_id.toLowerCase())));
    }
  }
  return {
    timestamp: new Date().toISOString(),
    providers,
    model_aliases: modelAliases ? modelAliases.models : null,
    ...(typeof options.modelsFetchComplete === 'boolean'
      ? { models_fetch_complete: options.modelsFetchComplete } : {}),
  };
}

function safeIdentifier(value) {
  return typeof value === 'string' && value.length <= 256 &&
    /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(value) && !value.includes('://');
}

function safeEndpoint(value) {
  return safeIdentifier(value) || typeof value === 'string' && value.length <= 512 &&
    /^\/[A-Za-z0-9_./:-]*$/.test(value) && !value.startsWith('//');
}

function projectRoutingModel(model, runtime) {
  const projected = { model_id: model.model_id };
  if (Array.isArray(model.supported_endpoints) &&
      (model.supported_endpoints.length > 0 || Array.isArray(runtime?.supportedEndpoints)) &&
      model.supported_endpoints.every(safeEndpoint)) {
    projected.supported_endpoints = [...model.supported_endpoints];
  }
  if (Array.isArray(model.supported_reasoning_efforts) &&
      model.supported_reasoning_efforts.every(value =>
        typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value))) {
    projected.supported_reasoning_efforts = [...model.supported_reasoning_efforts];
  }
  for (const field of ['context_window_tokens', 'max_output_tokens', 'max_prompt_tokens']) {
    if (Number.isSafeInteger(model[field]) && model[field] > 0) projected[field] = model[field];
  }
  return projected;
}

// ── writeModelsJson ───────────────────────────────────────────────────────────
/**
 * Write the current model availability snapshot to models.json.
 *
 * @param {Array<object>} adapters - Registered provider adapters
 * @param {Record<string, string[]|null>} cachedModels - Populated model cache
 * @param {object|null} modelAliases - Parsed MODEL_ALIASES (or null)
 * @param {string} [logDir] - Directory to write models.json to (default: MODELS_LOG_DIR)
 */
function writeModelsJson(adapters, cachedModels, modelAliases, logDir = MODELS_LOG_DIR, payload = null) {
  const filePath = path.join(logDir, 'models.json');
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(payload || buildModelsJson(adapters, cachedModels, modelAliases), null, 2) + '\n', 'utf8');
    logRequest('info', 'models_json_written', { path: filePath });
  } catch (err) {
    logRequest('warn', 'models_json_write_failed', {
      message: 'Failed to write models.json',
      logDir, path: filePath,
      error: err instanceof Error ? (err.stack || err.message) : String(err),
    });
  }
}

module.exports = {
  fetchJson,
  httpProbe,
  extractModelIds,
  extractModelMetadata,
  parseModelsPage,
  buildModelsJson,
  writeModelsJson,
};
