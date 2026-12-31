import { randomUUID } from 'crypto';
import * as http from 'http';
import type { EnclaveBrowserExecutorConfig } from '../types/enclave-options';
import {
  BrowserValidationError,
  DEFAULT_TOTAL_RUN_TIMEOUT_MS,
  MAX_DOM_SNAPSHOT_BYTES,
  MAX_TOTAL_RUN_TIMEOUT_MS,
  sanitizeBrowserObservation,
  validateBrowserCloseRequest,
  validateBrowserOpenRequest,
  validateBrowserRunRequest,
  validateBrowserSessionActionRequest,
  type BrowserCloseRequest,
  type BrowserOpenRequest,
  type BrowserRunRequest,
  type BrowserSessionActionRequest,
  type SanitizedBrowserObservation,
} from './browser-contract';
import type { BrowserForwardProxy, BrowserProxySummary } from './browser-proxy';
import { createRequestAbortController, readBoundedJsonBody } from './http-json-body';
import {
  BROWSER_RECEIPT_SCHEMA,
  computeCanonicalJsonSha256,
  computeHttpReceiptDigest,
  type BrowserReceiptPayload,
  type SignedBrowserReceipt,
  type SignedHttpReceipt,
} from './http-receipt';
import type { ServerHttpConnectResult } from './server-http';
import { BROWSER_CONTROL_PORT } from './server-oci';

const MAX_CONTROL_BODY_BYTES = 1024 * 1024;
const MAX_CONTROL_HEADERS = 64;
const MAX_CONTROL_HEADER_BYTES = 16 * 1024;
const RUNNER_TIMEOUTS = new Set(['Browser open timed out', 'Browser step timed out', 'Browser run timed out']);
const CONTROL_ERRORS = new Set([
  'Browser control request timed out', 'Browser action cancelled', 'Browser control response exceeded max_response_bytes',
]);

class BrowserActionFailure extends Error {
  constructor(message: string, readonly actionId: string, readonly diagnostics: object) {
    super(message);
  }
}

function failureReason(message: string) {
  if (message.includes('timed out')) return 'timeout';
  if (message.includes('cancelled')) return 'cancelled';
  if (message.includes('max_response_bytes')) return 'response_too_large';
  return 'request_failed';
}

export interface BrowserActionResult {
  actionId: string;
  status: number;
  result: unknown;
  receipts: SignedHttpReceipt[];
  proxySummary: BrowserProxySummary;
  diagnostics?: object;
}

export interface BrowserDeclarativeRunResult {
  status: 'ok' | 'error';
  action_id: string;
  session_id?: string;
  error?: string;
  untrusted_browser_observation: SanitizedBrowserObservation;
  http_receipts: SignedHttpReceipt[];
  browser_receipt: SignedBrowserReceipt | BrowserReceiptPayload;
  proxy_summary: BrowserProxySummary;
  diagnostics?: object;
}

/**
 * Host-side control-plane broker for the Browser Enclave microVM.
 *
 * Serializes action execution over host→guest vsock port 5001, sets a
 * host-authoritative actionId on the paired BrowserForwardProxy during each
 * action, sanitizes untrusted browser observations, and returns correlated
 * Ed25519 HTTP receipts alongside a host-minted browser_receipt attestation.
 */
