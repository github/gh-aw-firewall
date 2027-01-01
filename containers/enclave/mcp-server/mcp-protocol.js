'use strict';

const { randomUUID } = require('node:crypto');
const {
  MAX_SCRIPT_BYTES,
  MAX_SCHEMA_BYTES,
  strictParseJson,
} = require('../../bounded-execution/finite-disclosure');
const { TOOL_CALL_CAP_MESSAGE } = require('./tool-call-budget');
const { serverTool, MAX_TRANSPORT_BYTES } = require('./server-http');
const { BROWSER_TOOL_NAMES, browserTools } = require('./server-browser');

const BROWSER_TOOL_NAME_SET = new Set(BROWSER_TOOL_NAMES);

const MCP_PROTOCOL_VERSION = '2025-11-25';

/**
 * Protocol revisions this server can speak, newest first.  The server speaks a
 * fixed, tiny subset of MCP (initialize, tools/list, tools/call).  These
 * revisions do not require batch handling, so a client that negotiates either of
 * them is answered with its own requested revision.  A client that requests an
 * unknown revision is answered with the newest supported one and decides for
 * itself whether to continue.
 */
const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
]);

/**
 * Resolve the protocol version echoed back in the initialize result.
 *
 * @param {unknown} params initialize params as received from the client
 * @returns {string}
 */
function negotiateProtocolVersion(params) {
  const requested = params && typeof params === 'object' && !Array.isArray(params)
    ? params.protocolVersion
    : undefined;
  if (typeof requested === 'string' && SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return MCP_PROTOCOL_VERSION;
}
const TOOL_NAME = 'enclave_run_script';
const AGENT_TOOL_NAME = 'enclave_run_agent';
const JSONRPC_ERROR = Object.freeze({ status: 'error' });

function canonicalToolError() {
  return {
    content: [{ type: 'text', text: '{"status":"error"}' }],
    structuredContent: JSONRPC_ERROR,
  };
}

/**
 * In-band, model-facing denial for an exhausted run-wide tool-call cap. The
 * decision depends only on the caller's own call count and trusted
 * configuration, so it may be distinguished from the canonical error.
 */
function toolCallCapExhaustedResult() {
  return {
    content: [{ type: 'text', text: TOOL_CALL_CAP_MESSAGE }],
    structuredContent: JSONRPC_ERROR,
    isError: true,
  };
}

const FINITE_SCHEMA_INPUT = Object.freeze({
  type: 'object',
  description:
    'An AWF structured response schema (const, boolean, string for trusted repositories, enum, integer, object, tuple, array, or union).',
});

const TOOL = Object.freeze({
  name: TOOL_NAME,
  description: 'Run a bounded script against one configured repository and return one structured value.',
  inputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      privateRepo: Object.freeze({ type: 'string', description: 'Bare configured owner/repository selector.' }),
      schema: FINITE_SCHEMA_INPUT,
      script: Object.freeze({ type: 'string', description: 'Bounded UTF-8 Python source.' }),
    }),
    required: Object.freeze(['privateRepo', 'schema', 'script']),
    additionalProperties: false,
  }),
  outputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      status: Object.freeze({ enum: Object.freeze(['ok', 'error']) }),
      result: Object.freeze({}),
    }),
    required: Object.freeze(['status']),
    additionalProperties: false,
  }),
});

/**
 * Static prompt-driven agent tool.
 *
 * The caller supplies exactly a configured repository selector, a finite
 * response schema, and the prompt text. Everything else about the enclave —
 * runtime, engine, model, provider, profile, endpoints, mounts, network,
 * tools, credentials, resource bounds, system prompt, and message construction
 * — is trusted AWF configuration and an AWF-authored fixed model loop. The
 * schema deliberately forbids additional properties so an unknown control is
 * rejected rather than ignored.
 */
const AGENT_TOOL = Object.freeze({
  name: AGENT_TOOL_NAME,
  description:
    'Run a bounded, single-use agent enclave against one configured repository and return '
    + 'one structured value.',
  inputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      privateRepo: Object.freeze({ type: 'string', description: 'Bare configured owner/repository selector.' }),
      schema: FINITE_SCHEMA_INPUT,
      prompt: Object.freeze({ type: 'string', description: 'Bounded UTF-8 task prompt.' }),
    }),
    required: Object.freeze(['privateRepo', 'schema', 'prompt']),
    additionalProperties: false,
  }),
  outputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      status: Object.freeze({ enum: Object.freeze(['ok', 'error']) }),
      result: Object.freeze({}),
    }),
    required: Object.freeze(['status']),
    additionalProperties: false,
  }),
});

