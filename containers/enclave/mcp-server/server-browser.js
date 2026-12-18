'use strict';

const MAX_BROWSER_STEPS = 50;
const MAX_TOTAL_RUN_TIMEOUT_MS = 120_000;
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

const ERROR_REASONS = new Set([
  'invalid_request',
  'rate_limited',
  'quota_exhausted',
  'timeout',
  'cancelled',
  'response_too_large',
  'request_failed',
]);

const STEP_SCHEMA = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    action: Object.freeze({
      type: 'string',
      enum: Object.freeze([
        'goto',
        'click',
        'fill',
        'submit',
        'wait_for',
        'snapshot',
        'assert_dialog',
        'assert_dom',
      ]),
    }),
    path: Object.freeze({ type: 'string', description: 'Origin-relative path starting with /.' }),
    wait_until: Object.freeze({ type: 'string', enum: Object.freeze(['load', 'domcontentloaded', 'networkidle']) }),
    selector: Object.freeze({ type: 'string' }),
    ref: Object.freeze({ type: 'string' }),
    value: Object.freeze({ type: 'string' }),
    text: Object.freeze({ type: 'string' }),
    timeout_ms: Object.freeze({ type: 'integer', minimum: 1, maximum: MAX_STEP_WAIT_TIMEOUT_MS }),
    max_depth: Object.freeze({ type: 'integer', minimum: 1, maximum: MAX_DOM_SNAPSHOT_DEPTH }),
    max_bytes: Object.freeze({ type: 'integer', minimum: MIN_DOM_SNAPSHOT_BYTES, maximum: MAX_DOM_SNAPSHOT_BYTES }),
    include_storage: Object.freeze({ type: 'boolean' }),
    include_screenshot: Object.freeze({ type: 'boolean' }),
    type: Object.freeze({ type: 'string', enum: Object.freeze(['alert', 'confirm', 'prompt']) }),
    message_contains: Object.freeze({ type: 'string' }),
    min_count: Object.freeze({ type: 'integer', minimum: 0, maximum: MAX_DIALOGS }),
    text_contains: Object.freeze({ type: 'string' }),
    exists: Object.freeze({ type: 'boolean' }),
  }),
  required: Object.freeze(['action']),
  additionalProperties: false,
});

const browserRunTool = Object.freeze({
  name: 'enclave_browser_run',
  description:
    'Run a bounded declarative sequence of browser steps against the paired enclave target server '
    + '(origin-relative paths starting with / only) and return sanitized observations plus signed HTTP and browser receipts.',
  inputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      steps: Object.freeze({
        type: 'array',
        minItems: 1,
        maxItems: MAX_BROWSER_STEPS,
        items: STEP_SCHEMA,
      }),
      timeout_ms: Object.freeze({ type: 'integer', minimum: 100, maximum: MAX_TOTAL_RUN_TIMEOUT_MS }),
      include_storage: Object.freeze({ type: 'boolean' }),
      include_screenshot: Object.freeze({ type: 'boolean' }),
    }),
    required: Object.freeze(['steps']),
    additionalProperties: false,
  }),
});

const browserOpenTool = Object.freeze({
  name: 'enclave_browser_open',
  description:
    'Open an ephemeral browser session pinned to the paired enclave target server and optionally navigate to an origin-relative path.',
  inputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      path: Object.freeze({ type: 'string', description: 'Optional origin-relative path starting with /.' }),
      wait_until: Object.freeze({ type: 'string', enum: Object.freeze(['load', 'domcontentloaded', 'networkidle']) }),
      timeout_ms: Object.freeze({ type: 'integer', minimum: 100, maximum: MAX_TOTAL_RUN_TIMEOUT_MS }),
    }),
    additionalProperties: false,
  }),
});

const browserActionTool = Object.freeze({
  name: 'enclave_browser_action',
  description:
    'Execute a single declarative browser step inside an active enclave browser session and return sanitized observations plus signed receipts.',
  inputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      session_id: Object.freeze({ type: 'string' }),
      step: STEP_SCHEMA,
      timeout_ms: Object.freeze({ type: 'integer', minimum: 100, maximum: MAX_TOTAL_RUN_TIMEOUT_MS }),
    }),
    required: Object.freeze(['session_id', 'step']),
    additionalProperties: false,
  }),
});

