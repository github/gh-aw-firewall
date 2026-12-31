import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { loadServerConfig } = require('./config');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { selectedProbeIds } = require('./environment-probes');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createMcpServer, createBoundedToolAdmissionAudit } = require('./server');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createBrowserHandlers, BROWSER_TOOL_NAMES } = require('./server-browser');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createToolCallBudget } = require('./tool-call-budget');
const CAPABILITY = 'a'.repeat(64);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createProtectedAuditLog } = require('../../bounded-execution/protected-audit');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fsNative: typeof fs = require('fs');

function postMcp(port: number, message: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(message);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        authorization: `Bearer ${CAPABILITY}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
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
    req.end(body);
  });
}

describe('enclave-mcp-server declarative browser tools', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-mcp-browser-'));
  let brokerServer: http.Server;
  let brokerSocketPath: string;
  let brokerRequests = 0;
  const brokerAdmissionIds: string[] = [];

  beforeAll(async () => {
    brokerSocketPath = path.join(tempDir, 'browser.sock');
    brokerServer = http.createServer(async (req, res) => {
      brokerRequests += 1;
      if (typeof req.headers['x-awf-admission-id'] === 'string') {
        brokerAdmissionIds.push(req.headers['x-awf-admission-id']);
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as any;
      if (req.url === '/run') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          action_id: '11111111-1111-4111-8111-111111111111',
          untrusted_browser_observation: {
            trust: 'untrusted-browser-vm',
            path: body.steps[0].path,
            title: 'Demo',
            dom_snapshot: '<div>ok</div>',
            dom_truncated: false,
            dom_sha256: '1'.repeat(64),
            dialogs: [{ type: 'alert', message: 'xss', url: body.steps[0].path }],
            console_errors: [],
            page_errors: [],
            assertions: [],
            step_results: [],
          },
          http_receipts: [],
          browser_receipt: {
            schema: 'awf-enclave-browser-receipt-v1',
            image: 'ghcr.io/example/browser@sha256:' + 'b'.repeat(64),
            steps_sha256: '2'.repeat(64),
            final_path: body.steps[0].path,
            dialog_count: 1,
            dom_sha256: '1'.repeat(64),
            http_receipt_digests: [],
            timestamp: new Date().toISOString(),
            algorithm: 'ed25519',
            key_id: '0123456789abcdef',
            signature: 'c2ln',
          },
          proxy_summary: {
            totalRequests: 1,
            staticAssetRequests: 0,
            allowedRequests: 1,
            deniedRequests: 0,
            receiptCount: 0,
          },
        }));
        return;
      }
      if (req.url === '/session/close') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', session_id: body.session_id }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => brokerServer.listen(brokerSocketPath, resolve));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => brokerServer.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('clears the protected audit descriptor and swallows close failures', () => {
    const auditDir = fs.mkdtempSync(path.join(__dirname, '.protected-audit-test-'));
    const audit = createProtectedAuditLog(auditDir);
    const closeSpy = jest.spyOn(fsNative, 'closeSync').mockImplementation(() => {
      throw new Error('close details must not escape');
    });
    let descriptor: number | undefined;

    try {
      expect(() => audit.close()).not.toThrow();
      descriptor = closeSpy.mock.calls[0][0];
      expect(() => audit.close()).not.toThrow();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      closeSpy.mockRestore();
      if (descriptor !== undefined) fsNative.closeSync(descriptor);
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });

  it('publishes declarative browser tools, validates paths before broker dispatch, logs browser receipts, and enforces tool-call budget', async () => {
    const handlers = createBrowserHandlers(brokerSocketPath);
    const auditEvents: Array<{ event: string; record: unknown }> = [];
    const budget = createToolCallBudget({
      maxToolCalls: 2,
      runId: 'a'.repeat(32),
      statePath: path.join(tempDir, 'budget.json'),
    });
    const mcpServer = createMcpServer({
      handlers,
      capability: CAPABILITY,
      toolCallBudget: budget,
      diagnosticAudit: {
        lifecycle(event: string, record: unknown) {
          auditEvents.push({ event, record });
        },
      },
    });
    await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
    const port = (mcpServer.address() as net.AddressInfo).port;

    try {
      const listed = await postMcp(port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
      expect(listed.status).toBe(200);
      expect(listed.json.result.tools.map((t: any) => t.name)).toEqual([...BROWSER_TOOL_NAMES]);

      // Call 1: disallowed URL rejected at MCP boundary before hitting broker.sock (still consumes budget).
      const beforeRequests = brokerRequests;
      const badCall = await postMcp(port, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'enclave_browser_run',
          arguments: { steps: [{ action: 'goto', path: 'file:///etc/passwd' }] },
        },
      });
      expect(badCall.json.result.isError).toBe(true);
      expect(badCall.json.result.structuredContent.reason).toBe('invalid_request');
      expect(brokerRequests).toBe(beforeRequests);

      // Call 2: valid declarative run forwarded to broker.sock and emits browser-receipt lifecycle audit event.
      const goodCall = await postMcp(port, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'enclave_browser_run',
          arguments: { steps: [{ action: 'goto', path: '/spa' }] },
        },
      });
      expect(goodCall.json.result.isError).toBeUndefined();
      expect(goodCall.json.result.structuredContent.browser_receipt.schema).toBe('awf-enclave-browser-receipt-v1');
      expect(auditEvents.some((e) => e.event === 'browser-receipt')).toBe(true);
      const admissions = auditEvents.filter(e => e.event === 'tool-admission');
      const { admissionId } = admissions[1].record as { admissionId: string };
      expect(admissionId).toEqual(expect.any(String));
      expect(brokerAdmissionIds).toContain(admissionId);
      expect(auditEvents).toContainEqual({
        event: 'browser-result',
        record: { admissionId, actionId: goodCall.json.result.structuredContent.action_id, status: 'ok' },
      });

      // Call 3: tool-call budget exhausted.
      const capped = await postMcp(port, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'enclave_browser_close',
          arguments: { session_id: 'sess_12345678' },
        },
      });
      expect(capped.json.result.isError).toBe(true);
      expect(capped.json.result.structuredContent).toEqual({ status: 'error' });
    } finally {
      for (const h of Object.values(handlers) as Array<{ close(): void }>) h.close();
      await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
    }
  });

  it('bounds browser result records together with admission records', () => {
    const lifecycle = jest.fn();
    const audit = createBoundedToolAdmissionAudit({ lifecycle }, 2);

    audit.lifecycle('tool-admission', { admissionId: 'first' });
    audit.lifecycle('browser-result', { admissionId: 'first', status: 'error' });
    audit.lifecycle('browser-result', { admissionId: 'second', status: 'error' });
    audit.lifecycle('tool-admission', { admissionId: 'third' });

    expect(lifecycle.mock.calls).toEqual([
      ['tool-admission', { admissionId: 'first' }],
      ['browser-result', { admissionId: 'first', status: 'error' }],
      ['tool-admission', { phase: 'diagnostics', status: 'limit-reached' }],
    ]);
  });

  it('validates AWF_ENCLAVE_BROWSER_SOCKET in config.js and selects browser-socket probe', () => {
    const saved = { ...process.env };
    try {
      process.env.AWF_ENCLAVE_PRIMARY_BACKEND = 'docker';
      process.env.AWF_ENCLAVE_SERVER_SOCKET = '/run/awf-server/http.sock';
      process.env.AWF_ENCLAVE_SERVER_RUNTIME = 'cloud-hypervisor';
      process.env.AWF_ENCLAVE_BROWSER_SOCKET = '/run/awf-server/browser.sock';
      process.env.AWF_ENCLAVE_RUN_ID = 'b'.repeat(32);
      delete process.env.AWF_ENCLAVE_SCRIPT_ENABLED;
      delete process.env.AWF_ENCLAVE_AGENT_ENABLED;
      delete process.env.AWF_ENCLAVE_AGENT_DYNAMIC_ENABLED;

      const fakeFs = { readFileSync: () => `${CAPABILITY}\n` };
      const cfg = loadServerConfig(fakeFs);
      expect(cfg.browserSocket).toBe('/run/awf-server/browser.sock');
      expect(selectedProbeIds(process.env)).toContain('browser-socket');

      // Browser socket with docker server runtime must fail closed.
      process.env.AWF_ENCLAVE_SERVER_RUNTIME = 'docker';
      expect(() => loadServerConfig(fakeFs)).toThrow('Invalid browser enclave configuration');

      // Unexpected browser socket path must fail closed.
      process.env.AWF_ENCLAVE_SERVER_RUNTIME = 'cloud-hypervisor';
      process.env.AWF_ENCLAVE_BROWSER_SOCKET = '/tmp/evil.sock';
      expect(() => loadServerConfig(fakeFs)).toThrow('Invalid browser enclave configuration');
    } finally {
      process.env = saved;
    }
  });
});
