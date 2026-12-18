import { promises as fs } from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import type { Duplex } from 'stream';
import { BrowserProxyAudit, normalizeHeaderEntries, redactHeaders, sha256Hex } from './browser-proxy-audit';
import {
  ALLOWED_METHODS, MAX_HEADERS, MAX_HEADER_BYTES, REDIRECT_STATUSES,
  type BrowserForwardProxyOptions, type BrowserProxyDenyReason, type BrowserProxySummary,
  filterClientResponseHeaders, filterUpstreamRequestHeaders, isPinnedLocation,
  isStaticAssetRequest, validatePinnedProxyTarget,
} from './browser-proxy-policy';
import { attachTunnelHandlers } from './browser-proxy-tunnel';
import {
  HttpReceiptSigner,
  type SignBrowserReceiptInput,
  type SignedBrowserReceipt,
  type SignedHttpReceipt,
} from './http-receipt';

export { validatePinnedProxyTarget };
export type {
  BrowserForwardProxyOptions, BrowserHttpAuditRecord, BrowserProxyDenyReason, BrowserProxySummary,
} from './browser-proxy-policy';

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
  private readonly audit: BrowserProxyAudit;
  private readonly activeSockets = new Set<Duplex>();
  private readonly exchanges = new Map<string, Set<() => void>>();
  private socketPath?: string;
  private activeActionId?: string;
  private recentTimestamps: number[] = [];
  private requestCount = 0;
  private staticAssetCount = 0;
  private closed = false;

  constructor(private readonly options: BrowserForwardProxyOptions) {
    this.expectedHost = `127.0.0.1:${options.server.port}`;
    this.redactSet = new Set(options.browser.redactHeaders.map(h => h.toLowerCase()));
    this.signer = options.browser.receipts ? (options.signer ?? new HttpReceiptSigner()) : undefined;
    this.audit = new BrowserProxyAudit(options, () => {
      for (const socket of this.activeSockets) socket.destroy();
      if (this.server?.listening) this.server.close();
    });

    this.server = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.server.on('connection', (socket) => {
      this.trackSocket(socket);
    });
    attachTunnelHandlers(this.server, {
      options,
      expectedHost: this.expectedHost,
      redactSet: this.redactSet,
      signer: this.signer,
      getActionId: () => this.activeActionId,
      trackSocket: socket => this.trackSocket(socket),
      recordAudit: entry => this.audit.recordAudit(entry),
      checkQuotaAndRate: (method, pathname) => this.checkQuotaAndRate(method, pathname),
      beginExchange: (actionId, cancel) => this.beginExchange(actionId, cancel),
    });
  }

  get publicKeyPem(): string | undefined {
    return this.signer?.publicKeyPem;
  }

  get keyId(): string | undefined {
    return this.signer?.keyId;
  }

  get runId(): string {
    return this.options.runId;
  }

  signBrowserReceipt(
    input: Omit<SignBrowserReceiptInput, 'image' | 'run_id'>,
  ): SignedBrowserReceipt | undefined {
    return this.signer?.signBrowserReceipt({
      ...input,
      image: this.options.browser.image,
      run_id: this.options.runId,
    });
  }

  setActiveActionId(actionId: string | undefined): void {
    this.activeActionId = actionId;
  }

  async settleAction(actionId: string, timeoutMs: number): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    try {
      for (;;) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error('Browser proxy action settlement timed out');
        if (this.exchanges.get(actionId)?.size) {
          await new Promise(resolve => setTimeout(resolve, Math.min(10, remaining)));
          continue;
        }
        const auditSequence = this.audit.sequence;
        const flush = this.audit.flush(remaining);
        if (flush) await flush;
        if (performance.now() >= deadline) throw new Error('Browser proxy action settlement timed out');
        if (!this.exchanges.get(actionId)?.size && auditSequence === this.audit.sequence) return;
      }
    } catch (error) {
      for (const cancel of this.exchanges.get(actionId) ?? []) cancel();
      throw error;
    } finally {
      if (this.activeActionId === actionId) this.activeActionId = undefined;
    }
  }

  private beginExchange(actionId: string | undefined, cancel: () => void): () => void {
    if (!actionId) return () => undefined;
    let active = this.exchanges.get(actionId);
    if (!active) this.exchanges.set(actionId, active = new Set());
    active.add(cancel);
    return () => {
      active!.delete(cancel);
      if (!active!.size) this.exchanges.delete(actionId);
    };
  }

  getReceipts(actionId?: string): SignedHttpReceipt[] {
    return this.audit.getReceipts(actionId);
  }

  getSummary(): BrowserProxySummary {
    return {
      totalRequests: this.requestCount,
      staticAssetRequests: this.staticAssetCount,
      allowedRequests: this.audit.allowedCount,
      deniedRequests: this.audit.deniedCount,
      receiptCount: this.audit.receiptCount,
      ...(this.signer ? { publicKeyPem: this.signer.publicKeyPem, keyId: this.signer.keyId } : {}),
    };
  }

  async listenUnix(socketPath: string, ownership?: { uid: number; gid: number }): Promise<void> {
    await this.audit.waitForAudit();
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
    await this.audit.waitForAudit();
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
    await this.audit.close();
    if (this.socketPath) {
      await fs.rm(this.socketPath, { force: true }).catch(() => undefined);
      this.socketPath = undefined;
    }
  }

  private trackSocket(socket: Duplex): void {
    if (this.activeSockets.has(socket)) return;
    this.activeSockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      this.activeSockets.delete(socket);
    });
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

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const actionId = this.activeActionId;
    const done = this.beginExchange(actionId, () => { req.destroy(); res.destroy(); });
    try {
      await this.processHttpRequest(req, res, actionId);
    } finally {
      done();
    }
  }

  private async processHttpRequest(req: http.IncomingMessage, res: http.ServerResponse, actionId?: string): Promise<void> {
    const started = performance.now();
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
      this.audit.recordAudit({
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
      requestBody = await this.readRequestBody(req, this.options.browser.requestTimeoutMs);
    } catch (error) {
      if (error instanceof Error && error.message === 'request_too_large') {
        finishDenied(413, 'request_too_large', 'Request body exceeds browser enclave max_request_bytes', pinned.path);
      } else if (error instanceof Error && error.message === 'timeout') {
        finishDenied(504, 'timeout', 'Request upload timed out', pinned.path);
      } else {
        finishDenied(400, 'origin_denied', 'Failed to read request body', pinned.path);
      }
      return;
    }

    try {
      const remaining = this.options.browser.requestTimeoutMs - (performance.now() - started);
      if (remaining <= 0) throw new Error('timeout');
      const upstreamResponse = await this.forwardToServer(method, pinned.path, upstreamHeaders, requestBody, remaining);

      const location = upstreamResponse.headers.location;
      const redirectDenied = (
        REDIRECT_STATUSES.has(upstreamResponse.status) &&
        typeof location === 'string' &&
        !isPinnedLocation(location, pinned.path, this.options.server.port)
      );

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
      this.audit.recordAudit({
        timestamp: new Date().toISOString(),
        runId: this.options.runId,
        ...(actionId !== undefined ? { actionId } : {}),
        method,
        target: rawTarget,
        path: pinned.path,
        decision: redirectDenied ? 'denied' : 'allowed',
        ...(redirectDenied ? { denyReason: 'off_origin_redirect' as const, upstreamStatus: upstreamResponse.status } : {}),
        status: redirectDenied ? 403 : upstreamResponse.status,
        requestBytes: requestBody.length,
        responseBytes: upstreamResponse.body.length,
        durationMs: Math.round(performance.now() - started),
        requestHeaders: redactedReqHeaders,
        responseHeaders: redactedRespHeaders,
        ...(receipt ? { receipt } : {}),
      });

      if (redirectDenied) {
        res.writeHead(403, { connection: 'close', 'content-type': 'text/plain; charset=utf-8' });
        res.end('Off-origin redirect blocked by browser enclave policy');
        return;
      }
      const clientHeaders = filterClientResponseHeaders(upstreamResponse.headers);
      if (method === 'HEAD') {
        if (upstreamResponse.headers['content-length'] !== undefined) {
          clientHeaders['content-length'] = upstreamResponse.headers['content-length'];
        }
      } else {
        clientHeaders['content-length'] = String(upstreamResponse.body.length);
      }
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

  private readRequestBody(req: http.IncomingMessage, timeoutMs: number): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let rejected = false;
      const timer = setTimeout(() => {
        if (rejected) return;
        rejected = true;
        req.pause();
        reject(new Error('timeout'));
      }, timeoutMs);
      const limit = this.options.browser.maxRequestBytes;
      req.on('data', (chunk: Buffer) => {
        if (rejected) return;
        total += chunk.length;
        if (total > limit) {
          rejected = true;
          clearTimeout(timer);
          req.resume();
          reject(new Error('request_too_large'));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        clearTimeout(timer);
        if (!rejected) resolve(Buffer.concat(chunks));
      });
      req.on('error', (err) => {
        clearTimeout(timer);
        if (!rejected) {
          rejected = true;
          reject(err);
        }
      });
      req.on('aborted', () => {
        clearTimeout(timer);
        if (!rejected) {
          rejected = true;
          reject(new Error('upstream_failed'));
        }
      });
    });
  }

  private forwardToServer(
    method: string,
    path: string,
    headers: Record<string, string>,
    body: Buffer,
    timeoutMs: number,
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    const maxResponseBytes = this.options.browser.maxResponseBytes;
    const deadline = performance.now() + timeoutMs;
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
        if (err) { reject(err); return; }
        const remaining = deadline - performance.now();
        if (remaining <= 0) { reject(new Error('timeout')); return; }
        const settlementTimer = setTimeout(() => reject(new Error('timeout')), remaining);
        void relaySettlement.then(failed => {
          clearTimeout(settlementTimer);
          if (performance.now() >= deadline) reject(new Error('timeout'));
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
