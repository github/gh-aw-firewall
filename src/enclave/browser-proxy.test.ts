import { promises as fs } from 'fs';
import * as http from 'http';
import * as net from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import type { EnclaveBrowserExecutorConfig, EnclaveServerExecutorConfig } from '../types/enclave-options';
import { BrowserControlBroker } from './browser-control-listener';
import { BrowserForwardProxy, validatePinnedProxyTarget } from './browser-proxy';
import { HTTP_RECEIPT_SCHEMA, verifySignedHttpReceipt } from './http-receipt';

const digest = 'sha256:' + 'a'.repeat(64);

function makeServerConfig(port: number): EnclaveServerExecutorConfig {
  return {
    enabled: true,
    image: `ghcr.io/example/app@${digest}`,
    runtime: 'cloud-hypervisor',
    port,
    healthcheck: '/health',
    readinessTimeout: 30,
    timeout: 600,
    memoryLimit: '512m',
    cpuLimit: '1',
    pidsLimit: 256,
    tmpfsLimit: '128m',
    writablePaths: [],
    receipts: true,
    maxRequests: 100,
    maxRequestBytes: 65536,
    maxResponseBytes: 1024 * 1024,
    requestsPerSecond: 50,
    requestTimeoutMs: 5000,
  };
}

function makeBrowserConfig(overrides: Partial<EnclaveBrowserExecutorConfig> = {}): EnclaveBrowserExecutorConfig {
  return {
    enabled: true,
    image: `ghcr.io/example/browser@${digest}`,
    runtime: 'cloud-hypervisor',
    readinessTimeout: 30,
    memoryLimit: '2g',
    cpuLimit: '2',
    pidsLimit: 512,
    tmpfsLimit: '256m',
    shmLimit: '256m',
    writablePaths: [],
    receipts: true,
    redactHeaders: ['authorization', 'cookie', 'set-cookie', 'proxy-authorization', 'x-api-key', 'x-custom-secret'],
    maxRequests: 100,
    maxRequestBytes: 65536,
    maxResponseBytes: 1024 * 1024,
    requestsPerSecond: 50,
    requestTimeoutMs: 5000,
    ...overrides,
  };
}

