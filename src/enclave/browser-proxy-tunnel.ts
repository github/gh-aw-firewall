import type * as http from 'http';
import { handleConnect } from './browser-proxy-connect-deny';
import type { BrowserProxyContext } from './browser-proxy-policy';
import { handleUpgrade } from './browser-proxy-upgrade-session';

export function attachTunnelHandlers(server: http.Server, ctx: BrowserProxyContext): void {
  server.on('connect', (req, socket) => handleConnect(ctx, req, socket));
  server.on('upgrade', (req, socket, head) => handleUpgrade(ctx, req, socket, head));
}
