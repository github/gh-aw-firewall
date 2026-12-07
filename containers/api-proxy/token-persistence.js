/**
 * Token usage persistence layer for AWF API Proxy.
 *
 * Manages the NDJSON token-usage log file: stream lifecycle, record
 * validation, and disk writes.  Also owns the optional diagnostics log
 * (AWF_DEBUG_TOKENS=1).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { logRequest } = require('./logging');
const { callerRecordFields } = require('./caller-header');
const { STEERING_TRIGGER_THRESHOLD } = require('./guards/steering-thresholds');
const { getPricingEndpoint } = require('./proxy-utils');

// Token usage log file path (inside the mounted log volume)
const TOKEN_LOG_DIR = process.env.AWF_TOKEN_LOG_DIR || '/var/log/api-proxy';
const TOKEN_LOG_FILE = path.join(TOKEN_LOG_DIR, 'token-usage.jsonl');
const DIAG_LOG_FILE = path.join(TOKEN_LOG_DIR, 'token-diag.jsonl');
const AUDIT_LOG_FILE = path.join(TOKEN_LOG_DIR, 'token-tracker-audit.jsonl');
const UPSTREAM_ERROR_LOG_FILE = path.join(TOKEN_LOG_DIR, 'upstream-errors.jsonl');
const ENCLAVE_RESPONSE_LOG_FILE = path.join(TOKEN_LOG_DIR, 'enclave-proxy-events.jsonl');
const DIAG_ENABLED = process.env.AWF_DEBUG_TOKENS === '1';

// AWF version used to identify schema version in JSONL records.
// Set to the container image version at build time via ARG AWF_VERSION in the Dockerfile
// (baked in by the release workflow with --build-arg AWF_VERSION=<version>).
// Falls back to "0.0.0-dev" for local/un-versioned builds.
const AWF_VERSION = process.env.AWF_VERSION;
if (!AWF_VERSION) {
  // Log a warning (to stderr to avoid polluting stdout) when running without the env var.
  // This can happen during local development or tests outside the container.
  process.stderr.write('{"level":"warn","event":"awf_version_missing","message":"AWF_VERSION env var not set; _schema will use 0.0.0-dev"}\n');
}
const TOKEN_USAGE_SCHEMA = `token-usage/v${AWF_VERSION || '0.0.0-dev'}`;
const TOKEN_DIAG_SCHEMA = `token-diag/v${AWF_VERSION || '0.0.0-dev'}`;

let logStream = null;
let diagStream = null;
let auditStream = null;
let upstreamErrorStream = null;
let enclaveResponseStream = null;
let enclaveResponseRecords = 0;

function createOwnerOnlyAppendStream(filePath, onError) {
  fs.mkdirSync(TOKEN_LOG_DIR, { recursive: true });
  const fd = fs.openSync(filePath, 'a', 0o600);
  fs.fchmodSync(fd, 0o600);
  fs.closeSync(fd);
  const stream = fs.createWriteStream(filePath, { flags: 'a', mode: 0o600 });
  stream.on('error', onError);
  return stream;
}

function ensureTokenUsageFileExists() {
  try {
    fs.mkdirSync(TOKEN_LOG_DIR, { recursive: true });
    const fd = fs.openSync(TOKEN_LOG_FILE, 'a', 0o644);
    fs.closeSync(fd);
    return true;
  } catch (err) {
    logRequest('warn', 'token_log_init_error', { error: err.message });
    return false;
  }
}

/**
 * Write a diagnostic line to the diagnostics log file.
 * Only active when AWF_DEBUG_TOKENS=1 environment variable is set.
 * Does not persist request/response payload data.
 */
function validateTokenDiagRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (typeof record._schema !== 'string') return false;
  if (!/^token-diag\/v\d+\.\d+\.\d+(-\w+)?$/.test(record._schema)) return false;
  if (typeof record.timestamp !== 'string') return false;
  if (typeof record.event !== 'string') return false;
  if (record.data !== undefined && (typeof record.data !== 'object' || record.data === null || Array.isArray(record.data))) return false;
  return true;
}

function buildTokenDiagRecord(event, data) {
  return {
    _schema: TOKEN_DIAG_SCHEMA,
    timestamp: new Date().toISOString(),
    event: typeof event === 'string' ? event : 'DIAG',
    ...(data && typeof data === 'object' && !Array.isArray(data) ? { data } : {}),
  };
}

