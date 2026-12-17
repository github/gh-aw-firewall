import { createHash } from 'crypto';
import { createWriteStream, type WriteStream, promises as fs } from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import type { Duplex } from 'stream';
import type { EnclaveBrowserExecutorConfig, EnclaveServerExecutorConfig } from '../types/enclave-options';
import { HttpReceiptSigner, type SignedHttpReceipt } from './http-receipt';
import type { ServerHttpConnectResult } from './server-http';

const MAX_TARGET_BYTES = 8192;
const MAX_HEADERS = 64;
const MAX_HEADER_BYTES = 16 * 1024;
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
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
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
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

export interface BrowserHttpAuditRecord {
  timestamp: string;
  runId: string;
  actionId?: string;
  method: string;
  target: string;
  path?: string;
  decision: 'allowed' | 'denied' | 'error';
  denyReason?: BrowserProxyDenyReason;
  status: number;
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

export interface BrowserProxySummary {
  totalRequests: number;
  staticAssetRequests: number;
  allowedRequests: number;
  deniedRequests: number;
  receiptCount: number;
  publicKeyPem?: string;
  keyId?: string;
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function isStaticAssetRequest(method: string, pathname: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const dot = pathname.lastIndexOf('.');
  if (dot < 0) return false;
  const ext = pathname.slice(dot).toLowerCase();
  return STATIC_ASSET_EXTENSIONS.has(ext);
}

function normalizeHeaderEntries(headers: http.IncomingHttpHeaders): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    result[lower] = Array.isArray(value) ? value.join(', ') : value;
  }
  return result;
}

