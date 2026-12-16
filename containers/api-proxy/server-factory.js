'use strict';

const http = require('http');
const { pinRequestEligibility } = require('./model-eligibility');
const { composeBodyTransforms } = require('./proxy-utils');
const { logRequest } = require('./logging');
const { CALLER_HEADER, callerHeaderRejection, parseCallerHeader } = require('./caller-header');
const { auditEnclaveResponse } = require('./token-persistence');

/**
 * Parse the optional x-awf-caller header once at ingress and attach it as
 * req.awfCaller. The caller is untrusted attribution metadata and is kept
 * separate from the trusted req.awfRequestContext. An invalid value is
 * ignored as if absent and never logged; only the rejection reason is.
 */
function attachCaller(req, adapter) {
  const value = req.headers?.[CALLER_HEADER];
  const reason = callerHeaderRejection(value);
  if (reason) {
    logRequest('warn', 'caller_header_rejected', { provider: adapter.name, reason });
  }
  req.awfCaller = parseCallerHeader(value);
}

function createHealthCheckHandler(adapter, modelBudgetEnabled = false) {
  return (_req, res) => {
    if (adapter.renewableAuth && !adapter.isReady?.()) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'unavailable', service: `awf-api-proxy-${adapter.name}`,
        message: 'Copilot token broker authentication unavailable',
      }));
    } else if (adapter.isEnabled()) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'healthy',
        service: `awf-api-proxy-${adapter.name}`,
        ...(modelBudgetEnabled ? { model_budget_enforcement: true } : {}),
      }));
    } else if (adapter.getUnconfiguredHealthResponse) {
      const { statusCode, body } = adapter.getUnconfiguredHealthResponse();
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    } else {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'not_configured', service: `awf-api-proxy-${adapter.name}` }));
    }
  };
}

function createProxyHandler(adapter, checkRateLimit, proxyRequest) {
  return (req, res) => {
    const contentLength = parseInt(req.headers['content-length'] || '0', 10);
    if (checkRateLimit(req, res, adapter.name, contentLength)) return;

    if (adapter._hostedWebPolicy && req.headers['content-encoding'] &&
        req.headers['content-encoding'].toLowerCase() !== 'identity') {
      const code = 'hosted_web_transport_unsupported';
      const type = 'invalid_request_error';
      if (req.awfRouting) req.awfRouting.localError = { code, type };
      logRequest('warn', 'request_validation_failed', {
        request_id: req.awfRouting?.requestId,
        provider: adapter.name,
        method: req.method,
        status: 403,
        error_code: code,
      });
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: {
        code,
        type,
        message: 'Hosted-web policy requires an uncompressed request body.',
      } }));
      return;
    }

    if (adapter.transformRequestUrl) {
      req.url = adapter.transformRequestUrl(req.url);
    }

    if (adapter.isRequestAllowed && !adapter.isRequestAllowed(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'request_not_allowed', message: 'Provider inference route required' } }));
      return;
    }

    // A routed request carries an observe-only transform that records deviation
    // telemetry and returns null, so the adapter's own transform still applies.
    const bodyTransform = req.awfRouting
      ? composeBodyTransforms(req.awfRouting.bodyTransform, adapter.getBodyTransform())
      : adapter.getBodyTransform();

    const dispatch = (headers) => proxyRequest(
      req, res,
      adapter.getTargetHost(req),
      headers,
      adapter.name,
      adapter.getBasePath(req),
      bodyTransform,
      adapter.getRequestSigner ? adapter.getRequestSigner() : null,
      adapter.getTargetScheme ? adapter.getTargetScheme(req) : 'https'
    );
    if (adapter.renewableAuth) {
      adapter.getAuthHeaders(req).then(headers => {
        if (!req.destroyed && !res.destroyed) dispatch(headers);
      }, () => {
        if (res.destroyed || res.headersSent) return;
        if (req.awfRouting) req.awfRouting.localError = { code: 'token_broker_unavailable', type: 'authentication_error' };
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'token_broker_unavailable', type: 'authentication_error',
          message: 'Copilot token broker authentication unavailable' } }));
      });
    } else {
      dispatch(adapter.getAuthHeaders(req));
    }
  };
}

