import { createHash } from 'crypto';
import { createWriteStream, type WriteStream } from 'fs';
import type * as http from 'http';
import type { BrowserForwardProxyOptions, BrowserHttpAuditRecord } from './browser-proxy-policy';
import type { SignedHttpReceipt } from './http-receipt';

const MAX_AUDIT_BYTES = 8 * 1024 * 1024;
const AUDIT_SUMMARY_RESERVE = 1024;

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function normalizeHeaderEntries(headers: http.IncomingHttpHeaders): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    result[lower] = Array.isArray(value) ? value.join(', ') : value;
  }
  return result;
}

export function redactHeaders(
  headers: Record<string, string>,
  redactSet: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = redactSet.has(key.toLowerCase()) ? '[REDACTED]' : value;
  }
  return out;
}

export class BrowserProxyAudit {
  private auditStream?: WriteStream;
  private auditBytes = 0;
  private auditFailed = false;
  private readonly receipts: SignedHttpReceipt[] = [];
  allowedCount = 0;
  deniedCount = 0;
  sequence = 0;

  constructor(
    private readonly options: Pick<BrowserForwardProxyOptions, 'runId' | 'auditLogPath'>,
    private readonly onFailure: () => void,
  ) {
    if (options.auditLogPath) {
      this.auditStream = createWriteStream(options.auditLogPath, { flags: 'a', mode: 0o600 });
      this.auditStream.on('error', () => this.failAudit());
    }
  }

  get receiptCount(): number {
    return this.receipts.length;
  }

  getReceipts(actionId?: string): SignedHttpReceipt[] {
    if (actionId === undefined) return [...this.receipts];
    return this.receipts.filter(r => r.actionId === actionId);
  }

  flush(timeoutMs: number): Promise<void> | undefined {
    if (this.auditFailed) throw new Error('Browser proxy audit failed');
    const stream = this.auditStream;
    if (!stream) return;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.failAudit();
        reject(new Error('Browser proxy audit settlement timed out'));
      }, timeoutMs);
      stream.write('', error => {
        clearTimeout(timer);
        if (error || this.auditFailed) reject(new Error('Browser proxy audit failed'));
        else resolve();
      });
    });
  }

  async close(): Promise<void> {
    const stream = this.auditStream;
    if (!stream) return;
    if (!stream.destroyed) {
      await new Promise<void>(resolve => {
        stream.once('close', resolve);
        stream.end();
      });
    }
    this.auditStream = undefined;
  }

  async waitForAudit(): Promise<void> {
    const stream = this.auditStream;
    if (!stream) return;
    if (this.auditFailed || stream.destroyed) throw new Error('Browser proxy audit failed');
    if (stream.pending) {
      await new Promise<void>((resolve, reject) => {
        stream.once('open', () => resolve());
        stream.once('error', reject);
      });
    }
    if (this.auditFailed) throw new Error('Browser proxy audit failed');
  }

  private failAudit(): void {
    if (this.auditFailed) return;
    this.auditFailed = true;
    this.onFailure();
  }

  recordAudit(entry: BrowserHttpAuditRecord): void {
    if (entry.receipt) this.receipts.push(entry.receipt);
    this.sequence++;
    if (entry.decision === 'allowed') this.allowedCount++;
    else this.deniedCount++;
    if (this.auditStream && !this.auditFailed) {
      const line = `${JSON.stringify(entry)}\n`;
      const size = Buffer.byteLength(line);
      if (this.auditBytes + size > MAX_AUDIT_BYTES - AUDIT_SUMMARY_RESERVE) {
        const summary = JSON.stringify({ timestamp: new Date().toISOString(), runId: this.options.runId,
          decision: 'denied', denyReason: 'audit_limit', deniedRequests: this.deniedCount }) + '\n';
        this.auditStream.write(summary);
        this.failAudit();
        return;
      }
      this.auditBytes += size;
      if (!this.auditStream.write(line)) {
        this.auditStream.write(JSON.stringify({ timestamp: new Date().toISOString(), runId: this.options.runId,
          decision: 'denied', denyReason: 'audit_backpressure', deniedRequests: this.deniedCount }) + '\n');
        this.failAudit();
      }
    }
  }
}
