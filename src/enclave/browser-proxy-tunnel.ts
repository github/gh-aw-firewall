import type * as http from 'http';
import type { Duplex } from 'stream';
import { normalizeHeaderEntries, redactHeaders } from './browser-proxy-audit';
import { createExchangeMeter } from './browser-proxy-exchange-meter';
import type { BrowserProxyContext, BrowserProxyDenyReason } from './browser-proxy-policy';
import { createUpgradeParser, prepareUpgradeRequest } from './browser-proxy-upgrade-handshake';
import type { ServerHttpConnectResult } from './server-http';

export function attachTunnelHandlers(server: http.Server, ctx: BrowserProxyContext): void {
  server.on('connect', handleConnect);
  server.on('upgrade', handleUpgrade);

  function handleConnect(req: http.IncomingMessage, clientSocket: Duplex): void {
    const started = performance.now();
    ctx.trackSocket(clientSocket);
    const reqHeaders = redactHeaders(normalizeHeaderEntries(req.headers), ctx.redactSet);
    const actionId = ctx.getActionId();
    ctx.recordAudit({
      timestamp: new Date().toISOString(),
      runId: ctx.options.runId,
      ...(actionId !== undefined ? { actionId } : {}),
      method: 'CONNECT',
      target: req.url ?? '',
      decision: 'denied',
      denyReason: 'connect_forbidden',
      status: 403,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: Math.round(performance.now() - started),
      requestHeaders: reqHeaders,
    });
    clientSocket.end('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nCONNECT tunneling is forbidden by browser enclave policy\n');
    clientSocket.destroy();
  }

  function handleUpgrade(req: http.IncomingMessage, clientSocket: Duplex, head: Buffer): void {
    const started = performance.now();
    const actionId = ctx.getActionId();
    ctx.trackSocket(clientSocket);
    const rawTarget = req.url ?? '';
    const rawReqHeaders = normalizeHeaderEntries(req.headers);
    const redactedReqHeaders = redactHeaders(rawReqHeaders, ctx.redactSet);

    const denyUpgrade = (status: number, reason: BrowserProxyDenyReason, message: string): void => {
      ctx.recordAudit({
        timestamp: new Date().toISOString(),
        runId: ctx.options.runId,
        ...(actionId !== undefined ? { actionId } : {}),
        method: req.method ?? 'GET',
        target: rawTarget,
        decision: 'denied',
        denyReason: reason,
        status,
        requestBytes: head.length,
        responseBytes: 0,
        durationMs: Math.round(performance.now() - started),
        requestHeaders: redactedReqHeaders,
      });
      clientSocket.end(`HTTP/1.1 ${status} ${status === 429 ? 'Too Many Requests' : 'Forbidden'}\r\nConnection: close\r\n\r\n${message}\n`);
      clientSocket.destroy();
    };

    const request = prepareUpgradeRequest(req, ctx);
    if ('reason' in request) {
      denyUpgrade(request.status, request.reason, request.message);
      return;
    }
    const { path, bytes: handshakeBytes } = request;

    let cancelled = false;
    let connection: ServerHttpConnectResult | undefined;
    const done = ctx.beginExchange(actionId, () => {
      cancelled = true;
      connection?.stream.destroy();
      clientSocket.destroy();
    });
    try {
      connection = ctx.options.connect(ctx.options.browser.requestTimeoutMs);
    } catch {
      done();
      denyUpgrade(502, 'upstream_failed', 'Target server request failed');
      return;
    }
    const upstream = connection.stream;
    ctx.trackSocket(upstream);

    const exchange = createExchangeMeter(ctx.options.browser);
    exchange.recordHeaders('request', handshakeBytes);
    const parse = createUpgradeParser(path, ctx.options.server.port);
    let status = 0;
    let finalized = false;
    const finalize = (finalReason?: BrowserProxyDenyReason, teardown?: () => void): void => {
      if (finalized) return;
      finalized = true;
      // Claim the decision before teardown can synchronously trigger a close handler.
      teardown?.();
      clearTimeout(timer);
      const receipt = status && !cancelled ? ctx.signer?.sign({
        image: ctx.options.server.image, method: 'GET', path, status, ...exchange.digests(),
        runId: ctx.options.runId, ...(actionId !== undefined ? { actionId } : {}),
      }) : undefined;
      ctx.recordAudit({
        timestamp: new Date().toISOString(), runId: ctx.options.runId,
        ...(actionId !== undefined ? { actionId } : {}),
        method: 'GET', target: rawTarget, path,
        decision: finalReason ? (finalReason === 'off_origin_redirect' ? 'denied' : 'error') : 'allowed',
        ...(finalReason ? { denyReason: finalReason } : {}),
        status: finalReason === 'off_origin_redirect' ? 403 : (status || 502),
        ...(status && finalReason === 'off_origin_redirect' ? { upstreamStatus: status } : {}),
        requestBytes: exchange.requestBytes, responseBytes: exchange.responseBytes,
        durationMs: Math.round(performance.now() - started),
        requestHeaders: redactedReqHeaders, ...(receipt ? { receipt } : {}),
      });
      done();
    };
    const abort = (reason: BrowserProxyDenyReason): void => {
      finalize(reason, () => {
        upstream.destroy();
        clientSocket.destroy();
      });
    };
    void connection.settled.catch(() => {
      if (!finalized) abort('upstream_failed');
    });

    const meter = (chunk: Buffer, direction: 'request' | 'response'): boolean => {
      if (finalized) {
        upstream.destroy();
        clientSocket.destroy();
        return false;
      }
      const reason = exchange.measure(chunk, direction);
      if (!reason) return true;
      abort(reason);
      return false;
    };

    let handshakeDone = false;
    const timer = setTimeout(() => {
      if (handshakeDone) return;
      handshakeDone = true;
      abort('timeout');
    }, ctx.options.browser.requestTimeoutMs);

    upstream.on('error', () => {
      clearTimeout(timer);
      if (!handshakeDone) {
        handshakeDone = true;
        finalize('upstream_failed');
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      }
      clientSocket.destroy();
    });
    upstream.once('close', () => { clientSocket.end(); finalize(); });
    clientSocket.once('close', () => { upstream.destroy(); finalize(); });

    const onHandshakeData = (chunk: Buffer): void => {
      if (finalized) {
        upstream.destroy();
        clientSocket.destroy();
        return;
      }
      const result = parse(chunk);
      if (result.kind === 'incomplete') return;
      if (result.kind === 'oversized' && result.terminated) {
        abort('upstream_failed');
        return;
      }
      clearTimeout(timer);
      handshakeDone = true;
      upstream.off('data', onHandshakeData);

      if (result.kind === 'oversized') {
        finalize('upstream_failed', () => {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          upstream.destroy();
          clientSocket.destroy();
        });
        return;
      }
      status = result.status;
      exchange.recordHeaders('response', result.headers);
      if (result.offOrigin) {
        exchange.recordDeniedRedirect(result.payload);
        finalize('off_origin_redirect', () => {
          clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          upstream.destroy();
        });
        return;
      }
      clientSocket.write(result.headers);
      const initialResponse = result.payload;
      if (!meter(initialResponse, 'response')) return;
      if (initialResponse.length) clientSocket.write(initialResponse);
      if (status === 101) {
        upstream.on('data', chunk => { if (meter(chunk, 'response') && !clientSocket.write(chunk)) upstream.pause(); });
        clientSocket.on('drain', () => upstream.resume());
        clientSocket.on('data', chunk => { if (meter(chunk, 'request') && !upstream.write(chunk)) clientSocket.pause(); });
        upstream.on('drain', () => clientSocket.resume());
      } else {
        upstream.destroy();
        clientSocket.end();
        finalize();
      }
    };

    upstream.on('data', onHandshakeData);
    upstream.write(handshakeBytes);
    if (meter(head, 'request') && head.length) upstream.write(head);
  }
}