function diag(msg, data) {
  if (!DIAG_ENABLED) return;
  try {
    if (!diagStream) {
      fs.mkdirSync(TOKEN_LOG_DIR, { recursive: true });
      diagStream = fs.createWriteStream(DIAG_LOG_FILE, { flags: 'a', mode: 0o644 });
      diagStream.on('error', () => { diagStream = null; });
    }
    const record = buildTokenDiagRecord(msg, data);
    if (!validateTokenDiagRecord(record)) return;
    diagStream.write(JSON.stringify(record) + '\n');
  } catch { /* best-effort */ }
}

/**
 * Always-on audit trail for token tracking lifecycle.
 *
 * Writes minimal structured events to token-tracker-audit.jsonl so that CI
 * failures can be diagnosed without AWF_DEBUG_TOKENS=1.  Each tracked
 * request emits exactly two lines: TRACK_START and TRACK_END (with result).
 */
function auditTrack(event, data) {
  try {
    if (!auditStream) {
      auditStream = createOwnerOnlyAppendStream(AUDIT_LOG_FILE, () => { auditStream = null; });
    }
    const line = { ts: Date.now(), event, ...data };
    auditStream.write(JSON.stringify(line) + '\n');
  } catch { /* best-effort */ }
}

/**
 * Persist one sanitized upstream error-response diagnostic to upstream-errors.jsonl.
 * Callers must pass fields that have already been header/body sanitized for logs.
 * This is best-effort and never throws so diagnostics cannot disrupt proxy traffic.
 */
function auditUpstreamErrorResponse(fields) {
  try {
    if (!upstreamErrorStream) {
      upstreamErrorStream = createOwnerOnlyAppendStream(UPSTREAM_ERROR_LOG_FILE, () => { upstreamErrorStream = null; });
    }

    const line = { ts: Date.now(), event: 'UPSTREAM_ERROR_RESPONSE', ...fields };
    upstreamErrorStream.write(JSON.stringify(line) + '\n');
  } catch { /* best-effort */ }
}

function auditEnclaveResponse(status, origin) {
  if (process.env.AWF_ENCLAVE_PROXY_DIAGNOSTICS !== '1') return;
  // One overflow record makes truncation distinguishable from complete evidence.
  if (enclaveResponseRecords >= 4097 ||
      !Number.isInteger(status) || status < 100 || status > 599 ||
      !['local', 'upstream'].includes(origin)) return;
  try {
    if (!enclaveResponseStream) {
      enclaveResponseStream = createOwnerOnlyAppendStream(ENCLAVE_RESPONSE_LOG_FILE,
        () => { enclaveResponseStream = null; });
    }
    enclaveResponseStream.write(JSON.stringify({ schemaVersion: 1, origin, status }) + '\n');
    enclaveResponseRecords++;
  } catch { /* best-effort */ }
}

/**
 * Get or create the JSONL append stream for token usage logs.
 * Uses a lazy singleton — created on first write.
 */
function getLogStream() {
  if (logStream) return logStream;
  if (!ensureTokenUsageFileExists()) return null;
  try {
    logStream = fs.createWriteStream(TOKEN_LOG_FILE, { flags: 'a', mode: 0o644 });
    logStream.on('error', (err) => {
      logRequest('warn', 'token_log_error', { error: err.message });
      logStream = null;
    });
    return logStream;
  } catch (err) {
    logRequest('warn', 'token_log_init_error', { error: err.message });
    return null;
  }
}

/**
 * Validate a token usage record against the token-usage schema contract.
 *
 * Checks that all required fields are present and have the expected types.
 * Logs a warning and returns false if the record is non-conformant; does
 * not throw, so a bad record is dropped rather than crashing the proxy.
 *
 * @param {object} record - The record to validate
 * @returns {boolean} true if the record is valid, false otherwise
 */
