import type * as http from 'http';
import type { Duplex } from 'stream';
import type { EnclaveBrowserExecutorConfig, EnclaveServerExecutorConfig } from '../types/enclave-options';
import type { HttpReceiptSigner, SignedHttpReceipt } from './http-receipt';
import type { ServerHttpConnectResult } from './server-http';

const MAX_TARGET_BYTES = 8192;
export const MAX_HEADERS = 64;
export const MAX_HEADER_BYTES = 16 * 1024;
export const ALLOWED_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'expect',
  'http2-settings',
]);
export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const STATIC_ASSET_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.css', '.png', '.jpg', '.jpeg', '.gif',
  '.svg', '.ico', '.webp', '.avif', '.woff', '.woff2', '.ttf', '.eot', '.map',
]);

export type BrowserProxyDenyReason =
  | 'connect_forbidden'
  | 'invalid_method'
  | 'origin_denied'
  | 'off_origin_redirect'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'request_too_large'
  | 'response_too_large'
  | 'timeout'
  | 'upstream_failed';

export type UpstreamFailureStage = 'request_upload' | 'connect' | 'transport' | 'http_response' | 'relay_settlement';
export interface ExchangeProgress {
  stage: UpstreamFailureStage;
}

export interface BrowserHttpAuditRecord {
  timestamp: string;
  runId: string;
  actionId?: string;
  method: string;
  target: string;
  path?: string;
  decision: 'allowed' | 'denied' | 'error';
  denyReason?: BrowserProxyDenyReason;
  failureStage?: UpstreamFailureStage;
  status: number;
  upstreamStatus?: number;
  requestBytes: number;
  responseBytes: number;
  durationMs: number;
  requestHeaders: Record<string, string>;
  responseHeaders?: Record<string, string>;
  receipt?: SignedHttpReceipt;
}

export interface BrowserForwardProxyOptions {
  runId: string;
  server: EnclaveServerExecutorConfig;
  browser: EnclaveBrowserExecutorConfig;
  connect: (timeoutMs: number) => ServerHttpConnectResult;
  signer?: HttpReceiptSigner;
  auditLogPath?: string;
}

export interface BrowserProxyContext {
  options: Pick<BrowserForwardProxyOptions, 'runId' | 'server' | 'browser' | 'connect'>;
  expectedHost: string;
  redactSet: ReadonlySet<string>;
  signer?: Pick<HttpReceiptSigner, 'sign'>;
  getActionId(): string | undefined;
  trackSocket(socket: Duplex): void;
  recordAudit(entry: BrowserHttpAuditRecord): void;
  recordUpstreamResponse?(actionId: string | undefined): void;
  checkQuotaAndRate(method: string, pathname: string): BrowserProxyDenyReason | undefined;
  beginExchange(actionId: string | undefined, cancel: () => void, progress?: ExchangeProgress): () => void;
}

export interface BrowserProxySummary {
  totalRequests: number;
  staticAssetRequests: number;
  allowedRequests: number;
  deniedRequests: number;
  receiptCount: number;
  firstActionError?: Pick<BrowserHttpAuditRecord, 'status' | 'denyReason' | 'failureStage'>;
  publicKeyPem?: string;
  keyId?: string;
}

export function isStaticAssetRequest(method: string, pathname: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const dot = pathname.lastIndexOf('.');
  if (dot < 0) return false;
  const ext = pathname.slice(dot).toLowerCase();
  return STATIC_ASSET_EXTENSIONS.has(ext);
}

/**
 * Validates that a forward-proxy request target and Host header strictly resolve
 * to `http://127.0.0.1:<server.port>` (or `ws://127.0.0.1:<server.port>` for upgrades).
 */
export function validatePinnedProxyTarget(
  rawUrl: string | undefined,
  hostHeader: string | undefined,
  serverPort: number,
  allowWebSocketScheme = false,
): { path: string; pathname: string } | undefined {
  if (!rawUrl || rawUrl.length > MAX_TARGET_BYTES || /[\\\p{Cc}]/u.test(rawUrl)) {
    return undefined;
  }
  const allowedOrigin = new URL(`http://127.0.0.1:${serverPort}`).origin;
  if (hostHeader !== undefined) {
    const host = hostHeader.trim().toLowerCase();
    if (host !== `127.0.0.1:${serverPort}` && !(serverPort === 80 && host === '127.0.0.1')) {
      return undefined;
    }
  }

  let parsed: URL;
  if (rawUrl.startsWith('/')) {
    if (rawUrl.startsWith('//') || !hostHeader) return undefined;
    try {
      parsed = new URL(rawUrl, allowedOrigin);
    } catch {
      return undefined;
    }
    if (parsed.protocol !== 'http:' || parsed.origin !== allowedOrigin || parsed.username || parsed.password) {
      return undefined;
    }
    return { path: parsed.pathname + parsed.search, pathname: parsed.pathname };
  }

  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  const allowedScheme = parsed.protocol === 'http:' || (allowWebSocketScheme && parsed.protocol === 'ws:');
  if (!allowedScheme || parsed.username || parsed.password) {
    return undefined;
  }
  if (parsed.hostname !== '127.0.0.1' || Number(parsed.port || 80) !== serverPort) {
    return undefined;
  }
  if (parsed.pathname.startsWith('//')) {
    return undefined;
  }
  return { path: parsed.pathname + parsed.search, pathname: parsed.pathname };
}

export function isPinnedLocation(location: string, currentPath: string, serverPort: number): boolean {
  if (!location || location.length > MAX_TARGET_BYTES || /[\\\p{Cc}]/u.test(location)) {
    return false;
  }
  const expectedOrigin = new URL(`http://127.0.0.1:${serverPort}`).origin;
  try {
    const resolved = new URL(location, new URL(currentPath, expectedOrigin));
    return resolved.protocol === 'http:'
      && resolved.origin === expectedOrigin
      && !resolved.username
      && !resolved.password;
  } catch {
    return false;
  }
}

export function filterUpstreamRequestHeaders(
  rawHeaders: http.IncomingHttpHeaders,
  expectedHost: string,
  extraPreserve?: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  let bytes = 0;
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const key = name.toLowerCase();
    if (key === 'host' || key === 'content-length') continue;
    if ((HOP_BY_HOP_HEADERS.has(key) || key.startsWith('proxy-')) && !extraPreserve?.has(key)) {
      continue;
    }
    const joined = Array.isArray(value) ? value.join(', ') : value;
    bytes += Buffer.byteLength(key) + Buffer.byteLength(joined) + 4;
    count++;
    if (count > MAX_HEADERS || bytes > MAX_HEADER_BYTES) {
      throw new Error('Too many request headers');
    }
    out[key] = joined;
  }
  out.host = expectedHost;
  return out;
}

export function filterClientResponseHeaders(rawHeaders: http.IncomingHttpHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const key = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key) || key.startsWith('proxy-') || key === 'content-length') {
      continue;
    }
    out[key] = value;
  }
  return out;
}