const browserCloseTool = Object.freeze({
  name: 'enclave_browser_close',
  description: 'Close an active enclave browser session and discard its ephemeral browser profile.',
  inputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      session_id: Object.freeze({ type: 'string' }),
    }),
    required: Object.freeze(['session_id']),
    additionalProperties: false,
  }),
});

const browserTools = Object.freeze([
  browserRunTool,
  browserOpenTool,
  browserActionTool,
  browserCloseTool,
]);

const BROWSER_TOOL_NAMES = Object.freeze(browserTools.map((tool) => tool.name));

function toolError(reason, message) {
  const result = message ? { status: 'error', reason, message } : { status: 'error', reason };
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: result,
    isError: true,
  };
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj, allowed) {
  return Object.keys(obj).every((key) => allowed.has(key));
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

function isBoundedString(value, maxBytes, allowEmpty = false) {
  if (typeof value !== 'string') return false;
  if (!allowEmpty && value.length === 0) return false;
  return Buffer.byteLength(value, 'utf8') <= maxBytes;
}

function isOptionalInt(value, min, max) {
  if (value === undefined) return true;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isOptionalBool(value) {
  return value === undefined || typeof value === 'boolean';
}

function validateBrowserStep(raw) {
  if (!isPlainObject(raw) || typeof raw.action !== 'string') {
    return { error: 'Step must be an object with a string action' };
  }
  switch (raw.action) {
    case 'goto': {
      if (!hasOnlyKeys(raw, new Set(['action', 'path', 'wait_until']))) {
        return { error: 'Unexpected field in goto step' };
      }
      const path = validateOriginRelativePath(raw.path);
      if (!path) {
        return { error: 'goto.path must be an origin-relative path starting with /' };
      }
      if (raw.wait_until !== undefined && !ALLOWED_WAIT_UNTIL.has(raw.wait_until)) {
        return { error: 'goto.wait_until is invalid' };
      }
      return {
        value: { action: 'goto', path, ...(raw.wait_until ? { wait_until: raw.wait_until } : {}) },
      };
    }
    case 'click': {
      if (!hasOnlyKeys(raw, new Set(['action', 'selector', 'ref']))) {
        return { error: 'Unexpected field in click step' };
      }
      const hasSelector = raw.selector !== undefined;
      const hasRef = raw.ref !== undefined;
      if (!hasSelector && !hasRef) return { error: 'click requires selector or ref' };
      if (hasSelector && !isBoundedString(raw.selector, MAX_SELECTOR_BYTES)) {
        return { error: 'click.selector is invalid' };
      }
      if (hasRef && !isBoundedString(raw.ref, MAX_REF_BYTES)) {
        return { error: 'click.ref is invalid' };
      }
      return {
        value: {
          action: 'click',
          ...(hasSelector ? { selector: raw.selector } : {}),
          ...(hasRef ? { ref: raw.ref } : {}),
        },
      };
    }
    case 'fill': {
      if (!hasOnlyKeys(raw, new Set(['action', 'selector', 'ref', 'value']))) {
        return { error: 'Unexpected field in fill step' };
      }
      const hasSelector = raw.selector !== undefined;
      const hasRef = raw.ref !== undefined;
      if (!hasSelector && !hasRef) return { error: 'fill requires selector or ref' };
      if (hasSelector && !isBoundedString(raw.selector, MAX_SELECTOR_BYTES)) {
        return { error: 'fill.selector is invalid' };
      }
      if (hasRef && !isBoundedString(raw.ref, MAX_REF_BYTES)) {
        return { error: 'fill.ref is invalid' };
      }
      if (!isBoundedString(raw.value, MAX_FILL_VALUE_BYTES, true)) {
        return { error: 'fill.value is invalid' };
      }
      return {
        value: {
          action: 'fill',
          ...(hasSelector ? { selector: raw.selector } : {}),
          ...(hasRef ? { ref: raw.ref } : {}),
          value: raw.value,
        },
      };
    }
    case 'submit': {
      if (!hasOnlyKeys(raw, new Set(['action', 'selector']))) {
        return { error: 'Unexpected field in submit step' };
      }
      if (raw.selector !== undefined && !isBoundedString(raw.selector, MAX_SELECTOR_BYTES)) {
        return { error: 'submit.selector is invalid' };
      }
      return {
        value: { action: 'submit', ...(raw.selector !== undefined ? { selector: raw.selector } : {}) },
      };
    }
    case 'wait_for': {
      if (!hasOnlyKeys(raw, new Set(['action', 'selector', 'text', 'timeout_ms']))) {
        return { error: 'Unexpected field in wait_for step' };
      }
      const hasSelector = raw.selector !== undefined;
      const hasText = raw.text !== undefined;
      if (!hasSelector && !hasText) return { error: 'wait_for requires selector or text' };
      if (hasSelector && !isBoundedString(raw.selector, MAX_SELECTOR_BYTES)) {
        return { error: 'wait_for.selector is invalid' };
      }
      if (hasText && !isBoundedString(raw.text, MAX_TEXT_ASSERT_BYTES)) {
        return { error: 'wait_for.text is invalid' };
      }
      if (!isOptionalInt(raw.timeout_ms, 1, MAX_STEP_WAIT_TIMEOUT_MS)) {
        return { error: 'wait_for.timeout_ms is invalid' };
      }
      return {
        value: {
          action: 'wait_for',
          ...(hasSelector ? { selector: raw.selector } : {}),
          ...(hasText ? { text: raw.text } : {}),
          ...(raw.timeout_ms !== undefined ? { timeout_ms: raw.timeout_ms } : {}),
        },
      };
    }
    case 'snapshot': {
      if (!hasOnlyKeys(raw, new Set(['action', 'max_depth', 'max_bytes', 'include_storage', 'include_screenshot']))) {
        return { error: 'Unexpected field in snapshot step' };
      }
      if (!isOptionalInt(raw.max_depth, 1, MAX_DOM_SNAPSHOT_DEPTH)) {
        return { error: 'snapshot.max_depth is invalid' };
      }
      if (!isOptionalInt(raw.max_bytes, MIN_DOM_SNAPSHOT_BYTES, MAX_DOM_SNAPSHOT_BYTES)) {
        return { error: 'snapshot.max_bytes is invalid' };
      }
      if (!isOptionalBool(raw.include_storage) || !isOptionalBool(raw.include_screenshot)) {
        return { error: 'snapshot boolean options are invalid' };
      }
      return {
        value: {
          action: 'snapshot',
          ...(raw.max_depth !== undefined ? { max_depth: raw.max_depth } : {}),
          ...(raw.max_bytes !== undefined ? { max_bytes: raw.max_bytes } : {}),
          ...(raw.include_storage !== undefined ? { include_storage: raw.include_storage } : {}),
          ...(raw.include_screenshot !== undefined ? { include_screenshot: raw.include_screenshot } : {}),
        },
      };
    }
    case 'assert_dialog': {
      if (!hasOnlyKeys(raw, new Set(['action', 'type', 'message_contains', 'min_count']))) {
        return { error: 'Unexpected field in assert_dialog step' };
      }
      if (raw.type !== undefined && !ALLOWED_ASSERT_DIALOG_TYPES.has(raw.type)) {
        return { error: 'assert_dialog.type is invalid' };
      }
      if (raw.message_contains !== undefined && !isBoundedString(raw.message_contains, MAX_TEXT_ASSERT_BYTES)) {
        return { error: 'assert_dialog.message_contains is invalid' };
      }
      if (!isOptionalInt(raw.min_count, 0, MAX_DIALOGS)) {
        return { error: 'assert_dialog.min_count is invalid' };
      }
      return {
        value: {
          action: 'assert_dialog',
          ...(raw.type !== undefined ? { type: raw.type } : {}),
          ...(raw.message_contains !== undefined ? { message_contains: raw.message_contains } : {}),
          ...(raw.min_count !== undefined ? { min_count: raw.min_count } : {}),
        },
      };
    }
    case 'assert_dom': {
      if (!hasOnlyKeys(raw, new Set(['action', 'selector', 'text_contains', 'exists']))) {
        return { error: 'Unexpected field in assert_dom step' };
      }
      const hasSelector = raw.selector !== undefined;
      const hasText = raw.text_contains !== undefined;
      if (!hasSelector && !hasText) return { error: 'assert_dom requires selector or text_contains' };
      if (hasSelector && !isBoundedString(raw.selector, MAX_SELECTOR_BYTES)) {
        return { error: 'assert_dom.selector is invalid' };
      }
      if (hasText && !isBoundedString(raw.text_contains, MAX_TEXT_ASSERT_BYTES)) {
        return { error: 'assert_dom.text_contains is invalid' };
      }
      if (!isOptionalBool(raw.exists)) return { error: 'assert_dom.exists is invalid' };
      return {
        value: {
          action: 'assert_dom',
          ...(hasSelector ? { selector: raw.selector } : {}),
          ...(hasText ? { text_contains: raw.text_contains } : {}),
          ...(raw.exists !== undefined ? { exists: raw.exists } : {}),
        },
      };
    }
    default:
      return { error: `Disallowed browser step action: ${raw.action}` };
  }
}

function validateBrowserRunRequest(raw) {
  if (!isPlainObject(raw)) return { error: 'Arguments must be an object' };
  if (!hasOnlyKeys(raw, new Set(['steps', 'timeout_ms', 'include_storage', 'include_screenshot']))) {
    return { error: 'Unexpected field in enclave_browser_run arguments' };
  }
  if (!Array.isArray(raw.steps) || raw.steps.length === 0 || raw.steps.length > MAX_BROWSER_STEPS) {
    return { error: `steps must contain 1 to ${MAX_BROWSER_STEPS} items` };
  }
  const steps = [];
  for (const item of raw.steps) {
    const validated = validateBrowserStep(item);
    if (validated.error) return { error: validated.error };
    steps.push(validated.value);
  }
  if (!isOptionalInt(raw.timeout_ms, 100, MAX_TOTAL_RUN_TIMEOUT_MS)) {
    return { error: 'timeout_ms is invalid' };
  }
  if (!isOptionalBool(raw.include_storage) || !isOptionalBool(raw.include_screenshot)) {
    return { error: 'include_storage and include_screenshot must be booleans' };
  }
  return {
    value: {
      steps,
      ...(raw.timeout_ms !== undefined ? { timeout_ms: raw.timeout_ms } : {}),
      ...(raw.include_storage !== undefined ? { include_storage: raw.include_storage } : {}),
      ...(raw.include_screenshot !== undefined ? { include_screenshot: raw.include_screenshot } : {}),
    },
  };
}

function validateBrowserOpenRequest(raw) {
  const input = raw === undefined || raw === null ? {} : raw;
  if (!isPlainObject(input)) return { error: 'Arguments must be an object' };
  if (!hasOnlyKeys(input, new Set(['path', 'wait_until', 'timeout_ms']))) {
    return { error: 'Unexpected field in enclave_browser_open arguments' };
  }
  let path;
  if (input.path !== undefined) {
    path = validateOriginRelativePath(input.path);
    if (!path) return { error: 'path must be an origin-relative path starting with /' };
  }
  if (input.wait_until !== undefined && !ALLOWED_WAIT_UNTIL.has(input.wait_until)) {
    return { error: 'wait_until is invalid' };
  }
  if (!isOptionalInt(input.timeout_ms, 100, MAX_TOTAL_RUN_TIMEOUT_MS)) {
    return { error: 'timeout_ms is invalid' };
  }
  return {
    value: {
      ...(path !== undefined ? { path } : {}),
      ...(input.wait_until !== undefined ? { wait_until: input.wait_until } : {}),
      ...(input.timeout_ms !== undefined ? { timeout_ms: input.timeout_ms } : {}),
    },
  };
}

function validateBrowserActionRequest(raw) {
  if (!isPlainObject(raw)) return { error: 'Arguments must be an object' };
  if (!hasOnlyKeys(raw, new Set(['session_id', 'step', 'timeout_ms']))) {
    return { error: 'Unexpected field in enclave_browser_action arguments' };
  }
  if (typeof raw.session_id !== 'string' || !SESSION_ID_RE.test(raw.session_id)) {
    return { error: 'session_id is invalid' };
  }
  const step = validateBrowserStep(raw.step);
  if (step.error) return { error: step.error };
  if (!isOptionalInt(raw.timeout_ms, 100, MAX_TOTAL_RUN_TIMEOUT_MS)) {
    return { error: 'timeout_ms is invalid' };
  }
  return {
    value: {
      session_id: raw.session_id,
      step: step.value,
      ...(raw.timeout_ms !== undefined ? { timeout_ms: raw.timeout_ms } : {}),
    },
  };
}

function validateBrowserCloseRequest(raw) {
  if (!isPlainObject(raw)) return { error: 'Arguments must be an object' };
  if (!hasOnlyKeys(raw, new Set(['session_id']))) {
    return { error: 'Unexpected field in enclave_browser_close arguments' };
  }
  if (typeof raw.session_id !== 'string' || !SESSION_ID_RE.test(raw.session_id)) {
    return { error: 'session_id is invalid' };
  }
  return { value: { session_id: raw.session_id } };
}

async function forwardBrowserBroker(socketPath, routePath, payload, signal) {
  const http = require('node:http');
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (body.length > MAX_BROWSER_REQUEST_BYTES) {
    return toolError('invalid_request', 'Browser request exceeds maximum size');
  }
  const response = await new Promise((resolve, reject) => {
    const request = http.request({
      socketPath,
      method: 'POST',
      path: routePath,
      signal,
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
      },
    }, resolve);
    request.on('error', reject);
    request.end(body);
  });
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_BROWSER_RESPONSE_BYTES) return toolError('response_too_large');
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  const result = JSON.parse(text);
  if (!isPlainObject(result)) throw new Error('Invalid browser broker response');
  if (response.statusCode !== 200) {
    const reason = result.status === 'error' && ERROR_REASONS.has(result.reason)
      ? result.reason
      : 'request_failed';
    return toolError(reason, typeof result.message === 'string' ? result.message.slice(0, 256) : undefined);
  }
  return {
    content: [{ type: 'text', text }],
    structuredContent: result,
    ...(result.status === 'error' ? { isError: true } : {}),
  };
}