/** Every tool the server can publish, keyed by its wire name. */
const TOOLS_BY_NAME = Object.freeze({
  [TOOL_NAME]: TOOL,
  [AGENT_TOOL_NAME]: AGENT_TOOL,
  [serverTool.name]: serverTool,
  ...Object.fromEntries(browserTools.map((tool) => [tool.name, tool])),
});

/** Byte bound applied to a tool's single free-form payload argument. */
const TOOL_PAYLOAD_KEYS = Object.freeze({
  [TOOL_NAME]: 'script',
  [AGENT_TOOL_NAME]: 'prompt',
});

/** Executor kind behind each tool, used as the agent identity in cap warnings. */
const TOOL_EXECUTOR_KINDS = Object.freeze({
  [TOOL_NAME]: 'script',
  [AGENT_TOOL_NAME]: 'agent',
  [serverTool.name]: 'server',
  ...Object.fromEntries(BROWSER_TOOL_NAMES.map((name) => [name, 'browser'])),
});

const TOOLS_LIST_RESULT = Object.freeze({ tools: Object.freeze([TOOL]) });

/**
 * Resolves the executor handlers this server exposes.
 */
function resolveHandlers(deps) {
  return deps.handlers || {};
}

/**
 * Publishes exactly the tools whose executor is enabled for this run.
 *
 * The listing carries no repository, budget, sensitivity, model, engine,
 * profile, endpoint, or runtime information: it is a fixed, static document
 * per tool.
 */
function toolsListResult(deps) {
  const handlers = resolveHandlers(deps);
  const advisory = deps.toolCallBudget && deps.toolCallBudget.advisory;
  const tools = Object.keys(TOOLS_BY_NAME)
    .filter((name) => handlers[name] !== undefined)
    .map((name) => TOOLS_BY_NAME[name])
    // A configured run-wide tool-call cap is the only trusted value ever
    // surfaced in the listing, as an advisory for the calling model.
    .map((tool) => (advisory ? { ...tool, description: `${tool.description} ${advisory}` } : tool));
  return { tools };
}

