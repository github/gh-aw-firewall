/* global Buffer, URL, module */
'use strict';

const MAX_BROWSER_STEPS = 50;
const MAX_TOTAL_RUN_TIMEOUT_MS = 120_000;
const DEFAULT_TOTAL_RUN_TIMEOUT_MS = 60_000;
const MAX_STEP_WAIT_TIMEOUT_MS = 30_000;
const MAX_PATH_BYTES = 4096;
const MAX_SELECTOR_BYTES = 1024;
const MAX_REF_BYTES = 256;
const MAX_FILL_VALUE_BYTES = 32 * 1024;
const MAX_TEXT_ASSERT_BYTES = 1024;
const MAX_DOM_SNAPSHOT_BYTES = 64 * 1024;
const MIN_DOM_SNAPSHOT_BYTES = 256;
const MAX_DOM_SNAPSHOT_DEPTH = 20;
const MAX_DIALOGS = 64;
const MAX_BROWSER_REQUEST_BYTES = 512 * 1024;
const MAX_BROWSER_RESPONSE_BYTES = 2 * 1024 * 1024;

const ALLOWED_WAIT_UNTIL = new Set(['load', 'domcontentloaded', 'networkidle']);
const ALLOWED_ASSERT_DIALOG_TYPES = new Set(['alert', 'confirm', 'prompt']);
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

class BrowserValidationError extends Error {
  constructor(message, mcpMessage = message) {
    super(message);
    this.name = 'BrowserValidationError';
    this.reason = 'invalid_request';
    this.mcpMessage = mcpMessage;
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertOnlyKeys(obj, allowed, label, mcpLabel = label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new BrowserValidationError(`Unexpected field "${key}" in ${label}`, `Unexpected field in ${mcpLabel}`);
    }
  }
}

function boundedString(value, maxBytes, label, allowEmpty = false) {
  const invalid = `${label} is invalid`;
  if (typeof value !== 'string') {
    throw new BrowserValidationError(`${label} must be a string`, invalid);
  }
  if (!allowEmpty && value.length === 0) {
    throw new BrowserValidationError(`${label} must not be empty`, invalid);
  }
  if (Buffer.byteLength(value, 'utf8') > maxBytes) {
    throw new BrowserValidationError(`${label} exceeds ${maxBytes} bytes`, invalid);
  }
  return value;
}

function optionalInt(value, min, max, label) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < min || value > max)) {
    throw new BrowserValidationError(`${label} must be an integer between ${min} and ${max}`, `${label} is invalid`);
  }
  return value;
}

function optionalBoolean(value, label, mcpMessage) {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new BrowserValidationError(`${label} must be a boolean`, mcpMessage);
  }
  return value;
}

function validateOriginRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (Buffer.byteLength(value, 'utf8') > MAX_PATH_BYTES) return undefined;
  if (!value.startsWith('/') || value.startsWith('//')) return undefined;
  if (value.includes('\\') || CONTROL_CHAR_RE.test(value)) return undefined;
  try {
    const resolved = new URL(value, 'http://127.0.0.1');
    if (
      resolved.protocol !== 'http:'
      || resolved.origin !== 'http://127.0.0.1'
      || resolved.username
      || resolved.password
      || resolved.pathname.startsWith('//')
    ) {
      return undefined;
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return undefined;
  }
}

function navigation(raw, requirePath) {
  const prefix = requirePath ? 'goto.' : '';
  const result = {};
  if (requirePath || raw.path !== undefined) {
    const path = validateOriginRelativePath(raw.path);
    if (!path) {
      const message = `${prefix}path must be an origin-relative path starting with /`;
      throw new BrowserValidationError(`${message} (external URLs and schemes are forbidden)`, message);
    }
    result.path = path;
  }
  if (raw.wait_until !== undefined) {
    if (!ALLOWED_WAIT_UNTIL.has(raw.wait_until)) {
      throw new BrowserValidationError(
        `${prefix}wait_until must be load, domcontentloaded, or networkidle`,
        `${prefix}wait_until is invalid`,
      );
    }
    result.wait_until = raw.wait_until;
  }
  return result;
}

function selectorFields(raw) {
  return raw.selector === undefined
    ? {}
    : { selector: boundedString(raw.selector, MAX_SELECTOR_BYTES, `${raw.action}.selector`) };
}

