import { createHash } from 'crypto';
import type * as http from 'http';
import type { Duplex } from 'stream';
import { normalizeHeaderEntries, redactHeaders } from './browser-proxy-audit';
import {
  type BrowserForwardProxyOptions, type BrowserHttpAuditRecord, type BrowserProxyDenyReason,
  filterUpstreamRequestHeaders, isPinnedLocation, MAX_HEADER_BYTES, REDIRECT_STATUSES, validatePinnedProxyTarget,
} from './browser-proxy-policy';
import type { HttpReceiptSigner } from './http-receipt';
import type { ServerHttpConnectResult } from './server-http';

interface TunnelContext {
  options: Pick<BrowserForwardProxyOptions, 'runId' | 'server' | 'browser' | 'connect'>;
  expectedHost: string;
  redactSet: ReadonlySet<string>;
  signer?: Pick<HttpReceiptSigner, 'sign'>;
  getActionId(): string | undefined;
  trackSocket(socket: Duplex): void;
  recordAudit(entry: BrowserHttpAuditRecord): void;
  checkQuotaAndRate(method: string, pathname: string): BrowserProxyDenyReason | undefined;
  beginExchange(actionId: string | undefined, cancel: () => void): () => void;
}

export function attachTunnelHandlers(server: http.Server, ctx: TunnelContext): void {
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

    if (req.method !== 'GET' || (req.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
      denyUpgrade(403, 'origin_denied', 'Only WebSocket upgrades are permitted');
      return;
    }
    const pinned = validatePinnedProxyTarget(rawTarget, req.headers.host, ctx.options.server.port, true);
    if (!pinned) {
      denyUpgrade(403, 'origin_denied', 'Target origin denied by browser enclave policy');
      return;
    }
    const limitErr = ctx.checkQuotaAndRate('GET', pinned.pathname);
    if (limitErr) {
      denyUpgrade(429, limitErr, 'Browser enclave request limit exceeded');
      return;
    }

    let upstreamHeaders: Record<string, string>;
    try {
      upstreamHeaders = filterUpstreamRequestHeaders(
        req.headers,
        ctx.expectedHost,
        new Set(['upgrade', 'connection']),
      );
      upstreamHeaders.connection = 'Upgrade';
      upstreamHeaders.upgrade = 'websocket';
    } catch {
      denyUpgrade(403, 'origin_denied', 'Invalid WebSocket upgrade headers');
      return;
    }

    const done = ctx.beginExchange(actionId, () => clientSocket.destroy());
    let connection: ServerHttpConnectResult;
    try {
      connection = ctx.options.connect(ctx.options.browser.requestTimeoutMs);
    } catch {
      done();
      denyUpgrade(502, 'upstream_failed', 'Target server request failed');
      return;
    }
    const upstream = connection.stream;
    ctx.trackSocket(upstream);

    const headerLines = [`GET ${pinned.path} HTTP/1.1`];
    for (const [key, value] of Object.entries(upstreamHeaders)) {
      headerLines.push(`${key}: ${value}`);
    }
    const handshakeBytes = Buffer.from(`${headerLines.join('\r\n')}\r\n\r\n`, 'utf8');

    let requestBytes = 0;
    let responseBytes = 0;
    const requestHash = createHash('sha256').update(handshakeBytes);
    const responseHash = createHash('sha256');
    let status = 0;
    let finalReason: BrowserProxyDenyReason | undefined;
    let finalized = false;
    const finalize = (): void => {
      if (finalized) return;
      finalized = true;
      clearTimeout(timer);
      const receipt = status ? ctx.signer?.sign({
        image: ctx.options.server.image, method: 'GET', path: pinned.path, status,
        requestSha256: requestHash.digest('hex'), responseSha256: responseHash.digest('hex'),
        runId: ctx.options.runId, ...(actionId !== undefined ? { actionId } : {}),
      }) : undefined;
      ctx.recordAudit({
        timestamp: new Date().toISOString(), runId: ctx.options.runId,
        ...(actionId !== undefined ? { actionId } : {}),
        method: 'GET', target: rawTarget, path: pinned.path,
        decision: finalReason ? (finalReason === 'off_origin_redirect' ? 'denied' : 'error') : 'allowed',
        ...(finalReason ? { denyReason: finalReason } : {}),
        status: finalReason === 'off_origin_redirect' ? 403 : (status || 502),
        ...(status && finalReason === 'off_origin_redirect' ? { upstreamStatus: status } : {}),
        requestBytes, responseBytes, durationMs: Math.round(performance.now() - started),
        requestHeaders: redactedReqHeaders, ...(receipt ? { receipt } : {}),
      });
      done();
    };
    void connection.settled.catch(() => {
      if (!finalized) {
        finalReason = 'upstream_failed';
        upstream.destroy();
        clientSocket.destroy();
        finalize();
      }
    });

    const meter = (chunk: Buffer, direction: 'request' | 'response'): boolean => {
      if (direction === 'request') {
        if (requestBytes + chunk.length > ctx.options.browser.maxRequestBytes) {
          finalReason = 'request_too_large';
        } else {
          requestBytes += chunk.length;
          requestHash.update(chunk);
        }
      } else {
        if (responseBytes + chunk.length > ctx.options.browser.maxResponseBytes) {
          finalReason = 'response_too_large';
        } else {
          responseBytes += chunk.length;
          responseHash.update(chunk);
        }
      }
      if (finalReason) {
        upstream.destroy();
        clientSocket.destroy();
        finalize();
        return false;
      }
      return true;
    };

    let handshakeDone = false;
    const responseChunks: Buffer[] = [];
    let responseHeaderBytes = 0;

    const timer = setTimeout(() => {
      if (handshakeDone) return;
      handshakeDone = true;
      finalReason = 'timeout';
      upstream.destroy();
      clientSocket.destroy();
      finalize();
    }, ctx.options.browser.requestTimeoutMs);

    upstream.on('error', () => {
      clearTimeout(timer);
      if (!handshakeDone) {
        handshakeDone = true;
        finalReason = 'upstream_failed';
        finalize();
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      }
      clientSocket.destroy();
    });
    upstream.once('close', () => { clientSocket.end(); finalize(); });
    clientSocket.once('close', () => { upstream.destroy(); finalize(); });

    const onHandshakeData = (chunk: Buffer): void => {
      responseChunks.push(chunk);
      responseHeaderBytes += chunk.length;
      const combined = Buffer.concat(responseChunks);
      const headerEnd = combined.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (responseHeaderBytes > MAX_HEADER_BYTES) {
          clearTimeout(timer);
          handshakeDone = true;
          upstream.off('data', onHandshakeData);
          upstream.destroy();
          finalReason = 'upstream_failed';
          finalize();
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          clientSocket.destroy();
        }
        return;
      }
      if (headerEnd > MAX_HEADER_BYTES) {
        finalReason = 'upstream_failed';
        upstream.destroy();
        clientSocket.destroy();
        finalize();
        return;
      }
      clearTimeout(timer);
      handshakeDone = true;
      upstream.off('data', onHandshakeData);

      const headerBlock = combined.subarray(0, headerEnd).toString('latin1');
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/.exec(headerBlock);
      status = statusMatch ? Number(statusMatch[1]) : 502;
      responseHash.update(combined.subarray(0, headerEnd + 4));
      const locationLines = headerBlock.split('\r\n').slice(1).filter(line => /^location\s*:/i.test(line));
      if (REDIRECT_STATUSES.has(status) && locationLines.some(line =>
        !isPinnedLocation(line.slice(line.indexOf(':') + 1).trim(), pinned.path, ctx.options.server.port))) {
        finalReason = 'off_origin_redirect';
        responseHash.update(combined.subarray(headerEnd + 4));
        responseBytes += combined.length - headerEnd - 4;
        clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        upstream.destroy();
        finalize();
        return;
      }
      clientSocket.write(combined.subarray(0, headerEnd + 4));
      const initialResponse = combined.subarray(headerEnd + 4);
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
