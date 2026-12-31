import { promises as fs } from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import type { Duplex } from 'stream';
import { BrowserProxyAudit } from './browser-proxy-audit';
import { handleHttpRequest } from './browser-proxy-pipeline';
import {
  MAX_HEADER_BYTES, type BrowserProxyContext, type ExchangeProgress,
  type BrowserForwardProxyOptions, type BrowserHttpAuditRecord, type BrowserProxyDenyReason, type BrowserProxySummary,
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
  private readonly signer?: HttpReceiptSigner;
  private readonly audit: BrowserProxyAudit;
  private readonly activeSockets = new Set<Duplex>();
  private readonly exchanges = new Map<string, Map<() => void, ExchangeProgress | undefined>>();
  private actionRecords = 0;
  private actionResponses = 0;
  private firstHttpRecord?: Pick<BrowserHttpAuditRecord, 'decision' | 'status' | 'durationMs' | 'denyReason'>;
  private settlementFailure?: {
    stage: 'audit_flush' | 'action_settlement';
    reason: 'timeout' | 'audit_failed';
    pending: number;
    pendingStage?: ExchangeProgress['stage'] | 'websocket';
  };
  private socketPath?: string;
  private activeActionId?: string;
  private firstActionError?: { actionId: string; error: BrowserProxySummary['firstActionError'] };
  private recentTimestamps: number[] = [];
  private requestCount = 0;
  private staticAssetCount = 0;
  private closed = false;

  constructor(private readonly options: BrowserForwardProxyOptions) {
    this.signer = options.browser.receipts ? (options.signer ?? new HttpReceiptSigner()) : undefined;
    this.audit = new BrowserProxyAudit(options, () => {
      for (const socket of this.activeSockets) socket.destroy();
      if (this.server?.listening) this.server.close();
    });

    const ctx: BrowserProxyContext = {
      options,
      expectedHost: `127.0.0.1:${options.server.port}`,
      redactSet: new Set(options.browser.redactHeaders.map(h => h.toLowerCase())),
      signer: this.signer,
      getActionId: () => this.activeActionId,
      trackSocket: socket => this.trackSocket(socket),
      recordAudit: entry => {
        this.audit.recordAudit(entry);
        if (entry.actionId && entry.actionId === this.activeActionId) {
          const { decision, status, durationMs, denyReason, failureStage } = entry;
          this.actionRecords++;
          this.firstHttpRecord ??= { decision, status, durationMs, denyReason };
          if (decision === 'error' || (decision === 'denied' && status >= 500)) {
            this.firstActionError ??= { actionId: entry.actionId, error: { status, denyReason, failureStage } };
          }
        }
      },
      recordUpstreamResponse: actionId => {
        if (actionId && actionId === this.activeActionId) this.actionResponses++;
      },
      checkQuotaAndRate: (method, pathname) => this.checkQuotaAndRate(method, pathname),
      beginExchange: (actionId, cancel, progress) => this.beginExchange(actionId, cancel, progress),
    };
    this.server = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
      void handleHttpRequest(req, res, ctx);
    });
    this.server.on('connection', ctx.trackSocket);
    attachTunnelHandlers(this.server, ctx);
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
    this.firstActionError = undefined;
    this.actionRecords = this.actionResponses = 0;
    this.firstHttpRecord = undefined;
    this.settlementFailure = undefined;
  }

  private pendingExchanges(actionId: string) {
    const active = this.exchanges.get(actionId);
    return {
      pending: active?.size ?? 0,
      ...(active?.size && { pendingStage: active.values().next().value?.stage ?? 'websocket' as const }),
    };
  }

  getActiveAction() {
    const actionId = this.activeActionId;
    if (!actionId) return;
    return { actionId, ...this.getActionDiagnostics(), ...this.pendingExchanges(actionId) };
  }

  getActionDiagnostics() {
    return {
      httpAuditRecords: this.actionRecords,
      firstHttpRecord: this.firstHttpRecord,
      serverResponses: this.actionResponses,
      proxyReached: this.actionRecords > 0 || !!this.settlementFailure?.pending ||
        (!!this.activeActionId && this.exchanges.has(this.activeActionId)),
      firstActionError: this.firstActionError?.error,
      settlementFailure: this.settlementFailure,
    };
  }

  async settleAction(actionId: string, timeoutMs: number): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    let flushing = false;
    try {
      for (;;) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error('Browser proxy action settlement timed out');
        if (this.exchanges.get(actionId)?.size) {
          await new Promise(resolve => setTimeout(resolve, Math.min(10, remaining)));
          continue;
        }
        const auditSequence = this.audit.sequence;
        flushing = true;
        const flush = this.audit.flush(remaining);
        if (flush) await flush;
        if (performance.now() >= deadline) throw new Error('Browser proxy action settlement timed out');
        if (!this.exchanges.get(actionId)?.size && auditSequence === this.audit.sequence) return;
        flushing = false;
      }
    } catch (error) {
      const active = this.exchanges.get(actionId);
      this.settlementFailure = {
        stage: flushing ? 'audit_flush' : 'action_settlement',
        reason: error instanceof Error && error.message.includes('timed out') ? 'timeout' : 'audit_failed',
        ...this.pendingExchanges(actionId),
      };
      for (const cancel of active?.keys() ?? []) cancel();
      throw error;
    } finally {
      if (this.activeActionId === actionId) this.activeActionId = undefined;
    }
  }

  private beginExchange(actionId: string | undefined, cancel: () => void, progress?: ExchangeProgress): () => void {
    if (!actionId) return () => undefined;
    let active = this.exchanges.get(actionId);
    if (!active) this.exchanges.set(actionId, active = new Map());
    active.set(cancel, progress);
    return () => {
      active!.delete(cancel);
      if (!active!.size) this.exchanges.delete(actionId);
    };
  }

  getReceipts(actionId?: string): SignedHttpReceipt[] {
    return this.audit.getReceipts(actionId);
  }

  getSummary(actionId?: string): BrowserProxySummary {
    return {
      totalRequests: this.requestCount,
      staticAssetRequests: this.staticAssetCount,
      allowedRequests: this.audit.allowedCount,
      deniedRequests: this.audit.deniedCount,
      receiptCount: this.audit.receiptCount,
      ...(actionId && this.firstActionError?.actionId === actionId && { firstActionError: this.firstActionError.error }),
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
}
