'use strict';

const shared = require('../../bounded-execution/browser-validation');
const {
  MAX_BROWSER_STEPS, MAX_TOTAL_RUN_TIMEOUT_MS, DEFAULT_TOTAL_RUN_TIMEOUT_MS, MAX_STEP_WAIT_TIMEOUT_MS,
  MAX_DOM_SNAPSHOT_BYTES, MIN_DOM_SNAPSHOT_BYTES, MAX_DOM_SNAPSHOT_DEPTH, MAX_DIALOGS,
  MAX_BROWSER_REQUEST_BYTES, MAX_BROWSER_RESPONSE_BYTES,
  BrowserValidationError, isPlainObject, validateOriginRelativePath,
} = shared;

const ERROR_REASONS = new Set([
  'invalid_request',
  'rate_limited',
  'quota_exhausted',
  'timeout',
  'cancelled',
  'response_too_large',
  'request_failed',
]);
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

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

function toolError(reason, message, details) {
  const result = message ? { status: 'error', reason, message } : { status: 'error', reason };
  if (details) Object.assign(result, details);
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: result,
    isError: true,
  };
}

function mcpValidator(validate) {
  return (raw) => {
    try {
      return { value: validate(raw) };
    } catch (error) {
      if (!(error instanceof BrowserValidationError)) throw error;
      return { error: error.mcpMessage };
    }
  };
}

const validateBrowserStep = mcpValidator(shared.validateBrowserStep);
const validateBrowserRunRequest = mcpValidator(shared.validateBrowserRunRequest);
const validateBrowserOpenRequest = mcpValidator((raw) => shared.validateBrowserOpenRequest(raw ?? {}));
const validateBrowserActionRequest = mcpValidator(shared.validateBrowserSessionActionRequest);
const validateBrowserCloseRequest = mcpValidator(shared.validateBrowserCloseRequest);

async function forwardBrowserBroker(socketPath, routePath, payload, signal, admissionId) {
  const http = require('node:http');
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (body.length > MAX_BROWSER_REQUEST_BYTES) {
    return toolError('invalid_request', 'Browser request exceeds maximum size');
  }
  const headers = {
    'content-type': 'application/json',
    'content-length': body.length,
  };
  if (typeof admissionId === 'string' && UUID_PATTERN.test(admissionId)) {
    headers['x-awf-admission-id'] = admissionId;
  }
  const response = await new Promise((resolve, reject) => {
    const request = http.request({
      socketPath,
      method: 'POST',
      path: routePath,
      signal,
      agent: false,
      headers,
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
    const details = result.status === 'error' && typeof result.action_id === 'string'
      && /^[a-f0-9-]{36}$/.test(result.action_id) && isPlainObject(result.diagnostics)
      && JSON.stringify(result.diagnostics).length <= 1024
      ? { action_id: result.action_id, diagnostics: result.diagnostics } : undefined;
    return toolError(reason, typeof result.message === 'string' ? result.message.slice(0, 256) : undefined, details);
  }
  return {
    content: [{ type: 'text', text }],
    structuredContent: result,
    ...(result.status === 'error' ? { isError: true } : {}),
  };
}

function createEndpointHandler(socketPath, routePath, validator, shutdown) {
  return {
    async handle(args, signal, context) {
      const validated = validator(args);
      if (validated.error) {
        return toolError('invalid_request', validated.error);
      }
      const timeoutMs = (validated.value.timeout_ms ?? DEFAULT_TOTAL_RUN_TIMEOUT_MS) + 15_000;
      const deadline = AbortSignal.timeout(Math.min(timeoutMs, MAX_TOTAL_RUN_TIMEOUT_MS + 15_000));
      try {
        const signals = [shutdown.signal, deadline];
        if (signal) signals.push(signal);
        return await forwardBrowserBroker(
          socketPath, routePath, validated.value, AbortSignal.any(signals), context?.admissionId,
        );
      } catch {
        if (signal?.aborted || shutdown.signal.aborted) return toolError('cancelled');
        if (deadline.aborted) return toolError('timeout', undefined, { diagnostics: { stage: 'mcp_deadline', timeoutMs } });
        return toolError('request_failed');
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