function createEndpointHandler(socketPath, routePath, validator, shutdown) {
  return {
    async handle(args, signal) {
      const validated = validator(args);
      if (validated.error) {
        return toolError('invalid_request', validated.error);
      }
      const timeoutMs = (validated.value.timeout_ms ?? 60_000) + 15_000;
      const deadline = AbortSignal.timeout(Math.min(timeoutMs, MAX_TOTAL_RUN_TIMEOUT_MS + 15_000));
      try {
        const signals = [shutdown.signal, deadline];
        if (signal) signals.push(signal);
        return await forwardBrowserBroker(socketPath, routePath, validated.value, AbortSignal.any(signals));
      } catch {
        return toolError(
          signal?.aborted || shutdown.signal.aborted
            ? 'cancelled'
            : deadline.aborted
              ? 'timeout'
              : 'request_failed',
        );
      }
    },
    close() {
      shutdown.abort();
    },
  };
}

function createBrowserHandlers(socketPath) {
  const shutdown = new AbortController();
  return {
    [browserRunTool.name]: createEndpointHandler(socketPath, '/run', validateBrowserRunRequest, shutdown),
    [browserOpenTool.name]: createEndpointHandler(socketPath, '/session/open', validateBrowserOpenRequest, shutdown),
    [browserActionTool.name]: createEndpointHandler(socketPath, '/session/action', validateBrowserActionRequest, shutdown),
    [browserCloseTool.name]: createEndpointHandler(socketPath, '/session/close', validateBrowserCloseRequest, shutdown),
  };
}

module.exports = {
  BROWSER_TOOL_NAMES,
  MAX_BROWSER_REQUEST_BYTES,
  MAX_BROWSER_RESPONSE_BYTES,
  browserActionTool,
  browserCloseTool,
  browserOpenTool,
  browserRunTool,
  browserTools,
  createBrowserHandlers,
  validateBrowserActionRequest,
  validateBrowserCloseRequest,
  validateBrowserOpenRequest,
  validateBrowserRunRequest,
  validateBrowserStep,
  validateOriginRelativePath,
};
