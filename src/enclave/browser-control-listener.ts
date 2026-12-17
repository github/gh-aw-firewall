import { randomUUID } from 'crypto';
import * as http from 'http';
import type { EnclaveBrowserExecutorConfig } from '../types/enclave-options';
import type { BrowserForwardProxy, BrowserProxySummary } from './browser-proxy';
import type { SignedHttpReceipt } from './http-receipt';
import type { ServerHttpConnectResult } from './server-http';
import { BROWSER_CONTROL_PORT } from './server-oci';

const MAX_CONTROL_BODY_BYTES = 1024 * 1024;
const MAX_CONTROL_HEADERS = 64;
const MAX_CONTROL_HEADER_BYTES = 16 * 1024;

export interface BrowserActionResult {
  actionId: string;
  status: number;
  result: unknown;
  receipts: SignedHttpReceipt[];
  proxySummary: BrowserProxySummary;
}

/**
 * Host-side control-plane broker for the Browser Enclave microVM.
 *
 * Serializes action execution over host→guest vsock port 5001, sets a
 * host-authoritative actionId on the paired BrowserForwardProxy during each
 * action, and returns the action output alongside its correlated Ed25519
 * proxy receipts.
 */
export class BrowserControlBroker {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly browser: EnclaveBrowserExecutorConfig,
    private readonly connect: (timeoutMs: number) => ServerHttpConnectResult,
    private readonly proxy: BrowserForwardProxy,
  ) {}

  async healthy(): Promise<boolean> {
    try {
      const response = await this.sendControl('GET', '/health', undefined, Math.min(2000, this.browser.requestTimeoutMs));
      return response.status >= 200 && response.status < 300;
    } catch {
      return false;
    }
  }

  execute(action: unknown, signal?: AbortSignal): Promise<BrowserActionResult> {
    const run = this.queue.then(() => this.executeSerialized(action, signal));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  getReceiptsPayload() {
    return {
      keyId: this.proxy.keyId,
      publicKeyPem: this.proxy.publicKeyPem,
      receipts: this.proxy.getReceipts(),
      summary: this.proxy.getSummary(),
    };
  }

  private async executeSerialized(action: unknown, signal?: AbortSignal): Promise<BrowserActionResult> {
    if (signal?.aborted) throw new Error('Browser action cancelled');
    const actionId = randomUUID();
    const payload = Buffer.from(JSON.stringify(action), 'utf8');
    if (payload.length > MAX_CONTROL_BODY_BYTES) {
      throw new Error('Browser action payload exceeds limit');
    }
    this.proxy.setActiveActionId(actionId);
    let response: { status: number; body: Buffer };
    try {
      response = await this.sendControl(
        'POST',
        '/action',
        payload,
        Math.max(this.browser.requestTimeoutMs, 30_000),
        signal,
      );
    } catch (error) {
      try {
        await this.proxy.settleAction(actionId, this.browser.requestTimeoutMs);
      } catch {
        // Preserve the original control failure if settlement also fails.
      }
      throw error;
    }
    await this.proxy.settleAction(actionId, this.browser.requestTimeoutMs);
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body.toString('utf8'));
    } catch {
      parsed = { raw: response.body.toString('utf8') };
    }
    return {
      actionId,
      status: response.status,
      result: parsed,
      receipts: this.proxy.getReceipts(actionId),
      proxySummary: this.proxy.getSummary(),
    };
  }

  private sendControl(
    method: 'GET' | 'POST',
    path: string,
    body: Buffer | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Browser action cancelled'));
        return;
      }
      const headers: Record<string, string | number> = {
        host: `127.0.0.1:${BROWSER_CONTROL_PORT}`,
        connection: 'close',
        ...(body !== undefined ? {
          'content-type': 'application/json',
          'content-length': body.length,
        } : {}),
      };
      let relaySettlement: Promise<boolean> = Promise.resolve(false);
      const req = http.request({
        hostname: '127.0.0.1',
        port: BROWSER_CONTROL_PORT,
        method,
        path,
        headers,
        maxHeaderSize: MAX_CONTROL_HEADER_BYTES,
        createConnection: () => {
          const connection = this.connect(timeoutMs);
          relaySettlement = connection.settled.then(() => false, () => true);
          return connection.stream;
        },
      });
      let finished = false;
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => finish(new Error('Browser action cancelled'));
      const finish = (err?: Error, result?: { status: number; body: Buffer }) => {
        if (finished) return;
        finished = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
        req.destroy();
        if (err) { reject(err); return; }
        const settlementTimer = setTimeout(() => reject(new Error('Browser control request timed out')), timeoutMs);
        void relaySettlement.then((failed) => {
          clearTimeout(settlementTimer);
          if (failed || !result) reject(new Error('Browser control request failed'));
          else resolve(result);
        });
      };

      timer = setTimeout(() => finish(new Error('Browser control request timed out')), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      req.maxHeadersCount = MAX_CONTROL_HEADERS + 1;
      req.on('error', () => finish(new Error('Browser control request failed')));
      req.on('response', (res) => {
        res.on('error', () => finish(new Error('Browser control request failed')));
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > this.browser.maxResponseBytes) {
            finish(new Error('Browser control response exceeded max_response_bytes'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finish(undefined, { status: res.statusCode ?? 502, body: Buffer.concat(chunks) });
        });
      });
      req.end(body);
    });
  }
}

export function browserControlListener(broker: BrowserControlBroker): http.Server {
  const server = http.createServer({ requestTimeout: 10_000 }, async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      const ok = await broker.healthy();
      res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok }));
      return;
    }
    if (req.method === 'GET' && req.url === '/receipts') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(broker.getReceiptsPayload()));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/action') {
      res.writeHead(404).end();
      return;
    }
    const controller = new AbortController();
    req.once('aborted', () => controller.abort());
    res.once('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > MAX_CONTROL_BODY_BYTES) {
          res.writeHead(413, { Connection: 'close', 'Content-Type': 'application/json' })
            .end(JSON.stringify({ status: 'error', reason: 'invalid_request' }));
          return;
        }
        chunks.push(chunk);
      }
      let action: unknown;
      try {
        action = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ status: 'error', reason: 'invalid_request' }));
        return;
      }
      const result = await broker.execute(action, controller.signal);
      if (controller.signal.aborted || res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (error) {
      if (controller.signal.aborted || res.destroyed) return;
      const message = error instanceof Error ? error.message : 'Browser action failed';
      res.writeHead(502, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ status: 'error', message }));
    }
  });
  server.maxConnections = 16;
  return server;
}
