/**
 * Structured JSON logging for AWF API Proxy.
 *
 * Every log line is a single JSON object written to stdout.
 * Zero external dependencies — uses Node.js built-in crypto.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { parseBodyAsObject } = require('./body-utils');
const { redactTrustedServiceSecrets } = require('./trusted-service');

// Only fixed protocol labels may reach shape logs, never caller-supplied types.
const INPUT_ITEM_TYPES = new Set([
  'message', 'function_call', 'function_call_output', 'reasoning',
  'item_reference', 'custom_tool_call', 'custom_tool_call_output',
]);
const CONTENT_PART_TYPES = new Set([
  'input_text', 'input_image', 'input_file', 'input_audio', 'output_text',
  'text', 'image', 'image_url', 'audio', 'refusal',
]);

/**
 * Log Copilot/OpenAI content types/counts without prompts, tool outputs or image data.
 * Counts stay bounded in size even for large histories or unrecognized types.
 */
function logRequestShape(body, provider, requestId, stage) {
  if ((provider !== 'copilot' && provider !== 'openai') || body.length === 0) return;
  const parsed = parseBodyAsObject(body);
  const fields = { request_id: requestId, provider, stage, body_bytes: body.length };
  if (!parsed) {
    logRequest('debug', 'request_shape', { ...fields, body_format: 'unrecognized' });
    return;
  }
  const inputTypes = {};
  const contentTypes = {};
  const outputTypes = {};
  function count(counts, type, allowed) {
    const label = allowed.has(type) ? type : 'unknown';
    counts[label] = (counts[label] || 0) + 1;
  }
  function countContent(content, counts) {
    if (typeof content === 'string') {
      count(counts, 'text', CONTENT_PART_TYPES);
    } else if (Array.isArray(content)) {
      for (const part of content) count(counts, part?.type, CONTENT_PART_TYPES);
    }
  }
  if (typeof parsed.input === 'string') countContent(parsed.input, contentTypes);
  const items = Array.isArray(parsed.input) ? parsed.input
    : Array.isArray(parsed.messages) ? parsed.messages : [];
  for (const item of items) {
    count(inputTypes, item?.type ?? (item?.role ? 'message' : 'unknown'), INPUT_ITEM_TYPES);
    countContent(item?.content, contentTypes);
    if (item?.type === 'function_call_output') countContent(item.output, outputTypes);
  }
  logRequest('debug', 'request_shape', {
    ...fields,
    input_item_types: inputTypes,
    content_part_types: contentTypes,
    tool_output_part_types: outputTypes,
  });
}

/**
 * Generate a unique request ID (UUID v4).
 * @returns {string}
 */
function generateRequestId() {
  return crypto.randomUUID();
}

/**
 * Strip control characters and limit length for safe logging.
 * Newline characters are removed to prevent log injection via line splitting.
 * @param {string} str
 * @param {number} [maxLen=200]
 * @returns {string}
 */
function sanitizeForLog(str, maxLen = 200) {
  if (typeof str !== 'string') return '';
  // Remove ASCII control characters, including CR and LF, then truncate
  // eslint-disable-next-line no-control-regex
  return str.replace(/[\x00-\x1f\x7f]/g, '').slice(0, maxLen);
}

/** Persist only metadata needed by the host's native-session normalizer. */
function persistSessionEvent(line) {
  let fd;
  try {
    const projected = {};
    if (typeof line.timestamp === 'string' &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(line.timestamp)) {
      projected.timestamp = line.timestamp;
    }
    for (const key of ['event', 'request_id', 'rid', 'provider', 'model']) {
      const value = line[key];
      if (typeof value === 'string' && value.length <= 256 &&
          /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(value) && !value.includes('://')) {
        projected[key] = value;
      }
    }
    if (!projected.event) return;
    if (['debug', 'info', 'warn', 'error', 'trace'].includes(line.level)) projected.level = line.level;
    if (Number.isInteger(line.status) && line.status >= 100 && line.status <= 599) projected.status = line.status;
    if ([80, 90, 95, 99, null].includes(line.threshold)) projected.threshold = line.threshold;
    if (['threshold', 'little_left'].includes(line.trigger)) projected.trigger = line.trigger;
    if (line.conversation === null ||
        typeof line.conversation === 'string' && /^[a-f0-9]{12}$/.test(line.conversation)) {
      projected.conversation = line.conversation;
    }
    for (const key of ['error_code', 'error_type', 'error_param']) {
      if (typeof line[key] === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(line[key])) projected[key] = line[key];
    }
    const directory = process.env.AWF_TOKEN_LOG_DIR || '/var/log/api-proxy';
    fs.mkdirSync(directory, { recursive: true });
    fd = fs.openSync(path.join(directory, 'proxy-events.jsonl'),
      fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT |
        fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return;
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, JSON.stringify(projected) + '\n');
  } catch {
    // Evidence persistence must never change proxy traffic or recursively log.
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Best-effort evidence only. */ }
    }
  }
}

/**
 * Write a structured JSON log line to stdout.
 *
 * @param {string} level   - "debug" | "info" | "warn" | "error"
 * @param {string} event   - e.g. "request_start", "request_complete", "request_error", "startup"
 * @param {object} [fields] - Additional key/value pairs merged into the log line
 */
function logRequest(level, event, fields = {}) {
  const sensitiveTarget = (process.env.AWF_SENSITIVE_OPENAI_TARGET || '').trim();
  const redact = (value) => {
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redact(item)]));
    value = redactTrustedServiceSecrets(value);
    if (!sensitiveTarget || typeof value !== 'string') return value;
    return value.replace(
      new RegExp(sensitiveTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'),
      '[REDACTED]'
    );
  };
  const line = {
    timestamp: new Date().toISOString(),
    level,
    event,
    ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, redact(value)])),
  };
  // Keep the existing stdout stream; durable session evidence is metadata-only.
  process.stdout.write(JSON.stringify(line) + '\n');
  persistSessionEvent(line);
}

module.exports = { generateRequestId, sanitizeForLog, logRequest, logRequestShape };