/** Per-tool byte bound for the single free-form payload argument. */
function payloadLimitFor(name, deps) {
  return name === AGENT_TOOL_NAME ? deps.maxPromptBytes : deps.maxScriptBytes;
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function hasOnlyKeys(value, allowed) {
  return (
    typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && Object.keys(value).every((key) => allowed.has(key))
  );
}

function handlerCall(handler, request, signal) {
  return new Promise((resolve) => {
    handler.handle(request, (canonicalJson) => {
      const parsed = strictParseJson(canonicalJson);
      if (!parsed || !parsed.value || parsed.value.status !== 'ok') {
        resolve(canonicalToolError());
        return;
      }
      resolve({
        content: [{ type: 'text', text: canonicalJson }],
        structuredContent: {
          status: 'ok',
          result: parsed.value.result,
        },
      });
    }, { signal });
  });
}

async function dispatchJsonRpc(message, deps) {
  if (!hasOnlyKeys(message, new Set(['jsonrpc', 'id', 'method', 'params']))
      || message.jsonrpc !== '2.0'
      || typeof message.method !== 'string'
      || (!Object.prototype.hasOwnProperty.call(message, 'id') && message.method !== 'notifications/initialized')) {
    return rpcError(message && message.id, -32600, 'Invalid Request');
  }

  if (message.method === 'notifications/initialized') {
    if (Object.prototype.hasOwnProperty.call(message, 'id')) {
      return rpcError(message.id, -32600, 'Invalid Request');
    }
    return undefined;
  }

  if (message.method === 'initialize') {
    return rpcResult(message.id, {
      protocolVersion: negotiateProtocolVersion(message.params),
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'awf-enclave', version: '1.0.0' },
      ...(deps.toolCallBudget && { instructions: deps.toolCallBudget.advisory }),
    });
  }

  if (message.method === 'tools/list') {
    if (
      message.params !== undefined
      && message.params !== null
      && !hasOnlyKeys(message.params, new Set())
    ) {
      return rpcError(message.id, -32602, 'Invalid params');
    }
    return rpcResult(message.id, toolsListResult(deps));
  }

  if (message.method === 'tools/call') {
    const handlers = resolveHandlers(deps);
    if (!hasOnlyKeys(message.params, new Set(['name', 'arguments']))
        || typeof message.params.name !== 'string'
        || !Object.prototype.hasOwnProperty.call(handlers, message.params.name)
        || !Object.prototype.hasOwnProperty.call(message.params, 'arguments')) {
      return rpcError(message.id, -32602, 'Invalid params');
    }
    const name = message.params.name;
    const args = message.params.arguments;
    if (!Object.prototype.hasOwnProperty.call(TOOLS_BY_NAME, name)) {
      return rpcError(message.id, -32602, 'Invalid params');
    }
    // Every attempted enclave tool call counts against the optional run-wide
    // cap before any other admission decision, so busy, oversized, invalid,
    // and failed calls all consume budget.
    if (deps.toolCallBudget
        && !deps.toolCallBudget.tryConsume(name, TOOL_EXECUTOR_KINDS[name])) {
      deps.diagnosticAudit?.lifecycle('tool-admission', {
        status: 'rejected', reason: 'tool-call-cap', executorKind: TOOL_EXECUTOR_KINDS[name],
      });
      return rpcResult(message.id, toolCallCapExhaustedResult());
    }
    const payloadKey = TOOL_PAYLOAD_KEYS[name];
    const limit = payloadLimitFor(name, deps);
    // An oversized payload is dropped before the handler buffers it; the
    // caller still observes only its canonical error.
    const tooLarge = (
      payloadKey && args
      && typeof args[payloadKey] === 'string'
      && typeof limit === 'number'
      && Buffer.byteLength(args[payloadKey], 'utf8') > limit
    );
    const request = tooLarge ? undefined : args;
    let release;
    if (typeof deps.tryAcquireToolCall === 'function') {
      release = deps.tryAcquireToolCall();
      if (typeof release !== 'function') {
        deps.diagnosticAudit?.lifecycle('tool-admission', {
          status: 'rejected', reason: 'busy', executorKind: TOOL_EXECUTOR_KINDS[name],
        });
        return rpcResult(message.id, canonicalToolError());
      }
    }
    try {
      const admissionId = BROWSER_TOOL_NAME_SET.has(name) ? randomUUID() : undefined;
      deps.diagnosticAudit?.lifecycle('tool-admission', {
        status: 'admitted', executorKind: TOOL_EXECUTOR_KINDS[name], oversized: tooLarge === true,
        ...(admissionId && { admissionId }),
      });
      if (name === serverTool.name) {
        const result = await handlers[name].handle(request, deps.signal);
        const receipt = result.structuredContent?.receipt;
        if (!result.isError && receipt) {
          deps.diagnosticAudit?.lifecycle('server-http-receipt', receipt);
        }
        return rpcResult(message.id, result);
      }
      if (BROWSER_TOOL_NAME_SET.has(name)) {
        const result = await handlers[name].handle(request, deps.signal, { admissionId });
        const actionId = result.structuredContent?.action_id;
        deps.diagnosticAudit?.lifecycle('browser-result', {
          admissionId, status: result.isError ? 'error' : 'ok',
          ...(typeof actionId === 'string' && /^[a-f0-9-]{36}$/.test(actionId) && { actionId }),
          ...(result.structuredContent?.diagnostics?.stage === 'mcp_deadline' && { reason: 'mcp_deadline' }),
        });
        const browserReceipt = result.structuredContent?.browser_receipt;
        if (!result.isError && browserReceipt) {
          deps.diagnosticAudit?.lifecycle('browser-receipt', browserReceipt);
        }
        return rpcResult(message.id, result);
      }
      return rpcResult(message.id, await handlerCall(handlers[name], request, deps.signal));
    } finally {
      if (release) release();
    }
  }

  return rpcError(message.id, -32601, 'Method not found');
}

function parseJsonRpcBody(buffer) {
  const text = buffer.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(buffer)) return undefined;
  if (buffer.length > MAX_TRANSPORT_BYTES) return undefined;
  const parsed = strictParseJson(text);
  return parsed && parsed.value;
}

module.exports = {
  AGENT_TOOL,
  AGENT_TOOL_NAME,
  MCP_PROTOCOL_VERSION,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  negotiateProtocolVersion,
  TOOL,
  TOOLS_BY_NAME,
  TOOL_NAME,
  TOOL_PAYLOAD_KEYS,
  TOOLS_LIST_RESULT,
  dispatchJsonRpc,
  parseJsonRpcBody,
  toolsListResult,
};