function validateTokenUsageRecord(record) {
  if (!record || typeof record !== 'object') {
    logRequest('warn', 'token_record_schema_violation', {
      field: 'record',
      expected: 'object',
      actual: record === null ? 'null' : typeof record,
    });
    return false;
  }

  const required = [
    ['_schema', 'string'],
    ['timestamp', 'string'],
    ['event', 'string'],
    ['request_id', 'string'],
    ['provider', 'string'],
    ['model', 'string'],
    ['path', 'string'],
    ['status', 'number'],
    ['streaming', 'boolean'],
    ['input_tokens', 'number'],
    ['output_tokens', 'number'],
    ['cache_read_tokens', 'number'],
    ['cache_write_tokens', 'number'],
    ['duration_ms', 'number'],
  ];

  for (const [field, expectedType] of required) {
    // eslint-disable-next-line valid-typeof
    if (typeof record[field] !== expectedType) {
      logRequest('warn', 'token_record_schema_violation', {
        request_id: record.request_id,
        field,
        expected: expectedType,
        actual: typeof record[field],
      });
      return false;
    }
  }

  if (!/^token-usage\/v\d+\.\d+\.\d+(-\w+)?$/.test(record._schema)) {
    logRequest('warn', 'token_record_schema_violation', {
      request_id: record.request_id,
      field: '_schema',
      expected: 'token-usage/v<semver>',
      actual: record._schema,
    });
    return false;
  }

  if (record.event !== 'token_usage') {
    logRequest('warn', 'token_record_schema_violation', {
      request_id: record.request_id,
      field: 'event',
      expected: 'token_usage',
      actual: record.event,
    });
    return false;
  }

  return true;
}

/**
 * Budget-notice fields for a usage record.
 *
 * `steering: { type, threshold }` is written once per threshold per run, on
 * the request that first delivered it (gh-aw reads it and expects at most one
 * per threshold, and only thresholds 80, 90, 95 and 99). The "little left"
 * notice has no threshold; a delivery of it carries `steering` for the highest
 * crossed threshold of the same kind it supersedes that was not yet recorded
 * (`legacyThreshold`), if any, since the notice states the actual amount used
 * and so conveys that threshold. `steering_delivery` is
 * written for every delivery and adds `trigger` ("threshold", "little_left",
 * or an output-token "hit"), a short conversation key (an opaque per-run identifier that does not reveal
 * prompt content; null either for a Responses request that continues a
 * stored response, which shares one entry and receives each notice once per
 * run, or for an eligible request whose opening cannot be keyed, which uses
 * run-level state) and whether this was that first delivery.
 */
function steeringRecordFields(steering) {
  if (!steering) return {};
  const { type } = steering;
  const trigger = steering.trigger ?? STEERING_TRIGGER_THRESHOLD;
  const threshold = trigger === STEERING_TRIGGER_THRESHOLD ? steering.threshold : null;
  const legacyThreshold = type === 'token' ? null : trigger === STEERING_TRIGGER_THRESHOLD
    ? (steering.first ? threshold : null)
    : (Number.isInteger(steering.legacyThreshold) ? steering.legacyThreshold : null);
  return {
    ...(legacyThreshold !== null ? { steering: { type, threshold: legacyThreshold } } : {}),
    steering_delivery: {
      type,
      trigger,
      threshold,
      conversation: steering.conversation ?? null,
      first: steering.first === true,
    },
  };
}

/**
 * Build a token usage record for JSONL persistence.
 *
 * @param {object} normalized - Normalized usage object from normalizeUsage()
 * @param {object} opts
 * @param {string} opts.requestId
 * @param {string} opts.provider
 * @param {string|null} opts.model
 * @param {string} opts.reqPath
 * @param {number} opts.status
 * @param {boolean} opts.streaming
 * @param {number} opts.duration
 * @param {number} opts.responseBytes
 * @param {string} [opts.purpose] - Trusted AWF purpose from req.awfRequestContext; wins over any caller
 * @param {object|null} [opts.caller] - Parsed x-awf-caller from req.awfCaller (untrusted attribution metadata)
 * @returns {object}
 */
