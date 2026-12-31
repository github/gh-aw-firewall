'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const { loadServerConfig } = require('./config');
const { dispatchJsonRpc, parseJsonRpcBody } = require('./mcp-protocol');
const { createStartupReporter, runStartupStage, startupDiagnostic } = require('./startup-diagnostics');
const { probeStartupEnvironment } = require('./environment-probes');
const { createStartupPlan } = require('./startup-plan');
const { initializeRunState, initializeExecutorState, initializeToolBudget } = require('./startup-state');
const { validateExecutorSelection, configureExecutors } = require('./startup-executors');
const { MAX_TRANSPORT_BYTES } = require('./server-http');

let startupReporter;

const MAX_HTTP_BODY_BYTES = MAX_TRANSPORT_BYTES;
const RESPONSE_HEADERS = {
  'content-type': 'application/json',
  'cache-control': 'no-store',
};

function jsonResponse(res, statusCode, value) {
  const body = JSON.stringify(value);
  res.writeHead(statusCode, { ...RESPONSE_HEADERS, 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function safeCapabilityEquals(header, capability) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const actual = Buffer.from(header.slice(7), 'utf8');
  const expected = Buffer.from(capability, 'utf8');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_HTTP_BODY_BYTES) {
        req.resume();
        finish(undefined);
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => finish(Buffer.concat(chunks)));
    req.on('error', () => finish(undefined));
  });
}

function createSingleToolAdmission() {
  let active = false;
  return () => {
    if (active) return undefined;
    active = true;
    return () => {
      active = false;
    };
  };
}

function createBoundedToolAdmissionAudit(diagnosticAudit, limit = 4096) {
  if (!diagnosticAudit) return undefined;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('Tool admission diagnostic limit must be a positive integer');
  }
  let records = 0;
  let limitMarkerWritten = false;
  const boundedEvents = new Set(['tool-admission', 'browser-result']);
  return {
    lifecycle(event, record) {
      if (!boundedEvents.has(event)) {
        diagnosticAudit.lifecycle(event, record);
        return;
      }
      if (records >= limit) {
        if (!limitMarkerWritten) {
          limitMarkerWritten = true;
          diagnosticAudit.lifecycle('tool-admission', { phase: 'diagnostics', status: 'limit-reached' });
        }
        return;
      }
      records += 1;
      diagnosticAudit.lifecycle(event, record);
    },
  };
}

function createMcpServer(deps) {
  const activeRequests = new Map();
  const dispatchDeps = {
    ...deps,
    diagnosticAudit: createBoundedToolAdmissionAudit(deps.diagnosticAudit),
    tryAcquireToolCall: createSingleToolAdmission(),
  };
  const server = http.createServer({ maxHeaderSize: 8 * 1024 }, async (req, res) => {
    const authorizationHeaders = req.rawHeaders.filter(
      (_value, index) => index % 2 === 0 && req.rawHeaders[index].toLowerCase() === 'authorization',
    );
    if (authorizationHeaders.length !== 1
        || !safeCapabilityEquals(req.headers.authorization, deps.capability)) {
      req.resume();
      jsonResponse(res, 401, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized' },
      });
      return;
    }
    if (req.method !== 'POST' || req.url !== '/mcp') {
      req.resume();
      jsonResponse(res, 404, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      });
      return;
    }

    const body = await readBody(req);
    const message = body && parseJsonRpcBody(body);
    if (!message) {
      jsonResponse(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    if (message.jsonrpc === '2.0' && message.method === 'notifications/cancelled'
        && !Object.prototype.hasOwnProperty.call(message, 'id')
        && Object.keys(message).every((key) => ['jsonrpc', 'method', 'params'].includes(key))
        && message.params && typeof message.params === 'object'
        && !Array.isArray(message.params)
        && Object.keys(message.params).every((key) => ['requestId', 'reason'].includes(key))
        && ['string', 'number'].includes(typeof message.params.requestId)
        && (message.params.reason === undefined || typeof message.params.reason === 'string')) {
      activeRequests.get(message.params.requestId)?.abort();
      res.writeHead(202, { 'cache-control': 'no-store', 'content-length': '0' });
      res.end();
      return;
    }

    let response;
    try {
      const cancellation = new AbortController();
      const disconnect = () => {
        if (!res.writableEnded) cancellation.abort();
      };
      res.once('close', disconnect);
      const track = message.method === 'tools/call' && !activeRequests.has(message.id);
      if (track) activeRequests.set(message.id, cancellation);
      try {
        response = await dispatchJsonRpc(message, { ...dispatchDeps, signal: cancellation.signal });
      } finally {
        res.removeListener('close', disconnect);
        if (track) activeRequests.delete(message.id);
      }
    } catch {
      jsonResponse(res, 200, {
        jsonrpc: '2.0',
        id: Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : null,
        error: { code: -32603, message: 'Internal error' },
      });
      return;
    }
    if (response === undefined) {
      res.writeHead(202, { 'cache-control': 'no-store', 'content-length': '0' });
      res.end();
      return;
    }
    jsonResponse(res, 200, response);
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 1_000;
  server.maxRequestsPerSocket = 1;
  return server;
}

function listenOnPrivateNetwork(server, config) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.listenPort, config.listenHost, resolve);
  });
}