function clickOrFill(raw) {
  const { action } = raw;
  const keys = ['action', 'selector', 'ref'];
  if (action === 'fill') keys.push('value');
  assertOnlyKeys(raw, keys, `${action} step`);
  const step = { action, ...selectorFields(raw) };
  if (raw.ref !== undefined) step.ref = boundedString(raw.ref, MAX_REF_BYTES, `${action}.ref`);
  if (!step.selector && !step.ref) {
    throw new BrowserValidationError(`${action} step requires selector or ref`, `${action} requires selector or ref`);
  }
  if (action === 'fill') step.value = boundedString(raw.value, MAX_FILL_VALUE_BYTES, 'fill.value', true);
  return step;
}

function snapshotOptions(raw, prefix) {
  const message = prefix ? 'snapshot boolean options are invalid' : 'include_storage and include_screenshot must be booleans';
  const storage = optionalBoolean(raw.include_storage, `${prefix}include_storage`, message);
  const screenshot = optionalBoolean(raw.include_screenshot, `${prefix}include_screenshot`, message);
  return {
    ...(storage !== undefined ? { include_storage: storage } : {}),
    ...(screenshot !== undefined ? { include_screenshot: screenshot } : {}),
  };
}

function snapshot(raw) {
  assertOnlyKeys(raw, ['action', 'max_depth', 'max_bytes', 'include_storage', 'include_screenshot'], 'snapshot step');
  const maxDepth = optionalInt(raw.max_depth, 1, MAX_DOM_SNAPSHOT_DEPTH, 'snapshot.max_depth');
  const maxBytes = optionalInt(raw.max_bytes, MIN_DOM_SNAPSHOT_BYTES, MAX_DOM_SNAPSHOT_BYTES, 'snapshot.max_bytes');
  return {
    action: 'snapshot',
    ...(maxDepth !== undefined ? { max_depth: maxDepth } : {}),
    ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
    ...snapshotOptions(raw, 'snapshot.'),
  };
}

function assertDialog(raw) {
  assertOnlyKeys(raw, ['action', 'type', 'message_contains', 'min_count'], 'assert_dialog step');
  const step = { action: 'assert_dialog' };
  if (raw.type !== undefined) {
    if (!ALLOWED_ASSERT_DIALOG_TYPES.has(raw.type)) {
      throw new BrowserValidationError('assert_dialog.type must be alert, confirm, or prompt', 'assert_dialog.type is invalid');
    }
    step.type = raw.type;
  }
  if (raw.message_contains !== undefined) {
    step.message_contains = boundedString(raw.message_contains, MAX_TEXT_ASSERT_BYTES, 'assert_dialog.message_contains');
  }
  if (raw.min_count !== undefined) step.min_count = optionalInt(raw.min_count, 0, MAX_DIALOGS, 'assert_dialog.min_count');
  return step;
}

function validateBrowserStep(raw) {
  if (!isPlainObject(raw) || typeof raw.action !== 'string') {
    throw new BrowserValidationError('Step must be an object with a string action');
  }
  switch (raw.action) {
    case 'goto':
      assertOnlyKeys(raw, ['action', 'path', 'wait_until'], 'goto step');
      return { action: 'goto', ...navigation(raw, true) };
    case 'click':
    case 'fill':
      return clickOrFill(raw);
    case 'submit':
      assertOnlyKeys(raw, ['action', 'selector'], 'submit step');
      return { action: 'submit', ...selectorFields(raw) };
    case 'wait_for': {
      assertOnlyKeys(raw, ['action', 'selector', 'text', 'timeout_ms'], 'wait_for step');
      const step = { action: 'wait_for', ...selectorFields(raw) };
      if (raw.text !== undefined) step.text = boundedString(raw.text, MAX_TEXT_ASSERT_BYTES, 'wait_for.text');
      if (!step.selector && !step.text) {
        throw new BrowserValidationError('wait_for step requires selector or text', 'wait_for requires selector or text');
      }
      if (raw.timeout_ms !== undefined) {
        step.timeout_ms = optionalInt(raw.timeout_ms, 1, MAX_STEP_WAIT_TIMEOUT_MS, 'wait_for.timeout_ms');
      }
      return step;
    }
    case 'snapshot':
      return snapshot(raw);
    case 'assert_dialog':
      return assertDialog(raw);
    case 'assert_dom': {
      assertOnlyKeys(raw, ['action', 'selector', 'text_contains', 'exists'], 'assert_dom step');
      const step = { action: 'assert_dom', ...selectorFields(raw) };
      if (raw.text_contains !== undefined) {
        step.text_contains = boundedString(raw.text_contains, MAX_TEXT_ASSERT_BYTES, 'assert_dom.text_contains');
      }
      const missingTarget = !step.selector && !step.text_contains;
      const missingMessage = 'assert_dom requires selector or text_contains';
      if (raw.exists !== undefined) {
        // MCP reports a missing target before a malformed exists flag.
        step.exists = optionalBoolean(raw.exists, 'assert_dom.exists', missingTarget ? missingMessage : 'assert_dom.exists is invalid');
      }
      if (missingTarget) {
        throw new BrowserValidationError('assert_dom step requires selector or text_contains', missingMessage);
      }
      return step;
    }
    default:
      throw new BrowserValidationError(
        `Disallowed browser step action: "${raw.action}"`, `Disallowed browser step action: ${raw.action}`,
      );
  }
}

