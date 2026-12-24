import type * as http from 'http';
import type { Duplex } from 'stream';
import { createTunnelAuditRecorder } from './browser-proxy-audit-record';
import { createExchangeMeter } from './browser-proxy-exchange-meter';
import type { BrowserProxyContext } from './browser-proxy-policy';
import { createUpgradeFinalizer, denyUpgrade } from './browser-proxy-upgrade-finalize';
import { createUpgradeParser, prepareUpgradeRequest } from './browser-proxy-upgrade-handshake';
import { createUpgradePipe } from './browser-proxy-upgrade-pipe';
import type { ServerHttpConnectResult } from './server-http';

export function handleUpgrade(ctx: BrowserProxyContext, req: http.IncomingMessage, clientSocket: Duplex, head: Buffer): void {
  const started = performance.now();
  const actionId = ctx.getActionId();
  ctx.trackSocket(clientSocket);
  const recordAudit = createTunnelAuditRecorder(ctx, req, started, actionId);

  const request = prepareUpgradeRequest(req, ctx);
  if ('reason' in request) {
    denyUpgrade(recordAudit, clientSocket, req.method, head.length, request);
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
    denyUpgrade(recordAudit, clientSocket, req.method, head.length, {
      status: 502, reason: 'upstream_failed', message: 'Target server request failed',
    });
    return;
  }
  const upstream = connection.stream;
  ctx.trackSocket(upstream);

  const exchange = createExchangeMeter(ctx.options.browser);
  exchange.recordHeaders('request', handshakeBytes);
  const parse = createUpgradeParser(path, ctx.options.server.port);

  let handshakeDone = false;
  const timer = setTimeout(() => {
    if (handshakeDone) return;
    handshakeDone = true;
    abort('timeout');
  }, ctx.options.browser.requestTimeoutMs);
  const finalizer = createUpgradeFinalizer(upstream, clientSocket, {
    ctx, actionId, path, exchange, recordAudit, timer, done,
    isCancelled: () => cancelled,
  });
  const { finalize, abort } = finalizer;
  const pipe = createUpgradePipe(upstream, clientSocket, exchange, finalizer);
  void connection.settled.catch(() => abort('upstream_failed'));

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
    if (!finalizer.acceptData()) return;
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
    finalizer.recordResponse(result.status, result.headers);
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
    if (!pipe.meter(initialResponse, 'response')) return;
    if (initialResponse.length) clientSocket.write(initialResponse);
    if (result.status === 101) {
      pipe.start();
    } else {
      upstream.destroy();
      clientSocket.end();
      finalize();
    }
  };

  upstream.on('data', onHandshakeData);
  upstream.write(handshakeBytes);
  if (pipe.meter(head, 'request') && head.length) upstream.write(head);
}