function redactHeaders(
  headers: Record<string, string>,
  redactSet: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = redactSet.has(key.toLowerCase()) ? '[REDACTED]' : value;
  }
  return out;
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
  const expectedHost = `127.0.0.1:${serverPort}`;
  const allowedOrigin = `http://${expectedHost}`;
  if (hostHeader !== undefined) {
    if (hostHeader.trim().toLowerCase() !== expectedHost) {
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
  if (parsed.hostname !== '127.0.0.1' || parsed.port !== String(serverPort)) {
    return undefined;
  }
  if (parsed.pathname.startsWith('//')) {
    return undefined;
  }
  return { path: parsed.pathname + parsed.search, pathname: parsed.pathname };
}

function isPinnedLocation(location: string, currentPath: string, serverPort: number): boolean {
  if (!location || location.length > MAX_TARGET_BYTES || /[\\\p{Cc}]/u.test(location)) {
    return false;
  }
  const expectedOrigin = `http://127.0.0.1:${serverPort}`;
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

function filterUpstreamRequestHeaders(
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

function filterClientResponseHeaders(rawHeaders: http.IncomingHttpHeaders): Record<string, string | string[]> {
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

/**
 * Host-side mandatory origin-pinned HTTP/WS forward proxy for Browser Enclaves.
 *
 * Accepts connections relayed from the Browser microVM over guest→host vsock
 * (port 5003), strictly pins all requests and redirects to the paired Target
 * Server Enclave origin (`http://127.0.0.1:<server.port>`), enforces quotas,
 * rate limits, and size/timeout caps, writes redacted structured JSONL audit
 * logs, and signs Ed25519 receipts correlated to the host-authoritative active
 * browser action ID.
 */
export class BrowserForwardProxy {
  private readonly server: http.Server;
  private readonly redactSet: ReadonlySet<string>;
  private readonly expectedHost: string;
  private readonly signer?: HttpReceiptSigner;
  private readonly receipts: SignedHttpReceipt[] = [];
  private readonly activeSockets = new Set<Duplex>();
  private auditStream?: WriteStream;
  private socketPath?: string;
  private activeActionId?: string;
  private recentTimestamps: number[] = [];
  private requestCount = 0;
  private staticAssetCount = 0;
  private allowedCount = 0;
  private deniedCount = 0;
  private closed = false;

  constructor(private readonly options: BrowserForwardProxyOptions) {
    this.expectedHost = `127.0.0.1:${options.server.port}`;
    this.redactSet = new Set(options.browser.redactHeaders.map(h => h.toLowerCase()));
    this.signer = options.browser.receipts ? (options.signer ?? new HttpReceiptSigner()) : undefined;
    if (options.auditLogPath) {
      this.auditStream = createWriteStream(options.auditLogPath, { flags: 'a', mode: 0o600 });
    }

    this.server = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.server.on('connection', (socket) => {
      this.trackSocket(socket);
    });
    this.server.on('connect', (req, clientSocket) => {
      this.handleConnect(req, clientSocket);
    });
    this.server.on('upgrade', (req, clientSocket, head) => {
      this.handleUpgrade(req, clientSocket, head);
    });
  }

  get publicKeyPem(): string | undefined {
    return this.signer?.publicKeyPem;
  }

  get keyId(): string | undefined {
    return this.signer?.keyId;
  }

  setActiveActionId(actionId: string | undefined): void {
    this.activeActionId = actionId;
  }

  getReceipts(actionId?: string): SignedHttpReceipt[] {
    if (actionId === undefined) return [...this.receipts];
    return this.receipts.filter(r => r.actionId === actionId);
  }

  getSummary(): BrowserProxySummary {
    return {
      totalRequests: this.requestCount,
      staticAssetRequests: this.staticAssetCount,
      allowedRequests: this.allowedCount,
      deniedRequests: this.deniedCount,
      receiptCount: this.receipts.length,
      ...(this.signer ? { publicKeyPem: this.signer.publicKeyPem, keyId: this.signer.keyId } : {}),
    };
  }

  async listenUnix(socketPath: string, ownership?: { uid: number; gid: number }): Promise<void> {
    this.socketPath = socketPath;
    await fs.rm(socketPath, { force: true });
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(socketPath, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    await fs.chmod(socketPath, 0o600);
    if (ownership) {
      await fs.chown(socketPath, ownership.uid, ownership.gid);
    }
  }

  async listenTcp(host = '127.0.0.1', port = 0): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    const addr = this.server.address() as AddressInfo;
    return addr.port;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const socket of this.activeSockets) {
      socket.destroy();
    }
    this.activeSockets.clear();
    if (this.server.listening) {
      await new Promise<void>(resolve => this.server.close(() => resolve()));
    }
    if (this.auditStream) {
      await new Promise<void>(resolve => this.auditStream!.end(() => resolve()));
      this.auditStream = undefined;
    }
    if (this.socketPath) {
      await fs.rm(this.socketPath, { force: true }).catch(() => undefined);
      this.socketPath = undefined;
    }
  }

  private trackSocket(socket: Duplex): void {
    this.activeSockets.add(socket);
    socket.once('close', () => {
      this.activeSockets.delete(socket);
    });
  }

  private recordAudit(entry: BrowserHttpAuditRecord): void {
    if (entry.decision === 'allowed') this.allowedCount++;
    else this.deniedCount++;
    if (this.auditStream && !this.auditStream.destroyed) {
      this.auditStream.write(`${JSON.stringify(entry)}\n`);
    }
  }

  private checkQuotaAndRate(method: string, pathname: string): BrowserProxyDenyReason | undefined {
    const now = performance.now();
    this.recentTimestamps = this.recentTimestamps.filter(t => now - t < 1000);
    if (this.recentTimestamps.length >= this.options.browser.requestsPerSecond) {
      return 'rate_limited';
    }
    const maxStatic = this.options.browser.maxStaticAssetRequests;
    const isStatic = maxStatic !== undefined && isStaticAssetRequest(method, pathname);
    if (isStatic) {
      if (this.staticAssetCount >= maxStatic) return 'quota_exhausted';
      this.staticAssetCount++;
    } else {
      if (this.requestCount >= this.options.browser.maxRequests) return 'quota_exhausted';
      this.requestCount++;
    }
    this.recentTimestamps.push(now);
    return undefined;
  }

  private handleConnect(req: http.IncomingMessage, clientSocket: Duplex): void {
    const started = performance.now();
    this.trackSocket(clientSocket);
    const reqHeaders = redactHeaders(normalizeHeaderEntries(req.headers), this.redactSet);
    this.recordAudit({
      timestamp: new Date().toISOString(),
      runId: this.options.runId,
      ...(this.activeActionId !== undefined ? { actionId: this.activeActionId } : {}),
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

  private handleUpgrade(req: http.IncomingMessage, clientSocket: Duplex, head: Buffer): void {
    const started = performance.now();
    const actionId = this.activeActionId;
    this.trackSocket(clientSocket);
    const rawTarget = req.url ?? '';
    const rawReqHeaders = normalizeHeaderEntries(req.headers);
    const redactedReqHeaders = redactHeaders(rawReqHeaders, this.redactSet);

    const denyUpgrade = (status: number, reason: BrowserProxyDenyReason, message: string): void => {
      this.recordAudit({
        timestamp: new Date().toISOString(),
        runId: this.options.runId,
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

    if ((req.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
      denyUpgrade(403, 'origin_denied', 'Only WebSocket upgrades are permitted');
      return;
    }
    const pinned = validatePinnedProxyTarget(rawTarget, req.headers.host, this.options.server.port, true);
    if (!pinned) {
      denyUpgrade(403, 'origin_denied', 'Target origin denied by browser enclave policy');
      return;
    }
    const limitErr = this.checkQuotaAndRate('GET', pinned.pathname);
    if (limitErr) {
      denyUpgrade(429, limitErr, 'Browser enclave request limit exceeded');
      return;
    }

    let upstreamHeaders: Record<string, string>;
    try {
      upstreamHeaders = filterUpstreamRequestHeaders(
        req.headers,
        this.expectedHost,
        new Set(['upgrade', 'connection']),
      );
      upstreamHeaders.connection = 'Upgrade';
      upstreamHeaders.upgrade = 'websocket';
    } catch {
      denyUpgrade(403, 'origin_denied', 'Invalid WebSocket upgrade headers');
      return;
    }

    const connection = this.options.connect(this.options.browser.requestTimeoutMs);
    const upstream = connection.stream;
    this.trackSocket(upstream);

    const headerLines = [`GET ${pinned.path} HTTP/1.1`];
    for (const [key, value] of Object.entries(upstreamHeaders)) {
      headerLines.push(`${key}: ${value}`);
    }
    const handshakeBytes = Buffer.concat([Buffer.from(`${headerLines.join('\r\n')}\r\n\r\n`, 'utf8'), head]);

    let handshakeDone = false;
    const responseChunks: Buffer[] = [];
    let responseHeaderBytes = 0;

    const timer = setTimeout(() => {
      if (handshakeDone) return;
      handshakeDone = true;
      upstream.destroy();
      clientSocket.destroy();
      this.recordAudit({
        timestamp: new Date().toISOString(),
        runId: this.options.runId,
        ...(actionId !== undefined ? { actionId } : {}),
        method: 'GET',
        target: rawTarget,
        path: pinned.path,
        decision: 'error',
        denyReason: 'timeout',
        status: 504,
        requestBytes: head.length,
        responseBytes: 0,
        durationMs: Math.round(performance.now() - started),
        requestHeaders: redactedReqHeaders,
      });
    }, this.options.browser.requestTimeoutMs);

    upstream.on('error', () => {
      clearTimeout(timer);
      if (!handshakeDone) {
        handshakeDone = true;
        this.recordAudit({
          timestamp: new Date().toISOString(),
          runId: this.options.runId,
          ...(actionId !== undefined ? { actionId } : {}),
          method: 'GET',
          target: rawTarget,
          path: pinned.path,
          decision: 'error',
          denyReason: 'upstream_failed',
          status: 502,
          requestBytes: head.length,
          responseBytes: 0,
          durationMs: Math.round(performance.now() - started),
          requestHeaders: redactedReqHeaders,
        });
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      }
      clientSocket.destroy();
    });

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
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          clientSocket.destroy();
        }
        return;
      }
      clearTimeout(timer);
      handshakeDone = true;
      upstream.off('data', onHandshakeData);

      const headerBlock = combined.subarray(0, headerEnd).toString('latin1');
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/.exec(headerBlock);
      const status = statusMatch ? Number(statusMatch[1]) : 502;
      const receipt = this.signer?.sign({
        image: this.options.server.image,
        method: 'GET',
        path: pinned.path,
        status,
        requestSha256: sha256Hex(JSON.stringify({ method: 'GET', path: pinned.path, upgrade: 'websocket' })),
        responseSha256: sha256Hex(headerBlock),
        runId: this.options.runId,
        ...(actionId !== undefined ? { actionId } : {}),
      });
      if (receipt) this.receipts.push(receipt);

      this.recordAudit({
        timestamp: new Date().toISOString(),
        runId: this.options.runId,
        ...(actionId !== undefined ? { actionId } : {}),
        method: 'GET',
        target: rawTarget,
        path: pinned.path,
        decision: 'allowed',
        status,
        requestBytes: head.length,
        responseBytes: combined.length,
        durationMs: Math.round(performance.now() - started),
        requestHeaders: redactedReqHeaders,
        ...(receipt ? { receipt } : {}),
      });

      clientSocket.write(combined);
      if (status === 101) {
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
        clientSocket.on('error', () => upstream.destroy());
      } else {
        upstream.destroy();
        clientSocket.end();
      }
    };

    upstream.on('data', onHandshakeData);
    upstream.write(handshakeBytes);
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const started = performance.now();
    const actionId = this.activeActionId;
    const method = (req.method ?? 'GET').toUpperCase();
    const rawTarget = req.url ?? '';
    const rawReqHeaders = normalizeHeaderEntries(req.headers);
    const redactedReqHeaders = redactHeaders(rawReqHeaders, this.redactSet);

    const finishDenied = (
      status: number,
      reason: BrowserProxyDenyReason,
      message: string,
      path?: string,
      requestBytes = 0,
    ): void => {
      this.recordAudit({
        timestamp: new Date().toISOString(),
        runId: this.options.runId,
        ...(actionId !== undefined ? { actionId } : {}),
        method,
        target: rawTarget,
        ...(path !== undefined ? { path } : {}),
        decision: status >= 500 ? 'error' : 'denied',
        denyReason: reason,
        status,
        requestBytes,
        responseBytes: Buffer.byteLength(message),
        durationMs: Math.round(performance.now() - started),
        requestHeaders: redactedReqHeaders,
      });
      if (!res.headersSent) {
        res.writeHead(status, {
          'content-type': 'text/plain; charset=utf-8',
          connection: 'close',
        });
      }
      res.end(message);
    };

    if (!ALLOWED_METHODS.has(method)) {
      finishDenied(403, 'invalid_method', `Method ${method} is not allowed`);
      return;
    }

    const pinned = validatePinnedProxyTarget(rawTarget, req.headers.host, this.options.server.port, false);
    if (!pinned) {
      finishDenied(403, 'origin_denied', 'Target origin denied by browser enclave policy');
      return;
    }

    const limitErr = this.checkQuotaAndRate(method, pinned.pathname);
    if (limitErr) {
      finishDenied(429, limitErr, 'Browser enclave request limit exceeded', pinned.path);
      return;
    }

    let upstreamHeaders: Record<string, string>;
    try {
      upstreamHeaders = filterUpstreamRequestHeaders(req.headers, this.expectedHost);
    } catch {
      finishDenied(403, 'origin_denied', 'Request headers exceed browser enclave policy limits', pinned.path);
      return;
    }

    let requestBody: Buffer;
    try {
      requestBody = await this.readRequestBody(req);
    } catch (error) {
      if (error instanceof Error && error.message === 'request_too_large') {
        finishDenied(413, 'request_too_large', 'Request body exceeds browser enclave max_request_bytes', pinned.path);
      } else {
        finishDenied(400, 'origin_denied', 'Failed to read request body', pinned.path);
      }
      return;
    }

    try {
      const upstreamResponse = await this.forwardToServer(method, pinned.path, upstreamHeaders, requestBody);

      // Fail closed on off-origin redirects so Chromium cannot be steered off the pinned origin.
      const location = upstreamResponse.headers.location;
      if (
        REDIRECT_STATUSES.has(upstreamResponse.status) &&
        typeof location === 'string' &&
        !isPinnedLocation(location, pinned.path, this.options.server.port)
      ) {
        finishDenied(
          403,
          'off_origin_redirect',
          'Off-origin redirect blocked by browser enclave policy',
          pinned.path,
          requestBody.length,
        );
        return;
      }

      const rawRespHeaders = normalizeHeaderEntries(upstreamResponse.headers);
      const redactedRespHeaders = redactHeaders(rawRespHeaders, this.redactSet);

      const requestSha256 = sha256Hex(JSON.stringify({
        method,
        path: pinned.path,
        headers: upstreamHeaders,
        bodySha256: sha256Hex(requestBody),
      }));
      const responseSha256 = sha256Hex(JSON.stringify({
        status: upstreamResponse.status,
        headers: rawRespHeaders,
        bodySha256: sha256Hex(upstreamResponse.body),
      }));

      const receipt = this.signer?.sign({
        image: this.options.server.image,
        method,
        path: pinned.path,
        status: upstreamResponse.status,
        requestSha256,
        responseSha256,
        runId: this.options.runId,
        ...(actionId !== undefined ? { actionId } : {}),
      });
      if (receipt) this.receipts.push(receipt);

      this.recordAudit({
        timestamp: new Date().toISOString(),
        runId: this.options.runId,
        ...(actionId !== undefined ? { actionId } : {}),
        method,
        target: rawTarget,
        path: pinned.path,
        decision: 'allowed',
        status: upstreamResponse.status,
        requestBytes: requestBody.length,
        responseBytes: upstreamResponse.body.length,
        durationMs: Math.round(performance.now() - started),
        requestHeaders: redactedReqHeaders,
        responseHeaders: redactedRespHeaders,
        ...(receipt ? { receipt } : {}),
      });

      const clientHeaders = filterClientResponseHeaders(upstreamResponse.headers);
      clientHeaders['content-length'] = String(upstreamResponse.body.length);
      clientHeaders.connection = 'close';
      res.writeHead(upstreamResponse.status, clientHeaders);
      res.end(method === 'HEAD' ? undefined : upstreamResponse.body);
    } catch (error) {
      const code = error instanceof Error ? error.message : 'upstream_failed';
      if (code === 'timeout') {
        finishDenied(504, 'timeout', 'Target server request timed out', pinned.path, requestBody.length);
      } else if (code === 'response_too_large') {
        finishDenied(502, 'response_too_large', 'Target server response exceeded max_response_bytes', pinned.path, requestBody.length);
      } else {
        finishDenied(502, 'upstream_failed', 'Target server request failed', pinned.path, requestBody.length);
      }
    }
  }

  private readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let rejected = false;
      const limit = this.options.browser.maxRequestBytes;
      req.on('data', (chunk: Buffer) => {
        if (rejected) return;
        total += chunk.length;
        if (total > limit) {
          rejected = true;
          req.resume();
          reject(new Error('request_too_large'));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (!rejected) resolve(Buffer.concat(chunks));
      });
      req.on('error', (err) => {
        if (!rejected) {
          rejected = true;
          reject(err);
        }
      });
    });
  }

  private forwardToServer(
    method: string,
    path: string,
    headers: Record<string, string>,
    body: Buffer,
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    const timeoutMs = this.options.browser.requestTimeoutMs;
    const maxResponseBytes = this.options.browser.maxResponseBytes;
    return new Promise((resolve, reject) => {
      const reqHeaders: Record<string, string | number> = {
        ...headers,
        connection: 'close',
        ...(body.length > 0 || (method !== 'GET' && method !== 'HEAD')
          ? { 'content-length': body.length }
          : {}),
      };
      let relaySettlement: Promise<boolean> = Promise.resolve(false);
      const req = http.request({
        hostname: '127.0.0.1',
        port: this.options.server.port,
        method,
        path,
        headers: reqHeaders,
        maxHeaderSize: MAX_HEADER_BYTES,
        createConnection: () => {
          const connection = this.options.connect(timeoutMs);
          this.trackSocket(connection.stream);
          relaySettlement = connection.settled.then(() => false, () => true);
          return connection.stream;
        },
      });
      let finished = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (
        err?: Error,
        result?: { status: number; headers: http.IncomingHttpHeaders; body: Buffer },
      ): void => {
        if (finished) return;
        finished = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        req.destroy();
        void relaySettlement.then(failed => {
          if (err) reject(err);
          else if (failed || !result) reject(new Error('upstream_failed'));
          else resolve(result);
        });
      };

      timer = setTimeout(() => finish(new Error('timeout')), timeoutMs);
      req.maxHeadersCount = MAX_HEADERS + 1;
      req.on('error', () => finish(new Error('upstream_failed')));
      req.on('response', (res) => {
        res.on('error', () => finish(new Error('upstream_failed')));
        if (res.rawHeaders.length > MAX_HEADERS * 2) {
          finish(new Error('upstream_failed'));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > maxResponseBytes) {
            finish(new Error('response_too_large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finish(undefined, {
            status: res.statusCode ?? 502,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      });
      req.end(body.length > 0 ? body : undefined);
    });
  }
}