function createWebSocketUpgradeHandler(adapter, proxyWebSocket, { modelBudgetEnabled = false } = {}) {
  const activeUpgradeSockets = new Set();

  function trackUpgradeSocket(socket) {
    if (!socket || typeof socket.destroy !== 'function') return;
    activeUpgradeSockets.add(socket);
    const cleanup = () => activeUpgradeSockets.delete(socket);
    if (typeof socket.once === 'function') {
      socket.once('close', cleanup);
      socket.once('end', cleanup);
    }
  }

  async function shutdownConnections() {
    const sockets = Array.from(activeUpgradeSockets);
    await Promise.all(sockets.map((socket) => new Promise((resolve) => {
      if (!activeUpgradeSockets.has(socket)) {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        activeUpgradeSockets.delete(socket);
        resolve();
      };
      if (typeof socket.once === 'function') {
        socket.once('close', finish);
      }
      try {
        if (socket.destroyed) {
          finish();
          return;
        }
        socket.destroy();
      } catch {
        finish();
      }
    })));
  }

  const handler = (req, socket, head) => {
    if (modelBudgetEnabled) {
      auditEnclaveResponse(403, 'local');
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!adapter.isEnabled()) {
      auditEnclaveResponse(503, 'local');
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    // Trusted services support HTTP/SSE only; upgrades require a separate contract.
    // Buffered SigV4 and renewable broker auth do not support WebSockets.
    // Never forward an upgrade without a supported authentication path.
    if (adapter.getRequestSigner?.() || adapter.renewableAuth || adapter.trustedService) {
      auditEnclaveResponse(503, 'local');
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    // Opaque frames bypass HTTP body transforms and their hosted-tool policy.
    if (adapter._hostedWebPolicy) {
      auditEnclaveResponse(403, 'local');
      const body = JSON.stringify({ error: {
        code: 'hosted_web_transport_unsupported',
        message: 'Hosted-web policy requires inspectable HTTP requests; WebSocket upgrades are not supported.',
      } });
      socket.write(`HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      socket.destroy();
      return;
    }

    if (adapter.transformRequestUrl) {
      req.url = adapter.transformRequestUrl(req.url);
    }

    if (adapter.isRequestAllowed && !adapter.isRequestAllowed(req)) {
      auditEnclaveResponse(403, 'local');
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    proxyWebSocket(
      req, socket, head,
      adapter.getTargetHost(req),
      adapter.getAuthHeaders(req),
      adapter.name,
      adapter.getBasePath(req),
      {
        onSocketsReady: (clientSocket, upstreamSocket) => {
          trackUpgradeSocket(clientSocket);
          trackUpgradeSocket(upstreamSocket);
        },
        targetScheme: adapter.getTargetScheme ? adapter.getTargetScheme(req) : 'https',
      }
    );
  };
  handler.shutdownConnections = shutdownConnections;
  return handler;
}

function createProviderServer(adapter, deps) {
  const {
    handleManagementEndpoint,
    reflectEndpoints,
    checkRateLimit,
    proxyRequest,
    proxyWebSocket,
    routing,
    modelBudgetEnabled = false,
    catalogueReady,
  } = deps;

  const handleHealthCheck = createHealthCheckHandler(adapter, modelBudgetEnabled);
  const handleProxy = createProxyHandler(adapter, checkRateLimit, proxyRequest);
  const handleUpgrade = createWebSocketUpgradeHandler(adapter, proxyWebSocket, { modelBudgetEnabled });

  const server = http.createServer(async (req, res) => {
    pinRequestEligibility(req);
    if (adapter.isManagementPort && handleManagementEndpoint(req, res)) return;

    if (req.url === '/health' && req.method === 'GET') {
      handleHealthCheck(req, res);
      return;
    }

    if (req.url === '/reflect' && req.method === 'GET') {
      let reflection;
      try {
        reflection = reflectEndpoints();
      } catch (error) {
        if (error.code !== 'pricing_resolution_error') throw error;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: {
          type: 'pricing_resolution_error',
          message: 'AI-credit pricing resolution failed; accounting could not be completed.',
        } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reflection));
      return;
    }

    deps.captureBaseline?.(req);
    if (catalogueReady) await catalogueReady;
    if (req.destroyed) return;
    attachCaller(req, adapter);
    if (process.env.AWF_ENCLAVE_PROXY_DIAGNOSTICS === '1') {
      res.once('finish', () => auditEnclaveResponse(res.statusCode,
        res.awfUpstreamResponse ? 'upstream' : 'local'));
    }

    // The routing selection is advisory: this never rejects. It may attach
    // req.awfRouting, which records deviation telemetry and observes upstream failures.
    routing?.observeRequest(req, res, adapter);

    if (!adapter.isEnabled()) {
      const response = adapter.getUnconfiguredResponse
        ? adapter.getUnconfiguredResponse()
        : { statusCode: 503, body: { error: `${adapter.name} proxy not configured` } };
      const localError = response.body?.error;
      if (req.awfRouting && localError && typeof localError === 'object') {
        req.awfRouting.localError = { code: localError.code, type: localError.type };
      }
      res.writeHead(response.statusCode, {
        'Content-Type': 'application/json',
        ...(req.awfRouting?.requestId ? { 'X-Request-ID': req.awfRouting.requestId } : {}),
      });
      res.end(JSON.stringify(response.body));
      return;
    }

    handleProxy(req, res);
  });

  server.on('upgrade', async (req, socket, head) => {
    pinRequestEligibility(req);
    deps.captureBaseline?.(req, true);
    if (catalogueReady) await catalogueReady;
    if (socket.destroyed) return;
    attachCaller(req, adapter);
    handleUpgrade(req, socket, head);
  });
  server.shutdownConnections = () => handleUpgrade.shutdownConnections();

  return server;
}

module.exports = {
  createHealthCheckHandler,
  createProxyHandler,
  createWebSocketUpgradeHandler,
  createProviderServer,
};
