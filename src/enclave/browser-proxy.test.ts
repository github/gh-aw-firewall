import { promises as fs } from 'fs';
import { createHash, randomUUID } from 'crypto';
import * as http from 'http';
import * as net from 'net';
import { join } from 'path';
import { setAwfDockerBinary } from '../docker-host';
import type { EnclaveBrowserExecutorConfig, EnclaveServerExecutorConfig } from '../types/enclave-options';
import { BrowserControlBroker } from './browser-control-listener';
import { BrowserForwardProxy, validatePinnedProxyTarget } from './browser-proxy';
import { MAX_HEADERS } from './browser-proxy-policy';
import { HTTP_RECEIPT_SCHEMA, verifySignedHttpReceipt } from './http-receipt';
import { connect as connectDocker } from './server-http-listener';
import { connectServerVsock } from './server-vsock';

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
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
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
    expect(validatePinnedProxyTarget('http://127.0.0.1/a', '127.0.0.1', 80))
      .toEqual({ path: '/a', pathname: '/a' });
    expect(validatePinnedProxyTarget('/a', '127.0.0.1:80', 80))
      .toEqual({ path: '/a', pathname: '/a' });
    expect(validatePinnedProxyTarget('http://127.0.0.1:81/a', '127.0.0.1', 80)).toBeUndefined();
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
  let capturedHandshake = '';
  let capturedWebSocketData = '';

  beforeEach(async () => {
    tempDir = join(process.cwd(), `.awf-browser-proxy-test-${randomUUID()}`);
    await fs.mkdir(tempDir);
    capturedHandshake = '';
    capturedWebSocketData = '';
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
      if (req.url === '/slow') {
        setTimeout(() => res.writeHead(200).end('slow'), 100);
        return;
      }
      if (req.url === '/deadline') {
        setTimeout(() => res.writeHead(200).end('delayed'), 300);
        return;
      }
      if (req.url === '/head') {
        res.writeHead(200, { 'content-length': '123' }).end();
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
      if (req.url === '/receipt' && req.method === 'POST') {
        req.resume();
        req.on('end', () => {
          res.sendDate = false;
          res.writeHead(201, {
            'content-type': 'text/plain',
            'set-cookie': ['one=1', 'two=2'],
            connection: 'close',
            'content-length': '8',
          });
          res.end('response');
        });
        return;
      }
      res.writeHead(404).end('not found');
    });
    targetServer.on('upgrade', (req, socket, head) => {
      if (req.url === '/redirect-ws') {
        socket.end('HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      if (req.url === '/cap-request') {
        capturedHandshake = `GET ${req.url} HTTP/${req.httpVersion}\r\n`;
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          capturedHandshake += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
        }
        capturedHandshake += '\r\n';
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        socket.on('data', chunk => {
          capturedWebSocketData += chunk.toString();
          socket.write('ack');
        });
        socket.on('end', () => socket.destroy());
        return;
      }
      if (req.url === '/cap-response') {
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        socket.on('end', () => socket.destroy());
        socket.resume();
        setTimeout(() => { if (!socket.destroyed) socket.write('ok'); }, 30);
        setTimeout(() => { if (!socket.destroyed) socket.write('oversized'); }, 60);
        return;
      }
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n\r\n',
      );
      const echo = (chunk: Buffer) => {
        socket.write(Buffer.concat([Buffer.from('echo:'), chunk]));
        socket.end();
      };
      if (head.length) echo(head);
      else socket.once('data', echo);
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

  it('sends a positive whole-millisecond guest deadline before browser HTTP', async () => {
    const socketPath = `./browser-vsock-${randomUUID()}.sock`;
    let wire = '';
    const relay = net.createServer(peer => {
      peer.on('data', chunk => {
        wire += chunk;
        if (wire === 'CONNECT 5001\n') peer.write('OK 12345\n');
        if (wire.includes('\r\n\r\n')) {
          if (!/^CONNECT 5001\nAWF\/1 [1-9]\d*\n/.test(wire)) peer.end();
          else peer.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
        }
      });
    });
    await new Promise<void>(resolve => relay.listen(socketPath, resolve));
    const proxy = new BrowserForwardProxy({
      runId: 'vsock', server: makeServerConfig(targetPort), browser: makeBrowserConfig(),
      connect: ms => connectServerVsock(socketPath, ms),
    });
    try {
      const port = await proxy.listenTcp();
      const response = await sendProxyRequest(port, { path: '/', headers: { Host: `127.0.0.1:${targetPort}` } });
      expect(response).toMatchObject({ status: 200, body: 'ok' });
      expect(wire).toMatch(/^CONNECT 5001\nAWF\/1 [1-9]\d*\nGET \/ HTTP\/1.1\r\n/);
      expect(Number(wire.split('\n')[1].split(' ')[1])).toBeLessThanOrEqual(5000);
      expect(proxy.getReceipts()).toMatchObject([{ status: 200, path: '/' }]);
    } finally {
      await proxy.close();
      await new Promise<void>(resolve => relay.close(() => resolve()));
    }
  });

  it('keeps the exchange in connect until vsock readiness, then marks transport', async () => {
    const socketPath = join(tempDir, `browser-vsock-${randomUUID()}.sock`);
    let wire = '';
    let peer: net.Socket | undefined;
    let connectReceived!: () => void;
    let requestReceived!: () => void;
    const connected = new Promise<void>(resolve => { connectReceived = resolve; });
    const requestStarted = new Promise<void>(resolve => { requestReceived = resolve; });
    const relay = net.createServer(socket => {
      peer = socket;
      socket.on('data', chunk => {
        wire += chunk.toString();
        if (wire.includes('CONNECT 5001\n')) connectReceived();
        if (wire.includes('GET / HTTP/1.1\r\n')) requestReceived();
      });
    });
    await new Promise<void>(resolve => relay.listen(socketPath, resolve));
    const proxy = new BrowserForwardProxy({
      runId: 'vsock-readiness', server: makeServerConfig(targetPort), browser: makeBrowserConfig(),
      connect: ms => connectServerVsock(socketPath, ms),
    });
    try {
      const port = await proxy.listenTcp();
      proxy.setActiveActionId('act');
      const response = sendProxyRequest(port, { path: '/', headers: { Host: `127.0.0.1:${targetPort}` } });
      await connected;
      expect(proxy.getActiveAction()).toMatchObject({
        serverResponses: 0, pending: 1, pendingStage: 'connect',
      });
      peer!.write('OK 12345\n');
      await requestStarted;
      expect(wire).toMatch(/^CONNECT 5001\nAWF\/1 [1-9]\d*\nGET \/ HTTP\/1\.1\r\n/);
      expect(proxy.getActiveAction()).toMatchObject({ pending: 1, pendingStage: 'transport' });
      peer!.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
      expect(await response).toMatchObject({ status: 200, body: 'ok' });
      await proxy.settleAction('act', 1000);
    } finally {
      peer?.destroy();
      await proxy.close();
      await new Promise<void>(resolve => relay.close(() => resolve()));
      await fs.rm(socketPath, { force: true });
    }
  });

  it('counts an upstream response as soon as its headers arrive', async () => {
    let releaseSettlement!: () => void;
    const proxy = new BrowserForwardProxy({
      runId: 'headers-count', server: makeServerConfig(targetPort),
      browser: makeBrowserConfig({ requestTimeoutMs: 1000 }),
      connect: () => ({
        ...connectTarget(),
        settled: new Promise<void>(resolve => { releaseSettlement = resolve; }),
      }),
    });
    const port = await proxy.listenTcp();
    try {
      proxy.setActiveActionId('act');
      let responseSettled = false;
      const responsePending = sendProxyRequest(port, {
        path: '/hello', headers: { Host: `127.0.0.1:${targetPort}` },
      }).then(response => {
        responseSettled = true;
        return response;
      });
      await new Promise<void>((resolve, reject) => {
        let finished = false;
        const deadline = setTimeout(() => {
          finished = true;
          reject(new Error('Upstream response headers were not counted'));
        }, 500);
        const poll = (): void => {
          if (finished) return;
          const action = proxy.getActiveAction();
          if (action?.serverResponses === 1 && action.pendingStage === 'relay_settlement') {
            finished = true;
            clearTimeout(deadline);
            resolve();
          } else {
            setTimeout(poll, 5);
          }
        };
        poll();
      });
      expect(responseSettled).toBe(false);
      expect(proxy.getActionDiagnostics().httpAuditRecords).toBe(0);
      releaseSettlement();
      const response = await responsePending;
      expect(response.status).toBe(200);
      await proxy.settleAction('act', 1000);
      expect(proxy.getActionDiagnostics()).toMatchObject({
        serverResponses: 1, httpAuditRecords: 1,
      });
    } finally {
      releaseSettlement?.();
      await proxy.close();
    }
  });

  it.each(['missing', 'invalid', 'transport'] as const)(
    'classifies %s vsock failures at the correct stage', async failure => {
      const socketPath = `./browser-vsock-${randomUUID()}.sock`;
      const auditLogPath = join(tempDir, 'vsock-audit.jsonl');
      const relay = net.createServer(peer => {
        peer.on('data', chunk => {
          if (chunk.toString().startsWith('CONNECT ')) {
            if (failure === 'invalid') peer.end('ERR\n');
            else peer.write('OK 123\n');
          } else if (failure === 'transport') peer.end();
        });
      });
      if (failure !== 'missing') await new Promise<void>(resolve => relay.listen(socketPath, resolve));
      const proxy = new BrowserForwardProxy({
        runId: 'vsock-failure', server: makeServerConfig(targetPort), browser: makeBrowserConfig(),
        connect: ms => connectServerVsock(socketPath, ms), auditLogPath,
      });
      try {
        const port = await proxy.listenTcp();
        proxy.setActiveActionId('act');
        expect((await sendProxyRequest(port, { path: '/', headers: { Host: `127.0.0.1:${targetPort}` } })).status).toBe(502);
        await proxy.settleAction('act', 1000);
        expect(proxy.getSummary('act').firstActionError).toMatchObject({
          status: 502, denyReason: 'upstream_failed', failureStage: failure === 'transport' ? 'transport' : 'connect',
        });
        expect(proxy.getReceipts('act')).toEqual([]);
      } finally {
        await proxy.close();
        if (relay.listening) await new Promise<void>(resolve => relay.close(() => resolve()));
      }
      expect(JSON.parse(await fs.readFile(auditLogPath, 'utf8')).failureStage)
        .toBe(failure === 'transport' ? 'transport' : 'connect');
    },
  );

  it('classifies a failed Docker spawn as a connect failure', async () => {
    const proxy = new BrowserForwardProxy({
      runId: 'docker-failure', server: makeServerConfig(targetPort), browser: makeBrowserConfig(),
      connect: ms => connectDocker('server', targetPort, ms, { endpoint: 'unix:///var/run/docker.sock' }),
    });
    setAwfDockerBinary(join(tempDir, 'missing-docker'));
    try {
      const port = await proxy.listenTcp();
      proxy.setActiveActionId('act');
      expect((await sendProxyRequest(port, { path: '/', headers: { Host: `127.0.0.1:${targetPort}` } })).status).toBe(502);
      await proxy.settleAction('act', 1000);
      expect(proxy.getSummary('act').firstActionError).toMatchObject({
        status: 502, denyReason: 'upstream_failed', failureStage: 'connect',
      });
      expect(proxy.getReceipts('act')).toEqual([]);
    } finally {
      setAwfDockerBinary(undefined);
      await proxy.close();
    }
  });

  it('includes denied WebSocket connector failures in the action summary', async () => {
    const auditLogPath = join(tempDir, 'ws-failure.jsonl');
    const proxy = new BrowserForwardProxy({
      runId: 'ws-failure', server: makeServerConfig(targetPort), browser: makeBrowserConfig(),
      connect: () => { throw new Error('connector failed'); }, auditLogPath,
    });
    try {
      const port = await proxy.listenTcp();
      proxy.setActiveActionId('act');
      const request = `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`;
      const denied = request.replace(`Host: 127.0.0.1:${targetPort}`, 'Host: example.org');
      expect(await rawHttpExchange(port, denied)).toContain('403 Forbidden');
      expect(proxy.getSummary('act').firstActionError).toBeUndefined();
      expect(await rawHttpExchange(port, request)).toContain('502 Bad Gateway');
      expect(await rawHttpExchange(port, request)).toContain('502 Bad Gateway');
      await proxy.settleAction('act', 1000);
      expect(proxy.getSummary('act').firstActionError).toMatchObject({ status: 502, denyReason: 'upstream_failed' });
      expect(proxy.getReceipts('act')).toEqual([]);
      proxy.setActiveActionId('next');
      expect(proxy.getSummary('next').firstActionError).toBeUndefined();
    } finally { await proxy.close(); }
    const records = (await fs.readFile(auditLogPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(records[1]).toMatchObject({
      actionId: 'act', decision: 'denied', status: 502, denyReason: 'upstream_failed',
    });
  });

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

  it('hashes filtered request headers and raw response headers with both bodies', async () => {
    const proxy = new BrowserForwardProxy({
      runId: 'digest', server: makeServerConfig(targetPort), browser: makeBrowserConfig(),
      connect: () => connectTarget(),
    });
    const port = await proxy.listenTcp();
    try {
      const response = await sendProxyRequest(port, {
        method: 'POST', path: '/receipt', body: 'request',
        headers: {
          Host: `127.0.0.1:${targetPort}`, 'X-Trace': 'value',
          'Proxy-Authorization': 'discard', Connection: 'close',
          'Content-Type': 'text/plain', 'Content-Length': '7',
        },
      });
      expect(response).toMatchObject({ status: 201, body: 'response' });
      const [receipt] = proxy.getReceipts();
      const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
      expect(receipt.requestSha256).toBe(hash(JSON.stringify({
        method: 'POST', path: '/receipt',
        headers: { 'x-trace': 'value', 'content-type': 'text/plain', host: `127.0.0.1:${targetPort}` },
        bodySha256: hash('request'),
      })));
      expect(receipt.responseSha256).toBe(hash(JSON.stringify({
        status: 201,
        headers: {
          'content-type': 'text/plain', 'set-cookie': 'one=1, two=2',
          connection: 'close', 'content-length': '8',
        },
        bodySha256: hash('response'),
      })));
      expect(verifySignedHttpReceipt(receipt, proxy.publicKeyPem!)).toBe(true);
    } finally { await proxy.close(); }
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
      expect(proxy.getReceipts().find(receipt => receipt.path === '/redirect-evil')?.status).toBe(302);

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
    expect(records[2].upstreamStatus).toBe(302);
    expect(records[2].receipt.status).toBe(302);
  });

  it('preserves HEAD representation lengths and denies upgrade redirects with signed evidence', async () => {
    const auditLogPath = join(tempDir, 'audit.jsonl');
    const proxy = new BrowserForwardProxy({
      runId: 'redirect', server: makeServerConfig(targetPort), browser: makeBrowserConfig(),
      connect: () => connectTarget(), auditLogPath,
    });
    const proxyPort = await proxy.listenTcp();
    try {
      const response = await sendProxyRequest(proxyPort, {
        method: 'HEAD', path: '/head', headers: { Host: `127.0.0.1:${targetPort}` },
      });
      expect(response.headers['content-length']).toBe('123');
      const redirect = await rawHttpExchange(proxyPort,
        `GET /redirect-ws HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
      expect(redirect).toContain('403 Forbidden');
      expect(redirect).not.toContain('evil.example');
      expect(proxy.getReceipts().find(r => r.path === '/redirect-ws')?.status).toBe(302);
    } finally { await proxy.close(); }
    const records = (await fs.readFile(auditLogPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    expect(records[1]).toMatchObject({ status: 403, upstreamStatus: 302, denyReason: 'off_origin_redirect' });
  });

  it.each([
    ['invalid_method', 403, 'Method TRACE is not allowed', { method: 'TRACE' }, {}],
    ['origin_denied', 403, 'Target origin denied by browser enclave policy', { Host: 'example.org' }, {}],
    ['quota_exhausted', 429, 'Browser enclave request limit exceeded', {}, { maxRequests: 0 }],
    ['rate_limited', 429, 'Browser enclave request limit exceeded', {}, { requestsPerSecond: 0 }],
    ['origin_denied', 403, 'Request headers exceed browser enclave policy limits', { excessHeaders: true }, {}],
    ['request_too_large', 413, 'Request body exceeds browser enclave max_request_bytes', {}, { maxRequestBytes: 1 }],
    ['response_too_large', 502, 'Target server response exceeded max_response_bytes', {}, { maxResponseBytes: 1 }],
    ['upstream_failed', 502, 'Target server request failed', {}, {}],
  ] as const)('audits %s (%i): %s', async (denyReason, status, message, request, limits) => {
    const auditLogPath = join(tempDir, 'audit.jsonl');
    const connect = jest.fn(() => {
      if (denyReason === 'upstream_failed') throw new Error('relay unavailable');
      return connectTarget();
    });
    const proxy = new BrowserForwardProxy({
      runId: 'deny', server: makeServerConfig(targetPort), browser: makeBrowserConfig(limits),
      connect, auditLogPath,
    });
    const port = await proxy.listenTcp();
    proxy.setActiveActionId('act');
    try {
      const response = await sendProxyRequest(port, {
        method: 'method' in request ? request.method : 'POST', path: '/echo', body: 'abc',
        headers: {
          Host: 'Host' in request ? request.Host : `127.0.0.1:${targetPort}`,
          ...('excessHeaders' in request
            ? Object.fromEntries(Array.from({ length: MAX_HEADERS + 1 }, (_, i) => [`x-${i}`, 'a'])) : {}),
        },
      });
      expect(response).toMatchObject({ status, body: message });
    } finally { await proxy.close(); }
    expect(connect).toHaveBeenCalledTimes(status === 502 ? 1 : 0);
    expect(proxy.getReceipts()).toEqual([]);
    const record = JSON.parse(await fs.readFile(auditLogPath, 'utf8'));
    expect(record).toMatchObject({
      actionId: 'act', decision: status === 502 ? 'error' : 'denied', denyReason, status,
      requestBytes: status === 502 ? 3 : 0, responseBytes: Buffer.byteLength(message),
    });
    expect(record.path).toBe('method' in request || 'Host' in request ? undefined : '/echo');
    if (denyReason === 'upstream_failed') {
      expect(record.failureStage).toBe('connect');
      expect(JSON.stringify(record)).not.toContain('relay unavailable');
    }
    expect(record.receipt).toBeUndefined();
  });

  it('audits an aborted upload before any upstream connection', async () => {
    const auditLogPath = join(tempDir, 'audit.jsonl');
    const connect = jest.fn(connectTarget);
    const proxy = new BrowserForwardProxy({
      runId: 'abort', server: makeServerConfig(targetPort), browser: makeBrowserConfig(), connect, auditLogPath,
    });
    const port = await proxy.listenTcp();
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => {
          socket.end(`POST /echo HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nContent-Length: 10\r\n\r\nx`);
        });
        socket.resume().on('error', reject).on('close', () => resolve());
      });
    } finally { await proxy.close(); }
    expect(connect).not.toHaveBeenCalled();
    expect(JSON.parse(await fs.readFile(auditLogPath, 'utf8'))).toMatchObject({
      decision: 'denied', denyReason: 'origin_denied', status: 400, requestBytes: 0,
      responseBytes: Buffer.byteLength('Failed to read request body'),
    });
    expect(proxy.getReceipts()).toEqual([]);
  });

  it('times out stalled uploads without contacting the target', async () => {
    const auditLogPath = join(tempDir, 'audit.jsonl');
    let connected = false;
    const proxy = new BrowserForwardProxy({
      runId: 'upload', server: makeServerConfig(targetPort), auditLogPath,
      browser: makeBrowserConfig({ requestTimeoutMs: 50 }),
      connect: () => { connected = true; return connectTarget(); },
    });

    const port = await proxy.listenTcp();
    try {
      const response = await rawHttpExchange(port,
        `POST /echo HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nContent-Length: 10\r\n\r\nx`);
      expect(response).toContain('504');
      expect(response).toContain('Request upload timed out');
      expect(connected).toBe(false);
    } finally { await proxy.close(); }
    expect(proxy.getReceipts()).toEqual([]);
    expect(JSON.parse(await fs.readFile(auditLogPath, 'utf8'))).toMatchObject({
      decision: 'error', denyReason: 'timeout', status: 504, requestBytes: 0, failureStage: 'request_upload',
    });
  });

  it('uses the original request deadline while waiting for relay settlement', async () => {
    const auditLogPath = join(tempDir, 'audit.jsonl');
    const proxy = new BrowserForwardProxy({
      runId: 'settlement-deadline', server: makeServerConfig(targetPort), auditLogPath,
      browser: makeBrowserConfig({ requestTimeoutMs: 500 }),
      connect: () => ({
        stream: net.connect(targetPort, '127.0.0.1'),
        settled: new Promise<void>(resolve => setTimeout(resolve, 650)),
      }),
    });
    const port = await proxy.listenTcp();
    try {
      const response = await sendProxyRequest(port, {
        path: '/deadline', headers: { Host: `127.0.0.1:${targetPort}` },
      });
      expect(response.status).toBe(504);
      expect(response.body).toBe('Target server request timed out');
      expect(proxy.getReceipts()).toHaveLength(0);
    } finally { await proxy.close(); }
    expect(JSON.parse(await fs.readFile(auditLogPath, 'utf8'))).toMatchObject({
      decision: 'error', denyReason: 'timeout', status: 504, requestBytes: 0, failureStage: 'relay_settlement',
    });
  });

  it('rejects a complete response when relay settlement fails', async () => {
    const auditLogPath = join(tempDir, 'relay-failure.jsonl');
    let rejectSettlement!: (error: Error) => void;
    let responseReceived!: () => void;
    const received = new Promise<void>(resolve => { responseReceived = resolve; });
    const proxy = new BrowserForwardProxy({
      runId: 'relay-failure', server: makeServerConfig(targetPort), browser: makeBrowserConfig(), auditLogPath,
      connect: () => {
        const stream = net.connect(targetPort, '127.0.0.1');
        stream.once('close', responseReceived);
        return { stream, settled: new Promise<void>((_resolve, reject) => { rejectSettlement = reject; }) };
      },
    });
    const port = await proxy.listenTcp();
    try {
      const pending = sendProxyRequest(port, { path: '/hello', headers: { Host: `127.0.0.1:${targetPort}` } });
      await received;
      rejectSettlement(new Error('relay failed'));
      expect(await pending).toMatchObject({ status: 502, body: 'Target server request failed' });
      expect(proxy.getReceipts()).toEqual([]);
    } finally { await proxy.close(); }
    expect(JSON.parse(await fs.readFile(auditLogPath, 'utf8'))).toMatchObject({
      decision: 'error', denyReason: 'upstream_failed', status: 502, failureStage: 'relay_settlement',
    });
  });

  it.each(['forwarding', 'relay settlement'])('cancels exchanges during %s without late receipts', async phase => {
    let upstream!: net.Socket;
    let releaseSettlement!: () => void;
    let connected!: () => void;
    let connections = 0;
    const started = new Promise<void>(resolve => { connected = resolve; });
    const proxy = new BrowserForwardProxy({
      runId: 'cancel', server: makeServerConfig(targetPort), browser: makeBrowserConfig(),
      connect: () => {
        if (connections++ > 0) return connectTarget();
        const stream = net.connect(targetPort, '127.0.0.1');
        upstream = stream;
        if (phase === 'forwarding') targetServer.once('request', connected);
        else stream.once('close', connected);
        return { stream, settled: new Promise<void>(resolve => { releaseSettlement = resolve; }) };
      },
    });
    const port = await proxy.listenTcp();
    try {
      proxy.setActiveActionId('cancelled');
      const pending = sendProxyRequest(port, {
        path: phase === 'forwarding' ? '/slow' : '/hello', headers: { Host: `127.0.0.1:${targetPort}` },
      }).catch(() => undefined);
      await started;
      await expect(proxy.settleAction('cancelled', 30)).rejects.toThrow('settlement timed out');
      expect(proxy.getActionDiagnostics()).toMatchObject({
        proxyReached: true, httpAuditRecords: 0,
        settlementFailure: { stage: 'action_settlement', pending: 1,
          pendingStage: phase === 'forwarding' ? 'transport' : 'relay_settlement' },
      });
      expect(upstream.destroyed).toBe(true);
      proxy.setActiveActionId('next');
      expect(proxy.getActionDiagnostics()).toMatchObject({ proxyReached: false, settlementFailure: undefined });
      releaseSettlement();
      await pending;
      const next = await sendProxyRequest(port, { path: '/hello', headers: { Host: `127.0.0.1:${targetPort}` } });
      expect(next.status).toBe(200);
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(proxy.getReceipts('cancelled')).toEqual([]);
      expect(proxy.getReceipts('next')).toHaveLength(1);
    } finally {
      releaseSettlement?.();
      await proxy.close();
    }
  });

  it('cancels a WebSocket upstream without signing after action settlement times out', async () => {
    let upstream!: net.Socket;
    const proxy = new BrowserForwardProxy({
      runId: 'cancel-websocket', server: makeServerConfig(targetPort), browser: makeBrowserConfig(),
      connect: () => {
        const connection = connectTarget();
        upstream = connection.stream;
        return connection;
      },
    });
    const port = await proxy.listenTcp();
    const socket = net.connect(port, '127.0.0.1');
    try {
      proxy.setActiveActionId('cancelled');
      const handshake = new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.once('data', () => resolve());
      });
      socket.write(`GET /cap-request HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
      await handshake;
      await expect(proxy.settleAction('cancelled', 30)).rejects.toThrow('settlement timed out');
      expect(proxy.getActionDiagnostics().settlementFailure?.pendingStage).toBe('websocket');
      expect(upstream.destroyed).toBe(true);
      if (!upstream.closed) await new Promise<void>(resolve => upstream.once('close', () => resolve()));
      expect(proxy.getReceipts('cancelled')).toEqual([]);
    } finally {
      socket.destroy();
      await proxy.close();
    }
  });

  it('fails startup when the audit log cannot be opened', async () => {
    const proxy = new BrowserForwardProxy({
      runId: 'audit', server: makeServerConfig(targetPort), browser: makeBrowserConfig(),
      connect: () => connectTarget(), auditLogPath: join(tempDir, 'missing', 'audit.jsonl'),
    });
    try {
      await expect(proxy.listenTcp()).rejects.toThrow();
    } finally { await proxy.close(); }
  });

  it('waits for admitted action exchanges and bounds settlement', async () => {
    const proxy = new BrowserForwardProxy({
      runId: 'settle', server: makeServerConfig(targetPort), browser: makeBrowserConfig(),
      connect: () => connectTarget(),
    });
    const port = await proxy.listenTcp();
    try {
      proxy.setActiveActionId('pending');
      const pending = sendProxyRequest(port, { path: '/slow', headers: { Host: `127.0.0.1:${targetPort}` } });
      await new Promise(resolve => setTimeout(resolve, 30));
      await proxy.settleAction('pending', 500);
      await pending;
      expect(proxy.getReceipts('pending')).toHaveLength(1);
      proxy.setActiveActionId('stalled');
      const socket = net.connect(port, '127.0.0.1');
      await new Promise<void>(resolve => socket.once('connect', resolve));
      socket.write(`POST /echo HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nContent-Length: 10\r\n\r\nx`);
      await new Promise(resolve => setTimeout(resolve, 30));
      await expect(proxy.settleAction('stalled', 30)).rejects.toThrow('settlement timed out');
      expect(proxy.getActionDiagnostics().settlementFailure?.pendingStage).toBe('request_upload');
      socket.destroy();
    } finally { await proxy.close(); }
  });

  it('correlates and waits for requests admitted during action settlement', async () => {
    const proxy = new BrowserForwardProxy({
      runId: 'settle-late', server: makeServerConfig(targetPort), browser: makeBrowserConfig(),
      connect: () => connectTarget(), auditLogPath: join(tempDir, 'settle-audit.jsonl'),
    });
    const port = await proxy.listenTcp();
    try {
      proxy.setActiveActionId('action');
      const started = new Promise<void>(resolve => targetServer.once('request', () => resolve()));
      const first = sendProxyRequest(port, { path: '/slow', headers: { Host: `127.0.0.1:${targetPort}` } });
      await started;
      let settled = false;
      const settlement = proxy.settleAction('action', 1000).then(() => { settled = true; });
      await new Promise(resolve => setTimeout(resolve, 30));
      const second = sendProxyRequest(port, { path: '/slow', headers: { Host: `127.0.0.1:${targetPort}` } });
      await first;
      expect(settled).toBe(false);
      await second;
      await settlement;
      expect(proxy.getReceipts('action')).toHaveLength(2);
      await sendProxyRequest(port, { path: '/hello', headers: { Host: `127.0.0.1:${targetPort}` } });
      expect(proxy.getReceipts().find(r => r.path === '/hello')?.actionId).toBeUndefined();
    } finally { await proxy.close(); }
  });

  it('preserves a control error when bounded settlement also fails', async () => {
    const proxy = new BrowserForwardProxy({
      runId: 'settle-error', server: makeServerConfig(targetPort),
      browser: makeBrowserConfig({ requestTimeoutMs: 1000 }), connect: () => connectTarget(),
    });
    const port = await proxy.listenTcp();
    const control = http.createServer((req) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write(
        `POST /echo HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nContent-Length: 100\r\n\r\nx`,
      ));
      socket.on('error', () => undefined);
      const timeout = setTimeout(() => { clearInterval(poll); req.socket.destroy(); }, 500);
      const poll = setInterval(() => {
        if (proxy.getSummary().totalRequests) {
          clearInterval(poll);
          clearTimeout(timeout);
          req.socket.destroy();
        }
      }, 5);
    });
    await new Promise<void>(resolve => control.listen(0, '127.0.0.1', resolve));
    const controlPort = (control.address() as net.AddressInfo).port;
    const events: object[] = [];
    const broker = new BrowserControlBroker(makeBrowserConfig({ requestTimeoutMs: 80 }), () => {
      const stream = net.connect(controlPort, '127.0.0.1');
      return { stream, settled: new Promise<void>(resolve => stream.once('close', resolve)) };
    }, proxy, event => events.push(event));
    const settleAction = proxy.settleAction.bind(proxy);
    let settlementFailure: unknown;
    proxy.settleAction = async (actionId, timeoutMs) => {
      try {
        await settleAction(actionId, timeoutMs);
      } catch (error) {
        settlementFailure = error;
        throw error;
      }
    };
    try {
      await expect(broker.execute({})).rejects.toThrow('Browser control request failed');
      const { actionId } = events[0] as { actionId: string };
      expect(events).toMatchObject([
        { actionId, stage: 'admission' },
        { actionId, stage: 'runner_transport', reason: 'request_failed' },
        { actionId, stage: 'runner_transport', reason: 'request_failed', proxyReached: true,
          settlementFailure: { stage: 'action_settlement', pendingStage: 'request_upload' } },
      ]);
      expect(JSON.stringify(events)).not.toContain('/echo');
      expect(settlementFailure).toBeInstanceOf(Error);
      expect((settlementFailure as Error).message).toContain('settlement timed out');
      await sendProxyRequest(port, { path: '/hello', headers: { Host: `127.0.0.1:${targetPort}` } });
      expect(proxy.getReceipts().find(r => r.path === '/hello')?.actionId).toBeUndefined();
    } finally {
      await new Promise<void>(resolve => control.close(() => resolve()));
      await proxy.close();
    }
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

  it('meters buffered WebSocket data and finalizes distinct handshake receipts', async () => {
    const auditLogPath = join(tempDir, 'ws-audit.jsonl');
    const proxy = new BrowserForwardProxy({
      runId: 'ws-meter', server: makeServerConfig(targetPort),
      browser: makeBrowserConfig({ maxRequestBytes: 4, maxResponseBytes: 100 }),
      connect: () => connectTarget(), auditLogPath,
    });
    const port = await proxy.listenTcp();
    const request = (key: string, payload: string) => rawHttpExchange(port,
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\n\r\n${payload}`);
    try {
      expect(await request('first', 'ping')).toContain('echo:ping');
      expect(await request('second', 'ping')).toContain('echo:ping');
      expect(proxy.getReceipts()).toHaveLength(2);
      expect(proxy.getReceipts()[0].requestSha256).not.toBe(proxy.getReceipts()[1].requestSha256);
      await request('third', 'oversized');
    } finally { await proxy.close(); }
    const records = (await fs.readFile(auditLogPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    expect(records[0]).toMatchObject({ requestBytes: 4, responseBytes: 9, decision: 'allowed' });
    expect(records[2]).toMatchObject({ requestBytes: 0, denyReason: 'request_too_large' });
  });

  it('hashes only forwarded WebSocket request bytes when a later chunk exceeds the cap', async () => {
    const auditLogPath = join(tempDir, 'request-cap.jsonl');
    const proxy = new BrowserForwardProxy({
      runId: 'ws-request', server: makeServerConfig(targetPort),
      browser: makeBrowserConfig({ maxRequestBytes: 4 }),
      connect: () => connectTarget(), auditLogPath,
    });
    const port = await proxy.listenTcp();
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => socket.write(
          `GET /cap-request HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
        ));
        let received = '';
        let sentFirst = false;
        let sentExcess = false;
        socket.on('data', chunk => {
          received += chunk.toString();
          if (!sentFirst && received.includes('\r\n\r\n')) {
            sentFirst = true;
            socket.write('ok');
          }
          if (!sentExcess && received.includes('ack')) {
            sentExcess = true;
            socket.write('oversized');
          }
        });
        socket.on('close', () => resolve());
        socket.on('error', reject);
      });
    } finally { await proxy.close(); }
    const record = JSON.parse((await fs.readFile(auditLogPath, 'utf8')).trim());
    expect(capturedWebSocketData).toBe('ok');
    expect(record).toMatchObject({ requestBytes: 2, denyReason: 'request_too_large' });
    expect(record.receipt.requestSha256)
      .toBe(createHash('sha256').update(capturedHandshake + capturedWebSocketData).digest('hex'));
  });

  it('hashes only forwarded WebSocket response bytes when a later chunk exceeds the cap', async () => {
    const auditLogPath = join(tempDir, 'response-cap.jsonl');
    const proxy = new BrowserForwardProxy({
      runId: 'ws-response', server: makeServerConfig(targetPort),
      browser: makeBrowserConfig({ maxResponseBytes: 4 }),
      connect: () => connectTarget(), auditLogPath,
    });
    const port = await proxy.listenTcp();
    try {
      await rawHttpExchange(port,
        `GET /cap-response HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
    } finally { await proxy.close(); }
    const record = JSON.parse((await fs.readFile(auditLogPath, 'utf8')).trim());
    expect(record).toMatchObject({ responseBytes: 2, denyReason: 'response_too_large' });
    expect(record.receipt.status).toBe(101);
    expect(record.receipt.responseSha256).toBe(createHash('sha256').update(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nok',
    ).digest('hex'));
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