export class BrowserControlBroker {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly browser: EnclaveBrowserExecutorConfig,
    private readonly connect: (timeoutMs: number) => ServerHttpConnectResult,
    private readonly proxy: BrowserForwardProxy,
    private readonly record?: (detail: object) => void,
  ) {}

  async healthy(): Promise<boolean> {
    try {
      const response = await this.sendControl('GET', '/health', undefined, Math.min(2000, this.browser.requestTimeoutMs));
      return response.status >= 200 && response.status < 300;
    } catch {
      return false;
    }
  }

  execute(action: unknown, signal?: AbortSignal, admissionId?: string): Promise<BrowserActionResult> {
    const run = this.queue.then(() => this.executeSerialized(action, undefined, signal, admissionId));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  runSteps(rawRequest: unknown, signal?: AbortSignal, admissionId?: string): Promise<BrowserDeclarativeRunResult> {
    const validated = validateBrowserRunRequest(rawRequest);
    const run = this.queue.then(() => this.runStepsSerialized(validated, signal, admissionId));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  openSession(rawRequest: unknown, signal?: AbortSignal, admissionId?: string): Promise<BrowserDeclarativeRunResult> {
    const validated = validateBrowserOpenRequest(rawRequest);
    const run = this.queue.then(() => this.openSessionSerialized(validated, signal, admissionId));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  sessionAction(
    rawRequest: unknown,
    signal?: AbortSignal,
    admissionId?: string,
  ): Promise<BrowserDeclarativeRunResult> {
    const validated = validateBrowserSessionActionRequest(rawRequest);
    const run = this.queue.then(() => this.sessionActionSerialized(validated, signal, admissionId));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  closeSession(
    rawRequest: unknown,
    signal?: AbortSignal,
    admissionId?: string,
  ): Promise<{ status: 'ok'; session_id: string }> {
    const validated = validateBrowserCloseRequest(rawRequest);
    const run = this.queue.then(() => this.closeSessionSerialized(validated, signal, admissionId));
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

  private buildDeclarativeResult(
    actionResult: BrowserActionResult,
    stepsForDigest: unknown,
    maxDomBytes: number,
  ): BrowserDeclarativeRunResult {
    const rawResult = (typeof actionResult.result === 'object' && actionResult.result !== null
      && !Array.isArray(actionResult.result))
      ? actionResult.result as Record<string, unknown>
      : {};
    const observation = sanitizeBrowserObservation(rawResult.observation ?? rawResult, maxDomBytes);
    const stepsSha256 = computeCanonicalJsonSha256(stepsForDigest);
    const httpReceiptDigests = actionResult.receipts.map((receipt) => computeHttpReceiptDigest(receipt));
    const receiptInput = {
      steps_sha256: stepsSha256,
      final_path: observation.path,
      dialog_count: observation.dialogs.length,
      dom_sha256: observation.dom_sha256,
      http_receipt_digests: httpReceiptDigests,
      action_id: actionResult.actionId,
    };
    const signedReceipt = this.proxy.signBrowserReceipt(receiptInput);
    const browserReceipt: SignedBrowserReceipt | BrowserReceiptPayload = signedReceipt ?? {
      schema: BROWSER_RECEIPT_SCHEMA,
      image: this.browser.image,
      ...receiptInput,
      timestamp: new Date().toISOString(),
      run_id: this.proxy.runId,
    };

    const guestOk = actionResult.status >= 200 && actionResult.status < 300 && rawResult.status !== 'error';
    const sessionId = typeof rawResult.session_id === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(rawResult.session_id)
      ? rawResult.session_id
      : undefined;
    const errorMsg = !guestOk && typeof rawResult.error === 'string'
      ? rawResult.error.slice(0, 512)
      : undefined;

    return {
      status: guestOk ? 'ok' : 'error',
      action_id: actionResult.actionId,
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(errorMsg ? { error: errorMsg } : {}),
      untrusted_browser_observation: observation,
      http_receipts: actionResult.receipts,
      browser_receipt: browserReceipt,
      proxy_summary: actionResult.proxySummary,
      ...(actionResult.diagnostics && { diagnostics: actionResult.diagnostics }),
    };
  }

  private async runStepsSerialized(
    request: BrowserRunRequest,
    signal?: AbortSignal,
    admissionId?: string,
  ): Promise<BrowserDeclarativeRunResult> {
    const timeoutMs = Math.min(
      request.timeout_ms ?? DEFAULT_TOTAL_RUN_TIMEOUT_MS,
      MAX_TOTAL_RUN_TIMEOUT_MS,
    );
    const snapshotStep = [...request.steps].reverse().find((s) => s.action === 'snapshot');
    const maxDomBytes = snapshotStep && snapshotStep.action === 'snapshot' && snapshotStep.max_bytes
      ? snapshotStep.max_bytes
      : MAX_DOM_SNAPSHOT_BYTES;
    const actionResult = await this.executeSerialized(
      {
        action: 'run',
        steps: request.steps,
        timeout_ms: timeoutMs,
        ...(request.include_storage !== undefined ? { include_storage: request.include_storage } : {}),
        ...(request.include_screenshot !== undefined ? { include_screenshot: request.include_screenshot } : {}),
      },
      Math.max(timeoutMs + 5_000, this.browser.requestTimeoutMs),
      signal,
      admissionId,
    );
    return this.buildDeclarativeResult(actionResult, request.steps, maxDomBytes);
  }

  private async openSessionSerialized(
    request: BrowserOpenRequest,
    signal?: AbortSignal,
    admissionId?: string,
  ): Promise<BrowserDeclarativeRunResult> {
    const timeoutMs = Math.min(
      request.timeout_ms ?? DEFAULT_TOTAL_RUN_TIMEOUT_MS,
      MAX_TOTAL_RUN_TIMEOUT_MS,
    );
    const actionResult = await this.executeSerialized(
      {
        action: 'open',
        ...(request.path ? { path: request.path } : {}),
        ...(request.wait_until ? { wait_until: request.wait_until } : {}),
        timeout_ms: timeoutMs,
      },
      Math.max(timeoutMs + 5_000, this.browser.requestTimeoutMs),
      signal,
      admissionId,
    );
    const stepsForDigest = request.path
      ? [{ action: 'goto', path: request.path, ...(request.wait_until ? { wait_until: request.wait_until } : {}) }]
      : [];
    return this.buildDeclarativeResult(actionResult, stepsForDigest, MAX_DOM_SNAPSHOT_BYTES);
  }

  private async sessionActionSerialized(
    request: BrowserSessionActionRequest,
    signal?: AbortSignal,
    admissionId?: string,
  ): Promise<BrowserDeclarativeRunResult> {
    const timeoutMs = Math.min(
      request.timeout_ms ?? DEFAULT_TOTAL_RUN_TIMEOUT_MS,
      MAX_TOTAL_RUN_TIMEOUT_MS,
    );
    const maxDomBytes = request.step.action === 'snapshot' && request.step.max_bytes
      ? request.step.max_bytes
      : MAX_DOM_SNAPSHOT_BYTES;
    const actionResult = await this.executeSerialized(
      {
        action: 'step',
        session_id: request.session_id,
        step: request.step,
        timeout_ms: timeoutMs,
      },
      Math.max(timeoutMs + 5_000, this.browser.requestTimeoutMs),
      signal,
      admissionId,
    );
    return this.buildDeclarativeResult(actionResult, [request.step], maxDomBytes);
  }

  private async closeSessionSerialized(
    request: BrowserCloseRequest,
    signal?: AbortSignal,
    admissionId?: string,
  ): Promise<{ status: 'ok'; session_id: string }> {
    await this.executeSerialized(
      { action: 'close', session_id: request.session_id },
      Math.min(10_000, Math.max(this.browser.requestTimeoutMs, 5_000)),
      signal,
      admissionId,
    );
    return { status: 'ok', session_id: request.session_id };
  }

  private async executeSerialized(
    action: unknown,
    timeoutOverrideMs?: number,
    signal?: AbortSignal,
    admissionId?: string,
  ): Promise<BrowserActionResult> {
    if (signal?.aborted) throw new Error('Browser action cancelled');
    const actionId = randomUUID();
    const payload = Buffer.from(JSON.stringify(action), 'utf8');
    if (payload.length > MAX_CONTROL_BODY_BYTES) {
      throw new Error('Browser action payload exceeds limit');
    }
    const controlTimeoutMs = timeoutOverrideMs ?? Math.max(this.browser.requestTimeoutMs, 30_000);
    const requestTimeoutMs = this.browser.requestTimeoutMs;
    const callerTimeoutMs = timeoutOverrideMs ? (action as { timeout_ms?: number }).timeout_ms : undefined;
    const budgets = { callerTimeoutMs, controlTimeoutMs, requestTimeoutMs };
    this.record?.({
      actionId, ...(admissionId && { admissionId }), stage: 'admission', status: 'admitted', ...budgets,
    });
    this.proxy.setActiveActionId(actionId);
    let runnerStage = 'runner_connect';
    let response: { status: number; body: Buffer } | undefined;
    let parsed: unknown;
    let failure: { stage: string; message: string } | undefined;
    try {
      response = await this.sendControl(
        'POST',
        '/action',
        payload,
        controlTimeoutMs,
        signal,
        stage => { runnerStage = stage; },
      );
      try {
        parsed = JSON.parse(response.body.toString('utf8'));
      } catch {
        parsed = { raw: response.body.toString('utf8') };
      }
    } catch (error) {
      const message = error instanceof Error && CONTROL_ERRORS.has(error.message)
        ? error.message : 'Browser control request failed';
      failure = { stage: runnerStage, message };
    }
    const guest = parsed as { status?: unknown; error?: unknown; error_code?: unknown } | null;
    const runnerFailed = response && (response.status < 200 || response.status >= 300 || guest?.status === 'error');
    const runnerStepTimeout = guest?.error_code === 'step_timeout';
    const runnerTimeout = guest?.error_code === 'caller_timeout' ||
      typeof guest?.error === 'string' && RUNNER_TIMEOUTS.has(guest.error);
    const runnerReason = failure ? failureReason(failure.message) :
      runnerFailed ? (runnerStepTimeout ? 'step_timeout' : runnerTimeout ? 'caller_timeout' : 'runner_error') : undefined;
    const runnerOutcome = { stage: failure?.stage ?? 'runner_response', reason: runnerReason };
    const priorError = this.proxy.getActionDiagnostics().firstActionError;
    const settlementDeadline = Date.now() + requestTimeoutMs;
    this.record?.({
      actionId, ...(admissionId && { admissionId }), ...runnerOutcome,
      status: runnerReason ? 'error' : 'ok', settlementDeadline,
    });
    try {
      await this.proxy.settleAction(actionId, requestTimeoutMs);
    } catch (error) {
      failure ??= runnerFailed
        ? { stage: 'runner_response', message: runnerTimeout || runnerStepTimeout
          ? 'Browser runner timed out' : 'Browser runner failed' }
        : {
          stage: this.proxy.getActionDiagnostics().settlementFailure?.stage ?? 'action_settlement',
          message: error instanceof Error ? error.message : 'Browser proxy settlement failed',
        };
    }
    const proxy = this.proxy.getActionDiagnostics();
    const firstProxyError = priorError ?? (runnerReason ? undefined : proxy.firstActionError);
    const outcome = firstProxyError
      ? { stage: firstProxyError.failureStage ?? 'proxy_request', reason: firstProxyError.denyReason }
      : runnerReason ? runnerOutcome
        : { stage: failure?.stage ?? 'action_settlement', reason: failure && failureReason(failure.message) };
    let expiredBudget: keyof typeof budgets | 'stepTimeoutMs' | undefined;
    if (firstProxyError?.denyReason === 'timeout') {
      expiredBudget = 'requestTimeoutMs';
    } else if (!firstProxyError && runnerReason === 'timeout') {
      expiredBudget = 'controlTimeoutMs';
    } else if (!firstProxyError && runnerReason === 'caller_timeout') {
      expiredBudget = 'callerTimeoutMs';
    } else if (!firstProxyError && runnerReason === 'step_timeout') {
      expiredBudget = 'stepTimeoutMs';
    } else if (!firstProxyError && !runnerReason && proxy.settlementFailure?.reason === 'timeout') {
      expiredBudget = 'requestTimeoutMs';
    }
    const diagnostics = { ...budgets, settlementDeadline, ...proxy, ...outcome, runnerReason, expiredBudget };
    this.record?.({
      actionId, ...(admissionId && { admissionId }),
      status: diagnostics.reason ? 'error' : 'ok', ...diagnostics,
    });
    if (failure || !response) {
      throw new BrowserActionFailure(failure?.message ?? 'Browser control request failed', actionId, diagnostics);
    }
    return {
      actionId,
      status: response.status,
      result: parsed,
      receipts: this.proxy.getReceipts(actionId),
      proxySummary: this.proxy.getSummary(actionId),
      ...(runnerFailed && { diagnostics }),
    };
  }

  private sendControl(
    method: 'GET' | 'POST',
    path: string,
    body: Buffer | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
    progress?: (stage: string) => void,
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
          if (connection.ready) {
            void connection.ready.then(
              () => progress?.('runner_transport'),
              () => undefined,
            );
          } else {
            progress?.('runner_transport');
          }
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
        progress?.('runner_relay_settlement');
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
        progress?.('runner_response');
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

const POST_ROUTES = new Set(['/action', '/run', '/session/open', '/session/action', '/session/close']);
const ADMISSION_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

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
    if (req.method !== 'POST' || !req.url || !POST_ROUTES.has(req.url)) {
      res.writeHead(404).end();
      return;
    }
    const admissionHeader = req.headers['x-awf-admission-id'];
    if (admissionHeader !== undefined
        && (typeof admissionHeader !== 'string' || !ADMISSION_ID_PATTERN.test(admissionHeader))) {
      req.resume();
      res.writeHead(400, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ status: 'error', reason: 'invalid_request' }));
      return;
    }
    const admissionId = admissionHeader as string | undefined;
    const controller = createRequestAbortController(req, res);
    try {
      const payload = await readBoundedJsonBody(req, res, { maxBytes: MAX_CONTROL_BODY_BYTES });
      if (payload === undefined) return;
      let result: unknown;
      switch (req.url) {
        case '/action':
          result = await broker.execute(payload, controller.signal, admissionId);
          break;
        case '/run':
          result = await broker.runSteps(payload, controller.signal, admissionId);
          break;
        case '/session/open':
          result = await broker.openSession(payload, controller.signal, admissionId);
          break;
        case '/session/action':
          result = await broker.sessionAction(payload, controller.signal, admissionId);
          break;
        case '/session/close':
          result = await broker.closeSession(payload, controller.signal, admissionId);
          break;
        default:
          res.writeHead(404).end();
          return;
      }
      if (controller.signal.aborted || res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (error) {
      if (controller.signal.aborted || res.destroyed) return;
      if (error instanceof BrowserValidationError) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ status: 'error', reason: 'invalid_request', message: error.message }));
        return;
      }
      const message = error instanceof Error ? error.message : 'Browser action failed';
      const reason = failureReason(message);
      res.writeHead(reason === 'timeout' ? 504 : 502, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ status: 'error', reason, message,
          ...(error instanceof BrowserActionFailure && { action_id: error.actionId, diagnostics: error.diagnostics }),
        }));
    }
  });
  server.maxConnections = 16;
  return server;
}
