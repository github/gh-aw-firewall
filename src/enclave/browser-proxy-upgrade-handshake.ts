import type { IncomingMessage } from 'http';
import {
  type BrowserProxyContext, type BrowserProxyDenyReason,
  filterUpstreamRequestHeaders, isPinnedLocation, MAX_HEADER_BYTES, REDIRECT_STATUSES, validatePinnedProxyTarget,
} from './browser-proxy-policy';

type UpgradeRequest =
  | { path: string; bytes: Buffer }
  | { status: number; reason: BrowserProxyDenyReason; message: string };

export function prepareUpgradeRequest(req: IncomingMessage, ctx: BrowserProxyContext): UpgradeRequest {
  if (req.method !== 'GET' || (req.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
    return { status: 403, reason: 'origin_denied', message: 'Only WebSocket upgrades are permitted' };
  }
  const pinned = validatePinnedProxyTarget(req.url ?? '', req.headers.host, ctx.options.server.port, true);
  if (!pinned) {
    return { status: 403, reason: 'origin_denied', message: 'Target origin denied by browser enclave policy' };
  }
  const limitErr = ctx.checkQuotaAndRate('GET', pinned.pathname);
  if (limitErr) {
    return { status: 429, reason: limitErr, message: 'Browser enclave request limit exceeded' };
  }

  let headers: Record<string, string>;
  try {
    headers = filterUpstreamRequestHeaders(req.headers, ctx.expectedHost, new Set(['upgrade', 'connection']));
    headers.connection = 'Upgrade';
    headers.upgrade = 'websocket';
  } catch {
    return { status: 403, reason: 'origin_denied', message: 'Invalid WebSocket upgrade headers' };
  }
  const lines = [`GET ${pinned.path} HTTP/1.1`];
  for (const [key, value] of Object.entries(headers)) lines.push(`${key}: ${value}`);
  return { path: pinned.path, bytes: Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'utf8') };
}

type UpgradeResponse =
  | { kind: 'incomplete' }
  | { kind: 'oversized'; terminated: boolean }
  | { kind: 'complete'; status: number; headers: Buffer; payload: Buffer; offOrigin: boolean };

export function createUpgradeParser(path: string, port: number) {
  const chunks: Buffer[] = [];
  return (chunk: Buffer): UpgradeResponse => {
    chunks.push(chunk);
    const combined = Buffer.concat(chunks);
    let offset = 0;
    while (true) {
      const headerEnd = combined.indexOf('\r\n\r\n', offset);
      if ((headerEnd === -1 ? combined.length : headerEnd) > MAX_HEADER_BYTES) {
        return { kind: 'oversized', terminated: headerEnd !== -1 };
      }
      if (headerEnd === -1) return { kind: 'incomplete' };

      const headerBlock = combined.subarray(offset, headerEnd).toString('latin1');
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/.exec(headerBlock);
      const status = statusMatch ? Number(statusMatch[1]) : 502;
      if (status >= 100 && status < 200 && status !== 101) {
        offset = headerEnd + 4;
        continue;
      }
      const locations = headerBlock.split('\r\n').slice(1).filter(line => /^location\s*:/i.test(line));
      const offOrigin = REDIRECT_STATUSES.has(status) && locations.some(line =>
        !isPinnedLocation(line.slice(line.indexOf(':') + 1).trim(), path, port));
      return {
        kind: 'complete', status, offOrigin,
        headers: combined.subarray(0, headerEnd + 4), payload: combined.subarray(headerEnd + 4),
      };
    }
  };
}
