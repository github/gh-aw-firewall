import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { Duplex } from 'stream';
import type { EnclaveBrowserExecutorConfig, EnclaveServerExecutorConfig } from '../types/enclave-options';
import {
  BrowserValidationError,
  MAX_BROWSER_STEPS,
  sanitizeBrowserObservation,
  sanitizeUntrustedText,
  validateBrowserRunRequest,
  validateOriginRelativePath,
} from './browser-contract';
import { BrowserControlBroker, browserControlListener } from './browser-control-listener';
import { BrowserForwardProxy } from './browser-proxy';
import {
  BROWSER_RECEIPT_SCHEMA,
  HTTP_RECEIPT_SCHEMA,
  verifySignedBrowserReceipt,
  verifySignedHttpReceipt,
} from './http-receipt';

const SERVER_IMAGE = `ghcr.io/example/app@sha256:${'a'.repeat(64)}`;
const BROWSER_IMAGE = `ghcr.io/example/browser@sha256:${'b'.repeat(64)}`;

function unixPost(
  socketPath: string,
  reqPath: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      socketPath,
      method: 'POST',
      path: reqPath,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        ...extraHeaders,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

describe('browser-contract validation and sanitization', () => {
  it('enforces origin-relative goto paths and rejects external URLs and dangerous schemes', () => {
    expect(validateOriginRelativePath('/')).toBe('/');
    expect(validateOriginRelativePath('/spa?q=hello#section')).toBe('/spa?q=hello#section');

    for (const invalid of [
      '',
      'spa',
      'https://evil.example/',
      'http://127.0.0.1:8080/',
      '//evil.example/path',
      '/\\evil.example',
      'file:///etc/passwd',
      'chrome://settings',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      '/ok\r\nInjected: 1',
    ]) {
      expect(validateOriginRelativePath(invalid)).toBeUndefined();
      expect(() => validateBrowserRunRequest({ steps: [{ action: 'goto', path: invalid }] }))
        .toThrow(BrowserValidationError);
    }
  });

  it('rejects disallowed actions, unknown fields, and excessive step counts', () => {
    expect(() => validateBrowserRunRequest({ steps: [{ action: 'eval', code: '1+1' }] }))
      .toThrow(BrowserValidationError);
    expect(() => validateBrowserRunRequest({ steps: [{ action: 'cdp', method: 'Runtime.evaluate' }] }))
      .toThrow(BrowserValidationError);
    expect(() => validateBrowserRunRequest({ steps: [{ action: 'goto', path: '/', extra: true }] }))
      .toThrow(BrowserValidationError);
    expect(() => validateBrowserRunRequest({ steps: [] })).toThrow(BrowserValidationError);
    expect(() => validateBrowserRunRequest({
      steps: Array.from({ length: MAX_BROWSER_STEPS + 1 }, () => ({ action: 'snapshot' })),
    })).toThrow(BrowserValidationError);
    expect(() => validateBrowserRunRequest({
      steps: [{ action: 'snapshot' }],
      timeout_ms: 999_999,
    })).toThrow(BrowserValidationError);
  });

  it('sanitizes control/bidi characters, truncates UTF-8 safely, and redacts storage values', () => {
    const cleaned = sanitizeUntrustedText('ok\x00\x07\u202e😀😀', 9);
    expect(cleaned.text).toBe('ok😀');
    expect(cleaned.truncated).toBe(true);

    const obs = sanitizeBrowserObservation({
      path: 'http://127.0.0.1:8080/spa?ok=1',
      title: 'Title\x00\x07',
      dom_snapshot: 'A'.repeat(2048),
      dialogs: [{ type: 'alert', message: 'xss\x00!', url: 'https://evil.example/leak' }],
      console_errors: ['err\x1b[31m'],
      page_errors: ['TypeError\x07'],
      storage_summary: {
        cookies: [{ name: 'sid', value: 'SUPER_SECRET_COOKIE', httpOnly: true, secure: false, sameSite: 'Lax' }],
        local_storage_keys: ['theme'],
        session_storage_keys: ['draft'],
      },
    }, 512);

    expect(obs.trust).toBe('untrusted-browser-vm');
    expect(obs.path).toBe('/spa?ok=1');
    expect(obs.title).toBe('Title');
    expect(obs.dom_truncated).toBe(true);
    expect(Buffer.byteLength(obs.dom_snapshot, 'utf8')).toBeLessThanOrEqual(512);
    expect(obs.dialogs).toEqual([{ type: 'alert', message: 'xss!', url: '' }]);
    expect(obs.console_errors).toEqual(['err[31m']);
    expect(obs.page_errors).toEqual(['TypeError']);
    expect(obs.storage_summary).toEqual({
      cookies: [{ name: 'sid', httpOnly: true, secure: false, sameSite: 'Lax' }],
      local_storage_keys: ['theme'],
      session_storage_keys: ['draft'],
    });
    expect(JSON.stringify(obs)).not.toContain('SUPER_SECRET_COOKIE');
  });
});

describe('BrowserControlBroker declarative /run and /session endpoints', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-bctrl-'));
  let targetServer: http.Server;
  let targetPort: number;
  let guestRunner: http.Server;
  let guestPort: number;
  let proxy: BrowserForwardProxy;
  let proxyPort: number;
  let controlSocket: http.Server;
  let socketPath: string;
  let guestInvocations = 0;
  const actionAudit: Array<Record<string, unknown>> = [];
  let broker: BrowserControlBroker;

  function makeBrowserConfig(receipts: boolean): EnclaveBrowserExecutorConfig {
    return {
      enabled: true,
      image: BROWSER_IMAGE,
      runtime: 'cloud-hypervisor',
      readinessTimeout: 30,
      writablePaths: [],
      receipts,
      redactHeaders: ['authorization', 'cookie'],
      memoryLimit: '1g',
      cpuLimit: '1',
      pidsLimit: 128,
      tmpfsLimit: '8m',
      shmLimit: '16m',
      maxRequests: 32,
      maxStaticAssetRequests: 64,
      requestsPerSecond: 100,
      maxRequestBytes: 64 * 1024,
      maxResponseBytes: 512 * 1024,
      requestTimeoutMs: 5000,
    };
  }

  beforeAll(async () => {
    targetServer = http.createServer((req, res) => {
      if (req.url === '/disconnect') {
        res.destroy();
        return;
      }
      if (req.url === '/malformed') {
        res.socket!.end('not an HTTP response\r\n\r\n');
        return;
      }
      if (req.url === '/application-error') {
        res.writeHead(502).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<title>SPA</title><div>hello</div>');
    });
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
    targetPort = (targetServer.address() as net.AddressInfo).port;

    const serverConfig: EnclaveServerExecutorConfig = {
      enabled: true,
      image: SERVER_IMAGE,
      runtime: 'cloud-hypervisor',
      port: targetPort,
      healthcheck: '/health',
      writablePaths: [],
      receipts: true,
      readinessTimeout: 30,
      timeout: 120,
      memoryLimit: '512m',
      cpuLimit: '1',
      pidsLimit: 64,
      tmpfsLimit: '8m',
      maxRequests: 32,
      requestsPerSecond: 100,
      maxRequestBytes: 64 * 1024,
      maxResponseBytes: 256 * 1024,
      requestTimeoutMs: 5000,
    };

    proxy = new BrowserForwardProxy({
      runId: 'run-declarative-test',
      server: serverConfig,
      browser: makeBrowserConfig(true),
      connect: (timeoutMs) => {
        const socket = net.createConnection({ host: '127.0.0.1', port: targetPort });
        socket.setTimeout(timeoutMs, () => socket.destroy(new Error('timeout')));
        return {
          stream: socket,
          settled: new Promise<void>((resolve) => socket.once('close', () => resolve())),
        };
      },
    });
    proxyPort = await proxy.listenTcp('127.0.0.1', 0);

    guestRunner = http.createServer(async (req, res) => {
      guestInvocations += 1;
      if (req.url === '/health') {
        res.writeHead(204).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as any;
      if (body.action === 'hang') return;
      if (body.action === 'open' && (body.path === '/runner-error' || body.path === '/step-timeout')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'error', error: 'private runner detail',
          ...(body.path === '/step-timeout' ? { error_code: 'step_timeout' } : {}),
        }));
        return;
      }
      if (body.action === 'run') {
        const targetPath = body.steps[0]?.path || '/';
        await new Promise<void>((resolve, reject) => {
          const pReq = http.request({
            host: '127.0.0.1',
            port: proxyPort,
            method: 'GET',
            path: `http://127.0.0.1:${targetPort}${targetPath}`,
            headers: { host: `127.0.0.1:${targetPort}` },
          }, (pRes) => {
            pRes.resume();
            pRes.on('end', resolve);
          });
          pReq.on('error', reject);
          pReq.end();
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          observation: {
            path: targetPath,
            title: 'SPA',
            dom_snapshot: '<div>\x07hello</div>',
            dom_truncated: false,
            dialogs: [{ type: 'alert', message: 'xss-hit', url: `http://127.0.0.1:${targetPort}${targetPath}` }],
            console_errors: [],
            page_errors: [],
            assertions: [{ step_index: 1, action: 'assert_dialog', passed: true, detail: 'matched 1' }],
            step_results: body.steps.map((s: any, idx: number) => ({ index: idx, action: s.action, ok: true })),
          },
        }));
        return;
      }
      if (body.action === 'open') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          session_id: 'sess_12345678',
          observation: { path: body.path || '/', title: 'Open', dom_snapshot: '<p>open</p>', dialogs: [] },
        }));
        return;
      }
      if (body.action === 'step') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          session_id: body.session_id,
          observation: { path: '/next', title: 'Step', dom_snapshot: '<p>step</p>', dialogs: [] },
        }));
        return;
      }
      if (body.action === 'close') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', session_id: body.session_id }));
        return;
      }
      res.writeHead(400).end();
    });
    await new Promise<void>((resolve) => guestRunner.listen(0, '127.0.0.1', resolve));
    guestPort = (guestRunner.address() as net.AddressInfo).port;

    broker = new BrowserControlBroker(
      makeBrowserConfig(true),
      (timeoutMs) => {
        const socket = net.createConnection({ host: '127.0.0.1', port: guestPort });
        socket.setTimeout(timeoutMs, () => socket.destroy(new Error('timeout')));
        return {
          stream: socket,
          settled: new Promise<void>((resolve) => socket.once('close', () => resolve())),
        };
      },
      proxy,
      (record) => actionAudit.push(record as Record<string, unknown>),
    );
    socketPath = path.join(tempDir, 'b.sock');
    controlSocket = browserControlListener(broker);
    await new Promise<void>((resolve) => controlSocket.listen(socketPath, resolve));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => controlSocket.close(() => resolve()));
    await proxy.close();
    await new Promise<void>((resolve) => guestRunner.close(() => resolve()));
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('preserves a receipt-less settlement timeout through MCP without disclosing runner content', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createBrowserHandlers } = require('../../containers/enclave/mcp-server/server-browser');
    const handler = createBrowserHandlers(socketPath).enclave_browser_open;
    const settle = proxy.settleAction.bind(proxy);
    jest.spyOn(proxy, 'settleAction').mockImplementationOnce((id) => settle(id, 0));
    const admissionId = '12345678-1234-4234-8234-123456789abc';
    try {
      const result = await handler.handle(
        { path: '/private', timeout_ms: 30000 }, undefined, { admissionId },
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        status: 'error', reason: 'timeout', action_id: expect.any(String),
        diagnostics: {
          callerTimeoutMs: 30000, requestTimeoutMs: 5000, controlTimeoutMs: 35000,
          settlementDeadline: expect.any(Number), proxyReached: false, httpAuditRecords: 0,
          stage: 'action_settlement', reason: 'timeout', expiredBudget: 'requestTimeoutMs',
        },
      });
      expect(result.structuredContent.browser_receipt).toBeUndefined();
      expect(JSON.stringify(result)).not.toMatch(/private|sess_12345678|<p>open/);
      expect(actionAudit.some((record) => record.actionId
        && record.admissionId === admissionId)).toBe(true);
    } finally {
      handler.close();
      jest.restoreAllMocks();
    }
  });

  it('preserves a runner error when settlement also times out', async () => {
    const settle = proxy.settleAction.bind(proxy);
    jest.spyOn(proxy, 'settleAction').mockImplementationOnce((id) => settle(id, 0));
    try {
      const result = await unixPost(socketPath, '/session/open', { path: '/runner-error', timeout_ms: 30000 });
      expect(result.status).toBe(502);
      expect(result.json).toMatchObject({
        reason: 'request_failed', message: 'Browser runner failed',
        diagnostics: { stage: 'runner_response', reason: 'runner_error',
          settlementFailure: { reason: 'timeout' } },
      });
      expect(JSON.stringify(result.json)).not.toContain('private runner detail');
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('attributes a runner step timeout to the step limit', async () => {
    const result = await unixPost(socketPath, '/session/open', { path: '/step-timeout', timeout_ms: 60000 });
    expect(result.json).toMatchObject({
      status: 'error',
      diagnostics: { stage: 'runner_response', reason: 'step_timeout', expiredBudget: 'stepTimeoutMs' },
    });
  });

  it('retains the control budget when later settlement times out', async () => {
    const settle = proxy.settleAction.bind(proxy);
    jest.spyOn(proxy, 'settleAction').mockImplementationOnce((id) => settle(id, 0));
    try {
      await expect((broker as any).executeSerialized({ action: 'hang' }, 50)).rejects.toMatchObject({
        message: 'Browser control request timed out',
        diagnostics: { reason: 'timeout', expiredBudget: 'controlTimeoutMs',
          settlementFailure: { reason: 'timeout' } },
      });
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('waits for control transport readiness before recording runner_transport', async () => {
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => { resolveReady = resolve; });
    const stages: string[] = [];
    const abort = new AbortController();
    const readinessBroker = new BrowserControlBroker(
      makeBrowserConfig(true),
      () => ({
        stream: new Duplex({
          read() {},
          write(_chunk, _encoding, callback) { callback(); },
        }),
        ready,
        settled: new Promise<void>(() => {}),
      }),
      proxy,
    );
    const sendControl = (readinessBroker as unknown as {
      sendControl: (
        method: 'GET' | 'POST',
        route: string,
        body: Buffer | undefined,
        timeoutMs: number,
        signal?: AbortSignal,
        progress?: (stage: string) => void,
      ) => Promise<{ status: number; body: Buffer }>;
    }).sendControl.bind(readinessBroker);
    const request = sendControl('GET', '/health', undefined, 1000, abort.signal, (stage) => stages.push(stage));

    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stages).not.toContain('runner_transport');
      resolveReady();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stages).toContain('runner_transport');
      abort.abort();
      await expect(request).rejects.toThrow('Browser action cancelled');
    } finally {
      resolveReady();
      abort.abort();
    }
  });

  it('correlates proxy HTTP receipts and signs awf-enclave-browser-receipt-v1 on POST /run', async () => {
    const res = await unixPost(socketPath, '/run', {
      steps: [
        { action: 'goto', path: '/spa?q=test' },
        { action: 'assert_dialog', type: 'alert', message_contains: 'xss-hit' },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.json.status).toBe('ok');
    expect(res.json.untrusted_browser_observation.trust).toBe('untrusted-browser-vm');
    expect(res.json.untrusted_browser_observation.dom_snapshot).toBe('<div>hello</div>');
    expect(res.json.untrusted_browser_observation.dialogs).toEqual([
      { type: 'alert', message: 'xss-hit', url: '/spa?q=test' },
    ]);
    expect(res.json.http_receipts).toHaveLength(1);
    expect(res.json.http_receipts[0].schema).toBe(HTTP_RECEIPT_SCHEMA);
    expect(res.json.http_receipts[0].actionId).toBe(res.json.action_id);
    expect(verifySignedHttpReceipt(res.json.http_receipts[0], proxy.publicKeyPem!)).toBe(true);

    expect(res.json.browser_receipt.schema).toBe(BROWSER_RECEIPT_SCHEMA);
    expect(res.json.browser_receipt.image).toBe(BROWSER_IMAGE);
    expect(res.json.browser_receipt.dialog_count).toBe(1);
    expect(res.json.browser_receipt.http_receipt_digests).toHaveLength(1);
    expect(verifySignedBrowserReceipt(res.json.browser_receipt, proxy.publicKeyPem!)).toBe(true);
  });

  it.each([
    ['/malformed', 'http_response'],
    ['/disconnect', 'transport'],
  ])('distinguishes a proxy 502 for %s from a signed application 502 across successful actions', async (path, stage) => {
    const navigate = (path: string) => unixPost(socketPath, '/run', { steps: [{ action: 'goto', path }] });
    const failed = await navigate(path);
    expect(failed.json.status).toBe('ok');
    expect(failed.json.http_receipts).toEqual([]);
    expect(failed.json.browser_receipt.http_receipt_digests).toEqual([]);
    expect(failed.json.proxy_summary.firstActionError).toEqual({
      status: 502, denyReason: 'upstream_failed', failureStage: stage,
    });

    const forwarded = await navigate('/application-error');
    expect(forwarded.json.status).toBe('ok');
    expect(forwarded.json.proxy_summary.firstActionError).toBeUndefined();
    expect(forwarded.json.http_receipts).toMatchObject([{ status: 502 }]);
  });

  it('rejects a UTF-8 body one byte over 1 MiB before contacting the guest runner', async () => {
    const before = guestInvocations;
    const body = 'é'.repeat(512 * 1024 - 1) + 'x';
    await expect(unixPost(socketPath, '/run', body)).resolves.toEqual({
      status: 413,
      json: { status: 'error', reason: 'invalid_request' },
    });
    expect(guestInvocations).toBe(before);
  });

  it('rejects non-target URLs with 400 invalid_request before contacting the guest runner', async () => {
    const before = guestInvocations;
    const res = await unixPost(socketPath, '/run', {
      steps: [{ action: 'goto', path: 'https://evil.example/steal' }],
    });
    expect(res.status).toBe(400);
    expect(res.json.reason).toBe('invalid_request');
    expect(guestInvocations).toBe(before);
  });

  it('supports sessioned /session/open, /session/action, and /session/close lifecycle', async () => {
    const opened = await unixPost(socketPath, '/session/open', { path: '/spa' });
    expect(opened.status).toBe(200);
    expect(opened.json.session_id).toBe('sess_12345678');

    const stepped = await unixPost(socketPath, '/session/action', {
      session_id: 'sess_12345678',
      step: { action: 'click', selector: '#go' },
    });
    expect(stepped.status).toBe(200);
    expect(stepped.json.untrusted_browser_observation.path).toBe('/next');

    const closed = await unixPost(socketPath, '/session/close', { session_id: 'sess_12345678' });
    expect(closed.status).toBe(200);
    expect(closed.json).toEqual({ status: 'ok', session_id: 'sess_12345678' });
  });
});
