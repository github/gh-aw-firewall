import type * as http from 'http';
import type { Duplex } from 'stream';
import { createTunnelAuditRecorder } from './browser-proxy-audit-record';
import type { BrowserProxyContext } from './browser-proxy-policy';

export function handleConnect(ctx: BrowserProxyContext, req: http.IncomingMessage, clientSocket: Duplex): void {
  const started = performance.now();
  ctx.trackSocket(clientSocket);
  const recordAudit = createTunnelAuditRecorder(ctx, req, started, ctx.getActionId());
  recordAudit({
    method: 'CONNECT',
    decision: 'denied',
    denyReason: 'connect_forbidden',
    status: 403,
    requestBytes: 0,
    responseBytes: 0,
  });
  clientSocket.end('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nCONNECT tunneling is forbidden by browser enclave policy\n');
  clientSocket.destroy();
}