function sendProxyRequest(
  proxyPort: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: options.method ?? 'GET',
      path: options.path,
      headers: options.headers,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function rawHttpExchange(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(payload);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}

describe('validatePinnedProxyTarget', () => {
  it('allows only the exact pinned 127.0.0.1:<port> origin', () => {
    expect(validatePinnedProxyTarget('http://127.0.0.1:8080/login?next=%2F', '127.0.0.1:8080', 8080))
      .toEqual({ path: '/login?next=%2F', pathname: '/login' });
    expect(validatePinnedProxyTarget('/status', '127.0.0.1:8080', 8080))
      .toEqual({ path: '/status', pathname: '/status' });
    expect(validatePinnedProxyTarget('ws://127.0.0.1:8080/ws', '127.0.0.1:8080', 8080, true))
      .toEqual({ path: '/ws', pathname: '/ws' });
    expect(validatePinnedProxyTarget('ws://127.0.0.1:8080/ws', '127.0.0.1:8080', 8080, false))
      .toBeUndefined();
  });

  it('rejects external hosts, metadata IPs, RFC1918, IPv6, wrong ports, userinfo, and host desync', () => {
    for (const [url, host] of [
      ['http://example.com/', 'example.com'],
      ['https://127.0.0.1:8080/', '127.0.0.1:8080'],
      ['http://169.254.169.254/latest/meta-data/', '169.254.169.254'],
      ['http://10.0.0.1:8080/', '10.0.0.1:8080'],
      ['http://[::1]:8080/', '[::1]:8080'],
      ['http://localhost:8080/', 'localhost:8080'],
      ['http://127.0.0.1:9999/', '127.0.0.1:9999'],
      ['http://user:pass@127.0.0.1:8080/', '127.0.0.1:8080'],
      ['http://127.0.0.1:8080@evil.com/', '127.0.0.1:8080'],
      ['http://127.0.0.1:8080/ok', 'evil.com'],
      ['file:///etc/passwd', '127.0.0.1:8080'],
      ['//evil.com/path', '127.0.0.1:8080'],
    ] as const) {
      expect(validatePinnedProxyTarget(url, host, 8080)).toBeUndefined();
    }
  });
});

describe('BrowserForwardProxy', () => {
  let targetServer: http.Server;
  let targetPort: number;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(join(tmpdir(), 'awf-browser-proxy-test-'));
    targetServer = http.createServer((req, res) => {
      if (req.url === '/hello') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': 'session=secret-cookie-value; HttpOnly',
        });
        res.end(JSON.stringify({ ok: true, authSeen: Boolean(req.headers.authorization) }));
        return;
      }
      if (req.url === '/app.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end('console.log("asset");');
        return;
      }
      if (req.url === '/redirect-evil') {
        res.writeHead(302, { location: 'https://evil.example.com/phish' });
        res.end();
        return;
      }
      if (req.url === '/redirect-local') {
        res.writeHead(302, { location: '/hello' });
        res.end();
        return;
      }
      if (req.url === '/large') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x'.repeat(2048));
        return;
      }
      if (req.url === '/echo' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          res.writeHead(201, { 'content-type': 'text/plain' });
          res.end(Buffer.concat(chunks));
        });
        return;
      }
      res.writeHead(404).end('not found');
    });
    targetServer.on('upgrade', (_req, socket) => {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n\r\n',
      );
      socket.once('data', (chunk) => {
        socket.write(Buffer.concat([Buffer.from('echo:'), chunk]));
        socket.end();
      });
    });
    await new Promise<void>(resolve => targetServer.listen(0, '127.0.0.1', () => resolve()));
    targetPort = (targetServer.address() as net.AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>(resolve => targetServer.close(() => resolve()));
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function connectTarget() {
    const stream = net.connect(targetPort, '127.0.0.1');
    const settled = new Promise<void>(resolve => stream.once('close', () => resolve()));
    return { stream, settled };
  }

  it('forwards pinned origin requests, signs Ed25519 receipts, and redacts sensitive headers in audit logs', async () => {
    const auditLogPath = join(tempDir, 'browser-http-audit.jsonl');
    const proxy = new BrowserForwardProxy({
      runId: 'run-abc',
      server: makeServerConfig(targetPort),
      browser: makeBrowserConfig(),
      connect: () => connectTarget(),
      auditLogPath,
    });
    const proxyPort = await proxy.listenTcp();

    try {
      proxy.setActiveActionId('act-1');
      const res = await sendProxyRequest(proxyPort, {
        path: `http://127.0.0.1:${targetPort}/hello`,
        headers: {
          Host: `127.0.0.1:${targetPort}`,
          Authorization: 'Bearer super-secret-token',
          Cookie: 'sid=top-secret',
          'X-Custom-Secret': 'hidden-val',
          'X-Public': 'visible',
        },
      });
      proxy.setActiveActionId(undefined);

      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true, authSeen: true });

      const receipts = proxy.getReceipts('act-1');
      expect(receipts).toHaveLength(1);
      expect(receipts[0].schema).toBe(HTTP_RECEIPT_SCHEMA);
      expect(receipts[0].path).toBe('/hello');
      expect(receipts[0].status).toBe(200);
      expect(receipts[0].actionId).toBe('act-1');
      expect(verifySignedHttpReceipt(receipts[0], proxy.publicKeyPem!)).toBe(true);
    } finally {
      await proxy.close();
    }

    const lines = (await fs.readFile(auditLogPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0].decision).toBe('allowed');
    expect(lines[0].actionId).toBe('act-1');
    expect(lines[0].requestHeaders.authorization).toBe('[REDACTED]');
    expect(lines[0].requestHeaders.cookie).toBe('[REDACTED]');
    expect(lines[0].requestHeaders['x-custom-secret']).toBe('[REDACTED]');
    expect(lines[0].requestHeaders['x-public']).toBe('visible');
    expect(lines[0].responseHeaders['set-cookie']).toBe('[REDACTED]');
    expect(JSON.stringify(lines[0])).not.toContain('super-secret-token');
    expect(JSON.stringify(lines[0])).not.toContain('secret-cookie-value');
  });

  it('denies CONNECT tunnels, off-origin requests, and off-origin redirects with 403', async () => {
    const auditLogPath = join(tempDir, 'browser-http-audit.jsonl');
    const proxy = new BrowserForwardProxy({
      runId: 'run-deny',
      server: makeServerConfig(targetPort),
      browser: makeBrowserConfig(),
      connect: () => connectTarget(),
      auditLogPath,
    });
    const proxyPort = await proxy.listenTcp();

    try {
      const connectResp = await rawHttpExchange(
        proxyPort,
        `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`,
      );
      expect(connectResp).toContain('HTTP/1.1 403 Forbidden');

      const externalResp = await sendProxyRequest(proxyPort, {
        path: 'http://169.254.169.254/latest/meta-data/',
        headers: { Host: '169.254.169.254' },
      });
      expect(externalResp.status).toBe(403);

      const evilRedirect = await sendProxyRequest(proxyPort, {
        path: `http://127.0.0.1:${targetPort}/redirect-evil`,
        headers: { Host: `127.0.0.1:${targetPort}` },
      });
      expect(evilRedirect.status).toBe(403);

      const localRedirect = await sendProxyRequest(proxyPort, {
        path: `http://127.0.0.1:${targetPort}/redirect-local`,
        headers: { Host: `127.0.0.1:${targetPort}` },
      });
      expect(localRedirect.status).toBe(302);
      expect(localRedirect.headers.location).toBe('/hello');
    } finally {
      await proxy.close();
    }

    const records = (await fs.readFile(auditLogPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    expect(records.map(r => r.denyReason)).toEqual([
      'connect_forbidden',
      'origin_denied',
      'off_origin_redirect',
      undefined,
    ]);
  });

  it('enforces maxRequests, separate maxStaticAssetRequests, maxRequestBytes, and maxResponseBytes', async () => {
    const proxy = new BrowserForwardProxy({
      runId: 'run-limits',
      server: makeServerConfig(targetPort),
      browser: makeBrowserConfig({
        maxRequests: 2,
        maxStaticAssetRequests: 1,
        maxRequestBytes: 16,
        maxResponseBytes: 1024,
      }),
      connect: () => connectTarget(),
    });
    const proxyPort = await proxy.listenTcp();

    try {
      // Static asset bucket (limit = 1)
      const asset1 = await sendProxyRequest(proxyPort, {
        path: `http://127.0.0.1:${targetPort}/app.js`,
        headers: { Host: `127.0.0.1:${targetPort}` },
      });
      expect(asset1.status).toBe(200);
      const asset2 = await sendProxyRequest(proxyPort, {
        path: `http://127.0.0.1:${targetPort}/app.js`,
        headers: { Host: `127.0.0.1:${targetPort}` },
      });
      expect(asset2.status).toBe(429);

      // Oversized request body (413) consumes 1 of 2 dynamic requests
      const tooBigReq = await sendProxyRequest(proxyPort, {
        method: 'POST',
        path: `http://127.0.0.1:${targetPort}/echo`,
        headers: { Host: `127.0.0.1:${targetPort}` },
        body: 'x'.repeat(64),
      });
      expect(tooBigReq.status).toBe(413);

      // Oversized response body (502) consumes 2 of 2 dynamic requests
      const tooBigResp = await sendProxyRequest(proxyPort, {
        path: `http://127.0.0.1:${targetPort}/large`,
        headers: { Host: `127.0.0.1:${targetPort}` },
      });
      expect(tooBigResp.status).toBe(502);

      // Dynamic quota now exhausted (429)
      const overQuota = await sendProxyRequest(proxyPort, {
        path: `http://127.0.0.1:${targetPort}/hello`,
        headers: { Host: `127.0.0.1:${targetPort}` },
      });
      expect(overQuota.status).toBe(429);
    } finally {
      await proxy.close();
    }
  });

  it('forwards pinned WebSocket upgrades and rejects off-origin upgrades', async () => {
    const proxy = new BrowserForwardProxy({
      runId: 'run-ws',
      server: makeServerConfig(targetPort),
      browser: makeBrowserConfig(),
      connect: () => connectTarget(),
    });
    const proxyPort = await proxy.listenTcp();

    try {
      const deniedWs = await rawHttpExchange(
        proxyPort,
        'GET ws://evil.com/ws HTTP/1.1\r\nHost: evil.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      );
      expect(deniedWs).toContain('HTTP/1.1 403 Forbidden');

      const allowedWs = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(proxyPort, '127.0.0.1', () => {
          socket.write(
            `GET ws://127.0.0.1:${targetPort}/ws HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${targetPort}\r\n` +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n\r\n',
          );
        });
        let received = '';
        let sentPayload = false;
        socket.on('data', (chunk: Buffer) => {
          received += chunk.toString('utf8');
          if (!sentPayload && received.includes('101 Switching Protocols')) {
            sentPayload = true;
            socket.write('ping');
          }
        });
        socket.on('end', () => resolve(received));
        socket.on('error', reject);
      });
      expect(allowedWs).toContain('101 Switching Protocols');
      expect(allowedWs).toContain('echo:ping');
      expect(proxy.getReceipts()).toHaveLength(1);
      expect(proxy.getReceipts()[0].status).toBe(101);
    } finally {
      await proxy.close();
    }
  });

  it('correlates BrowserControlBroker actions with signed proxy receipts via host-authoritative actionId', async () => {
    const proxy = new BrowserForwardProxy({
      runId: 'run-ctrl',
      server: makeServerConfig(targetPort),
      browser: makeBrowserConfig(),
      connect: () => connectTarget(),
    });
    const proxyPort = await proxy.listenTcp();

    const mockBrowserControl = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200).end('ok');
        return;
      }
      if (req.url === '/action' && req.method === 'POST') {
        void sendProxyRequest(proxyPort, {
          path: `http://127.0.0.1:${targetPort}/hello`,
          headers: { Host: `127.0.0.1:${targetPort}` },
        }).then((proxied) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ visitedStatus: proxied.status }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>(resolve => mockBrowserControl.listen(0, '127.0.0.1', () => resolve()));
    const controlPort = (mockBrowserControl.address() as net.AddressInfo).port;

    const broker = new BrowserControlBroker(
      makeBrowserConfig(),
      () => {
        const stream = net.connect(controlPort, '127.0.0.1');
        const settled = new Promise<void>(resolve => stream.once('close', () => resolve()));
        return { stream, settled };
      },
      proxy,
    );

    try {
      expect(await broker.healthy()).toBe(true);
      const outcome = await broker.execute({ type: 'goto', url: `http://127.0.0.1:${targetPort}/hello` });
      expect(outcome.status).toBe(200);
      expect(outcome.result).toEqual({ visitedStatus: 200 });
      expect(outcome.receipts).toHaveLength(1);
      expect(outcome.receipts[0].actionId).toBe(outcome.actionId);
      expect(verifySignedHttpReceipt(outcome.receipts[0], proxy.publicKeyPem!)).toBe(true);
    } finally {
      await new Promise<void>(resolve => mockBrowserControl.close(() => resolve()));
      await proxy.close();
    }
  });
});