function buildTokenUsageRecord(normalized, opts) {
  const {
    requestId, provider, model, reqPath, status, streaming, duration, responseBytes, purpose,
    caller, requestedEndpoint, upstreamEndpoint, steering, isDecisionEndpoint, pathSource,
  } = opts;
  return {
    _schema: TOKEN_USAGE_SCHEMA,
    timestamp: new Date().toISOString(),
    event: 'token_usage',
    request_id: requestId,
    provider,
    model: model || 'unknown',
    path: reqPath,
    ...(['logical_request', 'canonical_endpoint'].includes(pathSource) ? { path_source: pathSource } : {}),
    status,
    streaming,
    input_tokens: normalized.input_tokens,
    output_tokens: normalized.output_tokens,
    cache_read_tokens: normalized.cache_read_tokens,
    cache_write_tokens: normalized.cache_write_tokens,
    ...(typeof normalized.input_tokens_include_cache === 'boolean'
      ? { input_tokens_include_cache: normalized.input_tokens_include_cache } : {}),
    ...(purpose === 'routing_classification' && normalized.reasoning_tokens > 0 &&
      (isDecisionEndpoint ?? (getPricingEndpoint(reqPath) === 'decisions'))
      ? { reasoning_tokens: normalized.reasoning_tokens } : {}),
    duration_ms: duration,
    response_bytes: responseBytes,
    ...callerRecordFields(purpose, caller),
    ...steeringRecordFields(steering),
    ...(requestedEndpoint ? { requested_endpoint: requestedEndpoint } : {}),
    ...(upstreamEndpoint ? { upstream_endpoint: upstreamEndpoint } : {}),
  };
}

/**
 * Increment token usage metrics when a metrics sink is available.
 *
 * @param {object|null} metricsRef
 * @param {string} provider
 * @param {object} normalized
 */
function incrementTokenMetrics(metricsRef, provider, normalized) {
  if (!metricsRef) return;
  metricsRef.increment('input_tokens_total', { provider }, normalized.input_tokens);
  metricsRef.increment('output_tokens_total', { provider }, normalized.output_tokens);
}

/**
 * Write a token usage record to the JSONL log file.
 * Validates the record against the token-usage schema before writing.
 * Handles backpressure by dropping writes when the stream buffer is full.
 */
function writeTokenUsage(record) {
  if (!validateTokenUsageRecord(record)) return;

  const stream = getLogStream();
  if (stream && !stream.writableEnded) {
    const ok = stream.write(JSON.stringify(record) + '\n', () => {
      try {
        if (typeof stream.fd === 'number' && Number.isInteger(stream.fd)) {
          fs.fdatasyncSync(stream.fd);
        }
      } catch {
        // best-effort durability
      }
    });
    if (!ok) {
      // Backpressure — stream buffer full. Drop this write rather than
      // accumulating unbounded memory. The 'drain' event will unblock
      // future writes naturally.
      logRequest('warn', 'token_log_backpressure', { request_id: record.request_id });
    }
  }
}

/**
 * Close the log stream (for graceful shutdown).
 * Returns a Promise that resolves once the stream has flushed.
 */
function closeLogStream() {
  // Also close the blocked-request diagnostics stream if the module is loaded.
  let closeBlockedRequestDiagStream = () => Promise.resolve();
  try {
    ({ closeBlockedRequestDiagStream } = require('./blocked-request-diagnostics'));
  } catch { /* optional module — no-op when absent */ }

  return Promise.all([
    new Promise((resolve) => {
      let pending = 0;
      const check = () => { if (pending === 0) resolve(); };
      if (logStream) {
        pending++;
        logStream.end(() => { logStream = null; pending--; check(); });
      }
      if (diagStream) {
        pending++;
        diagStream.end(() => { diagStream = null; pending--; check(); });
      }
      if (auditStream) {
        pending++;
        auditStream.end(() => { auditStream = null; pending--; check(); });
      }
      if (upstreamErrorStream) {
        pending++;
        upstreamErrorStream.end(() => { upstreamErrorStream = null; pending--; check(); });
      }
      if (enclaveResponseStream) {
        pending++;
        enclaveResponseStream.end(() => { enclaveResponseStream = null; pending--; check(); });
      }
      if (pending === 0) resolve();
    }),
    closeBlockedRequestDiagStream(),
  ]).then(() => {});
}

module.exports = {
  TOKEN_LOG_FILE,
  AUDIT_LOG_FILE,
  UPSTREAM_ERROR_LOG_FILE,
  TOKEN_USAGE_SCHEMA,
  TOKEN_DIAG_SCHEMA,
  diag,
  auditTrack,
  auditUpstreamErrorResponse,
  auditEnclaveResponse,
  buildTokenDiagRecord,
  buildTokenUsageRecord,
  incrementTokenMetrics,
  validateTokenDiagRecord,
  validateTokenUsageRecord,
  writeTokenUsage,
  closeLogStream,
};

ensureTokenUsageFileExists();