function assertRequest(raw, keys, tool) {
  if (!isPlainObject(raw)) {
    throw new BrowserValidationError('Request body must be a JSON object', 'Arguments must be an object');
  }
  assertOnlyKeys(raw, keys, `${tool} request`, `${tool} arguments`);
}

function timeoutFields(raw) {
  return raw.timeout_ms === undefined
    ? {}
    : { timeout_ms: optionalInt(raw.timeout_ms, 100, MAX_TOTAL_RUN_TIMEOUT_MS, 'timeout_ms') };
}

function validateBrowserRunRequest(raw) {
  assertRequest(raw, ['steps', 'timeout_ms', 'include_storage', 'include_screenshot'], 'enclave_browser_run');
  if (!Array.isArray(raw.steps) || raw.steps.length === 0 || raw.steps.length > MAX_BROWSER_STEPS) {
    throw new BrowserValidationError(
      `steps must be an array of 1 to ${MAX_BROWSER_STEPS} declarative steps`,
      `steps must contain 1 to ${MAX_BROWSER_STEPS} items`,
    );
  }
  return { steps: Array.from(raw.steps, validateBrowserStep), ...timeoutFields(raw), ...snapshotOptions(raw, '') };
}

function validateBrowserOpenRequest(raw = {}) {
  assertRequest(raw, ['path', 'wait_until', 'timeout_ms'], 'enclave_browser_open');
  return { ...navigation(raw, false), ...timeoutFields(raw) };
}

function sessionId(raw) {
  if (typeof raw.session_id !== 'string' || !SESSION_ID_RE.test(raw.session_id)) {
    throw new BrowserValidationError('session_id is invalid');
  }
  return raw.session_id;
}

function validateBrowserSessionActionRequest(raw) {
  assertRequest(raw, ['session_id', 'step', 'timeout_ms'], 'enclave_browser_action');
  return { session_id: sessionId(raw), step: validateBrowserStep(raw.step), ...timeoutFields(raw) };
}

function validateBrowserCloseRequest(raw) {
  assertRequest(raw, ['session_id'], 'enclave_browser_close');
  return { session_id: sessionId(raw) };
}

module.exports = {
  MAX_BROWSER_STEPS, MAX_TOTAL_RUN_TIMEOUT_MS, DEFAULT_TOTAL_RUN_TIMEOUT_MS, MAX_STEP_WAIT_TIMEOUT_MS,
  MAX_PATH_BYTES, MAX_SELECTOR_BYTES, MAX_REF_BYTES, MAX_FILL_VALUE_BYTES, MAX_TEXT_ASSERT_BYTES,
  MAX_DOM_SNAPSHOT_BYTES, MIN_DOM_SNAPSHOT_BYTES, MAX_DOM_SNAPSHOT_DEPTH, MAX_DIALOGS,
  MAX_BROWSER_REQUEST_BYTES, MAX_BROWSER_RESPONSE_BYTES,
  BrowserValidationError, isPlainObject, validateOriginRelativePath, validateBrowserStep,
  validateBrowserRunRequest, validateBrowserOpenRequest, validateBrowserSessionActionRequest, validateBrowserCloseRequest,
};