async function main() {
  startupReporter = createStartupReporter();
  const plan = createStartupPlan();
  startupReporter.configure(plan.context);
  startupReporter.plan(plan.stages);

  startupReporter.start('environment-probes', 'environment-probe-failed');
  const probes = await probeStartupEnvironment();
  startupReporter.passed('environment-probes', probes);

  const serverConfig = await runStartupStage(
    startupReporter, 'server-config', 'server-config-invalid', () => loadServerConfig(),
  );
  startupReporter.configure({ primaryBackend: serverConfig.primaryBackend });
  const runState = await initializeRunState(startupReporter, serverConfig);
  await validateExecutorSelection(startupReporter, serverConfig, plan);
  const executorState = await initializeExecutorState(startupReporter, serverConfig, runState.seeds);
  const selected = await configureExecutors(startupReporter, serverConfig, plan, runState, executorState);
  const toolCallBudget = await initializeToolBudget(startupReporter, serverConfig, runState);

  const server = await runStartupStage(
    startupReporter, 'listener-binding', 'listener-binding-failed', async () => {
      const mcpServer = createMcpServer({
        handlers: selected.handlers,
        capability: serverConfig.capability,
        maxScriptBytes: selected.maxScriptBytes,
        maxPromptBytes: selected.maxPromptBytes,
        toolCallBudget,
        diagnosticAudit: executorState.hostExecutorAudit,
      });
      await listenOnPrivateNetwork(mcpServer, serverConfig);
      return mcpServer;
    },
  );
  await runStartupStage(startupReporter, 'ready-file', 'ready-file-publication-failed', () => {
    fs.mkdirSync(serverConfig.controlDir, { recursive: true, mode: 0o700 });
    runState.audit.lifecycle('listening', { executors: selected.executors });
    runState.telemetry.emit({
      primaryBackend: serverConfig.primaryBackend,
      executorBackend: selected.executorBackend,
      lifecycleClass: 'startup',
      capabilityState: 'supported',
      category: 'ready',
    });
    fs.writeFileSync(serverConfig.readyPath, '', { mode: 0o600 });
  });

  registerShutdown(server, serverConfig, runState, executorState.lane, selected);
}

function registerShutdown(server, serverConfig, { runId, audit, telemetry }, lane, { handlers, runners, executorBackend }) {
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    for (const handler of Object.values(handlers)) handler.close();
    server.close();
    try {
      await lane.tail;
      for (const { runner } of runners) await runner.reconcileRun(runId);
      telemetry.emit({
        primaryBackend: serverConfig.primaryBackend,
        executorBackend,
        lifecycleClass: 'cleanup',
        capabilityState: 'supported',
        category: 'success',
      });
      fs.rmSync(serverConfig.readyPath, { force: true });
      process.exit(0);
    } catch (error) {
      audit.lifecycle('shutdown-cleanup-failed', error.message);
      telemetry.emit({
        primaryBackend: serverConfig.primaryBackend,
        executorBackend,
        lifecycleClass: 'cleanup',
        capabilityState: 'supported',
        category: 'cleanup-failed',
      });
      process.exit(1);
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((error) => {
    const context = startupReporter?.failureContext() || {};
    process.stderr.write(`${JSON.stringify(startupDiagnostic(error, startupReporter?.currentStage, context))}\n`);
    process.exit(1);
  });
}

module.exports = {
  MAX_HTTP_BODY_BYTES,
  createMcpServer,
  createBoundedToolAdmissionAudit,
  createSingleToolAdmission,
  listenOnPrivateNetwork,
  main,
  safeCapabilityEquals,
};
