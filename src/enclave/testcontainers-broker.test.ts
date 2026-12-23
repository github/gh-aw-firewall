import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import { validateEnclavesConfig } from './preflight';
import { TestcontainersPortProxy } from './testcontainers-port-proxy';
import {
  isImageAllowed,
  parseImageReference,
  TESTCONTAINERS_ENCLAVE_LABEL,
  TESTCONTAINERS_RUN_LABEL,
  TestcontainersBroker,
} from './testcontainers-broker';
import type { EnclaveTestcontainersConfig } from '../types/enclave-options';
import type { WrapperConfig } from '../types';

function makeTcConfig(overrides: Partial<EnclaveTestcontainersConfig> = {}): EnclaveTestcontainersConfig {
  return {
    enabled: true,
    runtime: 'docker',
    builds: false,
    allowedRegistries: ['docker.io', 'ghcr.io'],
    network: 'internal',
    ryuk: 'scoped-broker',
    workspaceMounts: 'readonly',
    timeout: 600,
    receipts: false,
    maxContainers: 2,
    maxTotalContainers: 4,
    memoryLimit: '512m',
    totalMemoryLimit: '1g',
    cpuLimit: '1',
    pidsLimit: 128,
    tmpfsLimit: '64m',
    maxPorts: 8,
    pullTimeout: 60,
    ...overrides,
  };
}

function requestUnix(
  socketPath: string,
  method: string,
  reqPath: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const payload = Buffer.isBuffer(body) ? body : body !== undefined ? JSON.stringify(body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath,
      method,
      path: reqPath,
      headers: payload !== undefined
        ? { 'content-type': Buffer.isBuffer(body) ? 'application/x-tar' : 'application/json', 'content-length': Buffer.byteLength(payload) }
        : {},
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data: any = raw;
        try {
          data = raw ? JSON.parse(raw) : undefined;
        } catch {
          // keep raw
        }
        resolve({ status: res.statusCode ?? 0, data });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe('enclaves[].testcontainers schema, parser & preflight', () => {
  it('normalizes defaults and passes preflight validation for docker primary', () => {
    const parsed = normalizeEnclavesConfig([{ testcontainers: {} }], { primaryRuntime: 'docker' });
    expect(parsed?.enabled).toBe(true);
    expect(parsed?.testcontainers).toMatchObject({
      enabled: true,
      runtime: 'docker',
      network: 'internal',
      ryuk: 'scoped-broker',
      workspaceMounts: 'readonly',
      maxContainers: 8,
    });
    const errors = validateEnclavesConfig({
      allowedDomains: ['docker.io'],
      agentCommand: 'go test ./...',
      workDir: '/tmp/awf-tc-test',
      enclaves: parsed,
    } as WrapperConfig);
    expect(errors).toEqual([]);
  });

  it.each(['docker', 'cloud-hypervisor'] as const)('fails closed when builds are requested on %s', (runtime) => {
    const enclaves = normalizeEnclavesConfig([{ testcontainers: { runtime, builds: true } }]);
    expect(enclaves?.testcontainers?.builds).toBe(true);
    const errors = validateEnclavesConfig({ enclaves, workDir: '/tmp/awf-tc-test' } as WrapperConfig);
    expect(errors).toContainEqual(expect.stringMatching(/testcontainers\.builds.*isolate build cache/));
  });

  it('rejects testcontainers combined with enableDind or another enclave entry', () => {
    expect(() => normalizeEnclavesConfig([
      { testcontainers: {} },
      { script: {}, repos: [{ repo: 'org/repo', sensitivity: 'internal' }] },
    ])).toThrow(/only enclave entry/);

    const parsed = normalizeEnclavesConfig([{ testcontainers: {} }]);
    const errors = validateEnclavesConfig({
      allowedDomains: ['docker.io'],
      agentCommand: 'go test ./...',
      workDir: '/tmp/awf-tc-test',
      enableDind: true,
      enclaves: parsed,
    } as WrapperConfig);
    expect(errors.some((e) => e.includes('enableDind'))).toBe(true);
  });
});

describe('image reference & allowlist matching', () => {
  it('normalizes implicit docker hub images and enforces allowed_registries / allowed_images', () => {
    expect(parseImageReference('postgres:16-alpine')).toEqual({
      registry: 'docker.io',
      repo: 'library/postgres',
      full: 'docker.io/library/postgres:16-alpine',
    });
    const tc = makeTcConfig();
    expect(isImageAllowed('postgres:16-alpine', tc, []).allowed).toBe(true);
    expect(isImageAllowed('ghcr.io/org/app:1.0', tc, []).allowed).toBe(true);
    expect(isImageAllowed('quay.io/org/app:1.0', tc, []).allowed).toBe(false);

    const pinned = makeTcConfig({ allowedImages: ['postgres:16-alpine', 'testcontainers/ryuk:*'] });
    expect(isImageAllowed('postgres:16-alpine', pinned, []).allowed).toBe(true);
    expect(isImageAllowed('testcontainers/ryuk:0.11.0', pinned, []).allowed).toBe(true);
    expect(isImageAllowed('redis:7-alpine', pinned, []).allowed).toBe(false);
  });

  it.each([
    ['ghcr.io/org/*tool*:1.*', 'ghcr.io/org/tool:1.0', true],
    ['ghcr.io/org/*tool*:1.*', 'ghcr.io/org/apps/toolkit:1.2', true],
    ['docker.io/library/postgres:16.*-alpine', 'postgres:16.5-alpine', true],
    ['ghcr.io/org/*:1.0', 'ghcr.io/org/tool:1.01', false],
    ['ghcr.io/org/*:1.0', 'quay.io/org/tool:1.0', false],
    ['ghcr.io/org/tool*ol:1.0', 'ghcr.io/org/tool:1.0', false],
    ['ghcr.io/org/*:1.0', 'ghcrxio/org/tool:1.0', false],
  ])('matches image glob %s against the whole reference %s: %s', (pattern, image, allowed) => {
    const config = makeTcConfig({ allowedImages: [pattern] });
    expect(isImageAllowed(image, config, []).allowed).toBe(allowed);
  });
});

describe('TestcontainersBroker policy & port proxy', () => {
  let tmpDir: string;
  let fakeUpstream: http.Server;
  let upstreamSocket: string;
  let brokerSocket: string;
  let broker: TestcontainersBroker;
  let portProxy: TestcontainersPortProxy;
  let echoServer: net.Server;
  let echoPort: number;
  const fakeContainers = new Map<string, any>();
  let lastCreateBody: any;
  let lastNetworkCreateBody: any;
  let lastVolumeCreateBody: any;
  let lastListQuery = '';
  let lastImageInspectUrl = '';
  let imageInspectOverride: { status: number; data: unknown } | undefined;
  const foreignId = `sha256:${'a'.repeat(64)}`;
  const dependencyId = `sha256:${'b'.repeat(64)}`;
  const armId = `sha256:${'c'.repeat(64)}`;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-tc-broker-test-'));
    upstreamSocket = path.join(tmpDir, 'upstream.sock');
    brokerSocket = path.join(tmpDir, 'broker.sock');
    fakeContainers.clear();
    lastCreateBody = undefined;
    lastNetworkCreateBody = undefined;
    lastVolumeCreateBody = undefined;
    lastListQuery = '';
    lastImageInspectUrl = '';
    imageInspectOverride = undefined;

    // Add a foreign container (e.g. awf-squid) that the agent must never see or touch
    fakeContainers.set('foreign-squid-id', {
      Id: 'foreign-squid-id',
      Config: { Labels: {} },
      NetworkSettings: { Networks: {}, Ports: {} },
    });

    // Local TCP echo server to prove TestcontainersPortProxy forwards real traffic
    echoServer = net.createServer((sock) => sock.pipe(sock));
    echoPort = await new Promise<number>((resolve) => {
      echoServer.listen(0, '127.0.0.1', () => {
        resolve((echoServer.address() as net.AddressInfo).port);
      });
    });

    let seq = 0;
    fakeUpstream = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://localhost');
      const apiPath = url.pathname.replace(/^\/v\d+\.\d+(?=\/)/, '');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw && req.headers['content-type'] === 'application/json' ? JSON.parse(raw) : {};
        const send = (status: number, data: unknown) => {
          const out = JSON.stringify(data);
          res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) });
          res.end(out);
        };

        if ((req.method === 'GET' || req.method === 'HEAD') && apiPath === '/_ping') {
          res.writeHead(200);
          res.end(req.method === 'HEAD' ? undefined : 'OK');
          return;
        }
        const foreignLabels = { [TESTCONTAINERS_RUN_LABEL]: 'other-run' };
        if (apiPath === '/images/json') {
          return send(200, [
            { RepoTags: ['foreign:latest'], Labels: foreignLabels },
            { RepoTags: ['postgres:16-alpine'], Labels: null },
          ]);
        }
        const imageMatch = /^\/images\/(.+)\/json$/.exec(apiPath);
        if (imageMatch) {
          lastImageInspectUrl = req.url || '';
          if (imageInspectOverride) return send(imageInspectOverride.status, imageInspectOverride.data);
          const name = decodeURIComponent(imageMatch[1]);
          const foreign = name === 'foreign:latest' || name === foreignId;
          const platform = url.searchParams.get('platform');
          const arm = platform && JSON.parse(platform).architecture === 'arm64';
          return send(200, {
            Id: foreign ? foreignId : arm ? armId : dependencyId,
            Config: { Labels: foreign ? foreignLabels : null },
            Os: 'linux',
            Architecture: arm ? 'arm64' : 'amd64',
            ...(url.searchParams.has('manifests') ? { Manifests: [{ ID: 'manifest' }] } : {}),
          });
        }
        const execCreateMatch = /^\/containers\/([^/]+)\/exec$/.exec(apiPath);
        if (req.method === 'POST' && execCreateMatch) {
          send(201, { Id: `exec-${execCreateMatch[1]}` });
          return;
        }
        if (req.method === 'POST' && apiPath === '/containers/create') {
          lastCreateBody = body;
          const id = `tc-container-${++seq}`;
          const networks = new Set([body.HostConfig.NetworkMode, ...Object.keys(body.NetworkingConfig?.EndpointsConfig ?? {})]);
          fakeContainers.set(id, {
            Id: id,
            Config: { Labels: body.Labels ?? {} },
            NetworkSettings: {
              Networks: Object.fromEntries([...networks].map((name) => [
                name === 'owned-network-id' ? 'owned-network' : name,
                { IPAddress: '127.0.0.1' },
              ])),
              Ports: {},
            },
          });
          send(201, { Id: id, Warnings: [] });
          return;
        }
        if (req.method === 'POST' && apiPath === '/networks/create') {
          lastNetworkCreateBody = body;
          send(201, { Id: 'owned-network-id', Warning: '' });
          return;
        }
        if (req.method === 'POST' && apiPath === '/volumes/create') {
          lastVolumeCreateBody = body;
          send(201, { Name: 'owned-volume', Driver: body.Driver });
          return;
        }
        if (req.method === 'GET' && ['/networks', '/volumes', '/events'].includes(apiPath)) {
          lastListQuery = url.search;
          send(200, {});
          return;
        }
        if (req.method === 'GET' && apiPath === '/containers/json') {
          lastListQuery = url.search;
          send(200, [...fakeContainers.values()].filter((c) => c.Config.Labels[TESTCONTAINERS_RUN_LABEL] === 'run-123'));
          return;
        }
        const inspectMatch = /^\/containers\/([^/]+)\/json$/.exec(apiPath);
        if (req.method === 'GET' && inspectMatch) {
          const c = fakeContainers.get(inspectMatch[1]);
          if (!c) return send(404, { message: 'not found' });
          return send(200, c);
        }
        const startMatch = /^\/containers\/([^/]+)\/start$/.exec(apiPath);
        if (req.method === 'POST' && startMatch) {
          res.writeHead(204);
          res.end();
          return;
        }
        const delMatch = /^\/containers\/([^/]+)$/.exec(apiPath);
        if (req.method === 'DELETE' && delMatch) {
          fakeContainers.delete(delMatch[1]);
          res.writeHead(204);
          res.end();
          return;
        }
        send(404, { message: `unhandled ${req.method} ${apiPath}` });
      });
    });

    await new Promise<void>((resolve) => fakeUpstream.listen(upstreamSocket, resolve));
    fakeUpstream.on('upgrade', (req, socket, head) => {
      const contentLen = Number.parseInt(req.headers['content-length'] ?? '0', 10) || 0;
      const chunks: Buffer[] = head.length > 0 ? [head] : [];
      let received = head.length;
      const finish = () => {
        const payload = Buffer.concat(chunks).toString('utf8');
        socket.write(
          'HTTP/1.1 101 UPGRADED\r\n'
          + 'Content-Type: application/vnd.docker.raw-stream\r\n'
          + 'Connection: Upgrade\r\n'
          + 'Upgrade: tcp\r\n\r\n'
          + `ECHO:${payload}`,
        );
        socket.end();
      };
      if (received >= contentLen) {
        finish();
        return;
      }
      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        received += chunk.length;
        if (received >= contentLen) finish();
      });
    });

    portProxy = new TestcontainersPortProxy('127.0.0.1', 8);
    broker = new TestcontainersBroker({
      runId: 'run-123',
      config: makeTcConfig(),
      upstreamEndpoint: `unix://${upstreamSocket}`,
      socketPath: brokerSocket,
      networkName: 'awf-tc-testrun',
      workspaceDir: tmpDir,
      defaultAllowedRegistries: ['docker.io'],
      portProxy,
    });
    await broker.start();
  });

  afterEach(async () => {
    await broker.stop();
    await portProxy.close();
    await new Promise<void>((resolve) => fakeUpstream.close(() => resolve()));
    await new Promise<void>((resolve) => echoServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('refuses even session-less builds before forwarding a context or creating cache', async () => {
    const upstream = jest.fn();
    fakeUpstream.on('request', upstream);
    fs.writeFileSync(path.join(tmpDir, 'app'), 'app');
    for (const dockerfile of [
      'FROM scratch\nCOPY app /app',
      'FROM evil.example/app',
      'FROM postgres:16-alpine',
      'ARG BASE\nFROM $BASE',
      'FROM scratch\nCOPY --from=foreign:latest /app /app',
      'FROM alpine\nRUN --mount=from=foreign:latest true',
      'FROM alpine\nRUN wget https://example.com',
      'FROM alpine\nRUN --network=host true',
      'FROM alpine\nRUN --mount=type=secret true',
      'FROM alpine\nRUN --mount=type=ssh true',
      '# syntax=example.com/frontend\nFROM scratch',
    ]) {
      fs.writeFileSync(path.join(tmpDir, 'Dockerfile'), `${dockerfile}\n`);
      const tar = execFileSync('tar', ['-cf', '-', 'Dockerfile', 'app'], { cwd: tmpDir });
      const result = await requestUnix(brokerSocket, 'POST', '/v1.45/build?networkmode=none&t=app', tar);
      expect(result.status).toBe(403);
      expect(result.data.message).toMatch(/isolated per-run builder/);
    }
    fs.symlinkSync('../outside', path.join(tmpDir, 'escape'));
    const tar = execFileSync('tar', ['-cf', '-', 'Dockerfile', 'escape'], { cwd: tmpDir });
    expect((await requestUnix(brokerSocket, 'POST', '/build', tar)).status).toBe(403);
    for (const endpoint of ['/build?remote=https://example.com', '/build?allow=network.host',
      '/build?allow=security.insecure', '/session', '/grpc', '/build/prune']) {
      expect((await requestUnix(brokerSocket, 'POST', endpoint)).status).toBe(403);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('leaves no daemon build or cache to clean up when cancelled mid-upload', async () => {
    const upstream = jest.fn();
    fakeUpstream.on('request', upstream);
    const socket = net.connect(brokerSocket);
    const response = new Promise<string>((resolve, reject) => {
      socket.once('data', (chunk) => resolve(chunk.toString()));
      socket.once('error', reject);
    });
    socket.write('POST /build HTTP/1.1\r\nHost: docker\r\nContent-Length: 1024\r\n\r\npartial');
    expect(await response).toContain('403 Forbidden');
    await broker.stop();
    socket.destroy();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('hides foreign images by tag and ID and pins ordinary dependencies at create', async () => {
    const list = await requestUnix(brokerSocket, 'GET', '/images/json');
    expect(list.data).toEqual([{ RepoTags: ['postgres:16-alpine'], Labels: null }]);
    for (const name of ['foreign:latest', foreignId]) {
      expect((await requestUnix(brokerSocket, 'GET', `/images/${name}/json`)).status).toBe(404);
      expect((await requestUnix(brokerSocket, 'DELETE', `/images/${name}`)).status).toBe(403);
      expect((await requestUnix(brokerSocket, 'POST', '/containers/create', { Image: name })).status).toBe(404);
    }
    const ambiguous = { Image: 'postgres:16-alpine', image: 'foreign:latest' };
    expect((await requestUnix(brokerSocket, 'POST', '/containers/create', ambiguous)).status).toBe(403);
    expect(lastCreateBody).toBeUndefined();
    const created = await requestUnix(brokerSocket, 'POST', '/containers/create', { Image: 'postgres:16-alpine' });
    expect(created.status).toBe(201);
    expect(lastCreateBody.Image).toBe(dependencyId);
  });

  it('preserves image inspection API versions and options', async () => {
    const url = '/v1.49/images/postgres:16-alpine/json?manifests=true';
    const inspected = await requestUnix(brokerSocket, 'GET', url);
    expect(lastImageInspectUrl).toBe(url);
    expect(inspected.data.Manifests).toEqual([{ ID: 'manifest' }]);

    const platform = encodeURIComponent(JSON.stringify({ os: 'linux', architecture: 'arm64' }));
    const platformUrl = `/v1.49/images/postgres:16-alpine/json?platform=${platform}`;
    const arm = await requestUnix(brokerSocket, 'GET', platformUrl);
    expect(lastImageInspectUrl).toBe(platformUrl);
    expect(arm.data.Id).toBe(armId);
  });

  it('checks and pins the platform-specific image at container creation', async () => {
    const created = await requestUnix(brokerSocket, 'POST', '/v1.49/containers/create?platform=linux%2Farm64', {
      Image: 'postgres:16-alpine',
    });
    expect(created.status).toBe(201);
    const inspectUrl = new URL(lastImageInspectUrl, 'http://localhost');
    expect(inspectUrl.pathname).toBe('/v1.49/images/postgres%3A16-alpine/json');
    expect(JSON.parse(inspectUrl.searchParams.get('platform')!)).toEqual({ os: 'linux', architecture: 'arm64' });
    expect(lastCreateBody.Image).toBe(armId);
  });

  it('fails closed when a daemon ignores the requested platform', async () => {
    imageInspectOverride = {
      status: 200,
      data: { Id: dependencyId, Config: { Labels: null }, Os: 'linux', Architecture: 'amd64' },
    };
    const created = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create?platform=linux%2Farm64', {
      Image: 'postgres:16-alpine',
    });
    expect(created.status).toBe(404);
    expect(lastCreateBody).toBeUndefined();
  });

  it('rejects a foreign platform variant and unpinnable image IDs', async () => {
    for (const data of [
      { Id: armId, Config: { Labels: { [TESTCONTAINERS_RUN_LABEL]: 'other-run' } }, Os: 'linux', Architecture: 'arm64' },
      { Id: 'not-a-content-digest', Config: { Labels: null }, Os: 'linux', Architecture: 'arm64' },
    ]) {
      imageInspectOverride = { status: 200, data };
      const created = await requestUnix(brokerSocket, 'POST', '/v1.49/containers/create?platform=linux%2Farm64', {
        Image: 'postgres:16-alpine',
      });
      expect(created.status).toBe(404);
      expect(lastCreateBody).toBeUndefined();
    }
  });

  it.each([400, 404, 500])('propagates Docker image inspection status %i', async (status) => {
    imageInspectOverride = { status, data: { message: `daemon error ${status}` } };
    for (const [method, url, body] of [
      ['GET', '/v1.49/images/postgres:16-alpine/json?manifests=true', undefined],
      ['POST', '/v1.49/containers/create', { Image: 'postgres:16-alpine' }],
    ] as const) {
      const response = await requestUnix(brokerSocket, method, url, body);
      expect(response).toEqual({ status, data: { message: `daemon error ${status}` } });
    }
    expect(lastCreateBody).toBeUndefined();
  });

  it('denies privileged containers, host root mounts, host networking, and unlisted registries', async () => {
    const priv = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', {
      Image: 'postgres:16-alpine',
      HostConfig: { Privileged: true },
    });
    expect(priv.status).toBe(403);

    const hostMount = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', {
      Image: 'postgres:16-alpine',
      HostConfig: { Binds: ['/:/guest:ro'] },
    });
    expect(hostMount.status).toBe(403);

    const hostNet = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', {
      Image: 'postgres:16-alpine',
      HostConfig: { NetworkMode: 'host' },
    });
    expect(hostNet.status).toBe(403);

    const badPull = await requestUnix(brokerSocket, 'POST', '/v1.45/images/create?fromImage=evil.example/img&tag=latest');
    expect(badPull.status).toBe(403);
  });

  it('isolates foreign containers and filters /containers/json by awf.enclave.run', async () => {
    const inspectForeign = await requestUnix(brokerSocket, 'GET', '/v1.45/containers/foreign-squid-id/json');
    expect(inspectForeign.status).toBe(404);

    const delForeign = await requestUnix(brokerSocket, 'DELETE', '/v1.45/containers/foreign-squid-id?force=1');
    expect(delForeign.status).toBe(404);
    expect(fakeContainers.has('foreign-squid-id')).toBe(true);

    const listed = await requestUnix(brokerSocket, 'GET', '/v1.45/containers/json');
    expect(listed.status).toBe(200);
    expect(decodeURIComponent(lastListQuery)).toContain(`${TESTCONTAINERS_RUN_LABEL}=run-123`);
  });

  it.each(['/networks', '/volumes', '/events'])('preserves and scopes %s filters', async (endpoint) => {
    for (const filters of [
      { label: ['existing=value'], name: ['example'] },
      { label: { 'existing=value': true }, name: { example: true } },
    ]) {
      const query = new URLSearchParams({ filters: JSON.stringify(filters), since: '123' });
      const response = await requestUnix(brokerSocket, 'GET', `/v1.45${endpoint}?${query}`);
      expect(response.status).toBe(200);
      const forwarded = new URLSearchParams(lastListQuery);
      expect(forwarded.get('since')).toBe('123');
      expect(JSON.parse(forwarded.get('filters')!)).toEqual({
        ...filters,
        label: Array.isArray(filters.label)
          ? ['existing=value', `${TESTCONTAINERS_RUN_LABEL}=run-123`]
          : { 'existing=value': true, [`${TESTCONTAINERS_RUN_LABEL}=run-123`]: true },
      });
    }
  });

  it('creates an internal run-owned network usable by name and ID', async () => {
    const network = await requestUnix(brokerSocket, 'POST', '/v1.45/networks/create', {
      Name: 'owned-network',
      Internal: false,
      Labels: { custom: 'value', [TESTCONTAINERS_RUN_LABEL]: 'foreign' },
    });
    const connect = jest.spyOn(portProxy, 'connectToNetwork');
    expect(network.status).toBe(201);
    expect(lastNetworkCreateBody).toMatchObject({
      Name: 'owned-network',
      Internal: true,
      Labels: { custom: 'value', [TESTCONTAINERS_RUN_LABEL]: 'run-123', [TESTCONTAINERS_ENCLAVE_LABEL]: 'testcontainers' },
    });
    for (const networkMode of ['owned-network', network.data.Id]) {
      const container = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', {
        Image: 'postgres:16-alpine',
        HostConfig: { NetworkMode: networkMode },
      });
      expect(container.status).toBe(201);
      expect(lastCreateBody.HostConfig.NetworkMode).toBe(networkMode);
      expect(lastCreateBody.NetworkingConfig).toBeUndefined();
    }
    expect(connect).not.toHaveBeenCalled();
  });

  it.each(['name', 'ID'])('forwards TCP on a run-owned network selected by %s', async (selector) => {
    const network = await requestUnix(brokerSocket, 'POST', '/v1.45/networks/create', { Name: 'owned-network' });
    expect(network.status).toBe(201);
    const mode = selector === 'name' ? 'owned-network' : network.data.Id;
    const connect = jest.spyOn(portProxy, 'connectToNetwork');
    const endpoint = { Aliases: ['service'] };
    const container = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', {
      Image: 'postgres:16-alpine',
      ExposedPorts: { [`${echoPort}/tcp`]: {} },
      HostConfig: { NetworkMode: mode, PublishAllPorts: true },
      NetworkingConfig: selector === 'name' ? { EndpointsConfig: { [mode]: endpoint, foreign: {} } } : undefined,
    });
    expect(container.status).toBe(201);
    expect(lastCreateBody.HostConfig).toMatchObject({ NetworkMode: mode, PortBindings: {}, PublishAllPorts: false });
    expect(lastCreateBody.NetworkingConfig?.EndpointsConfig).toEqual(selector === 'name' ? { [mode]: endpoint } : undefined);
    expect(connect).toHaveBeenCalledWith('owned-network');
    await expectTcpForwarding(container.data.Id);
  });

  it('creates TCP services with Docker API v1.43 without adding a second network endpoint', async () => {
    const network = await requestUnix(brokerSocket, 'POST', '/v1.43/networks/create', { Name: 'legacy-network' });
    expect(network.status).toBe(201);
    const connect = jest.spyOn(portProxy, 'connectToNetwork');
    const container = await requestUnix(brokerSocket, 'POST', '/v1.43/containers/create', {
      Image: 'postgres:16-alpine',
      ExposedPorts: { [`${echoPort}/tcp`]: {} },
      HostConfig: { NetworkMode: 'legacy-network' },
    });
    expect(container.status).toBe(201);
    expect(lastCreateBody.HostConfig.NetworkMode).toBe('legacy-network');
    expect(lastCreateBody.NetworkingConfig).toBeUndefined();
    expect(connect).toHaveBeenCalledWith('legacy-network');
    await expectTcpForwarding(container.data.Id);
  });

  it('keeps TCP services on their selected networks instead of sharing the proxy bridge', async () => {
    const connect = jest.spyOn(portProxy, 'connectToNetwork');
    for (const name of ['network-a', 'network-b']) {
      const network = await requestUnix(brokerSocket, 'POST', '/v1.45/networks/create', { Name: name });
      expect(network.status).toBe(201);
    }
    for (const name of ['network-a', 'network-b']) {
      const container = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', {
        Image: 'postgres:16-alpine',
        ExposedPorts: { [`${echoPort}/tcp`]: {} },
        HostConfig: { NetworkMode: name },
        NetworkingConfig: { EndpointsConfig: { 'network-a': {}, 'network-b': {} } },
      });
      expect(container.status).toBe(201);
      expect([...Object.keys(fakeContainers.get(container.data.Id).NetworkSettings.Networks)]).toEqual([name]);
      expect(Object.keys(lastCreateBody.NetworkingConfig.EndpointsConfig)).toEqual([name]);
    }
    expect(connect.mock.calls).toEqual([['network-a'], ['network-b']]);
  });

  it('removes a created container if the proxy cannot connect to its selected network', async () => {
    await requestUnix(brokerSocket, 'POST', '/v1.45/networks/create', { Name: 'unreachable-network' });
    jest.spyOn(portProxy, 'connectToNetwork').mockRejectedValueOnce(new Error('network connect failed'));
    const container = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', {
      Image: 'postgres:16-alpine',
      ExposedPorts: { [`${echoPort}/tcp`]: {} },
      HostConfig: { NetworkMode: 'unreachable-network' },
    });
    expect(container.status).toBe(502);
    expect([...fakeContainers.values()].filter((item) => item.Config.Labels[TESTCONTAINERS_RUN_LABEL] === 'run-123')).toHaveLength(0);
  });

  it('keeps network mode none isolated even with exposed TCP ports', async () => {
    const container = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', {
      Image: 'postgres:16-alpine',
      ExposedPorts: { [`${echoPort}/tcp`]: {} },
      HostConfig: { NetworkMode: 'none' },
      NetworkingConfig: { EndpointsConfig: { 'awf-tc-testrun': {} } },
    });
    expect(container.status).toBe(201);
    expect(lastCreateBody.HostConfig.NetworkMode).toBe('none');
    expect(lastCreateBody.NetworkingConfig).toBeUndefined();
  });

  it('allows created volumes in both mount formats and rejects foreign volumes', async () => {
    const volume = await requestUnix(brokerSocket, 'POST', '/v1.45/volumes/create', {
      Labels: { custom: 'value', [TESTCONTAINERS_RUN_LABEL]: 'foreign' },
    });
    expect(volume.status).toBe(201);
    expect(lastVolumeCreateBody).toMatchObject({
      Driver: 'local',
      Labels: { custom: 'value', [TESTCONTAINERS_RUN_LABEL]: 'run-123', [TESTCONTAINERS_ENCLAVE_LABEL]: 'testcontainers' },
    });
    for (const hostConfig of [
      { Binds: ['foreign-volume:/data'] },
      { Mounts: [{ Type: 'volume', Source: 'foreign-volume', Target: '/data' }] },
    ]) {
      const rejected = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', {
        Image: 'postgres:16-alpine', HostConfig: hostConfig,
      });
      expect(rejected.status).toBe(403);
      expect(lastCreateBody).toBeUndefined();
    }
    for (const hostConfig of [
      { Binds: [`${volume.data.Name}:/data`] },
      { Mounts: [{ Type: 'volume', Source: volume.data.Name, Target: '/data' }] },
    ]) {
      const container = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', {
        Image: 'postgres:16-alpine', HostConfig: hostConfig,
      });
      expect(container.status).toBe(201);
      expect(lastCreateBody.HostConfig).toMatchObject(hostConfig);
    }
  });

  it('rewrites Ryuk docker.sock bind to the scoped broker socket, strips host ports, and proxies TCP traffic', async () => {
    const ryukRes = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', {
      Image: 'testcontainers/ryuk:0.11.0',
      ExposedPorts: { [`${echoPort}/tcp`]: {} },
      HostConfig: {
        Binds: ['/var/run/docker.sock:/var/run/docker.sock:rw'],
        PortBindings: { [`${echoPort}/tcp`]: [{ HostIp: '0.0.0.0', HostPort: '' }] },
      },
    });
    expect(ryukRes.status).toBe(201);
    expect(lastCreateBody.HostConfig.Binds).toEqual([`${brokerSocket}:/var/run/docker.sock:rw`]);
    expect(lastCreateBody.HostConfig.NetworkMode).toBe('awf-tc-testrun');
    expect(lastCreateBody.HostConfig.PortBindings).toEqual({});
    expect(lastCreateBody.Labels[TESTCONTAINERS_RUN_LABEL]).toBe('run-123');

    await expectTcpForwarding(ryukRes.data.Id);
  });

  async function expectTcpForwarding(id: string): Promise<void> {
    const startRes = await requestUnix(brokerSocket, 'POST', `/v1.45/containers/${id}/start`);
    expect(startRes.status).toBe(204);

    const inspectRes = await requestUnix(brokerSocket, 'GET', `/v1.45/containers/${id}/json`);
    expect(inspectRes.status).toBe(200);
    const mapped = inspectRes.data.NetworkSettings.Ports[`${echoPort}/tcp`][0];
    expect(mapped.HostIp).toBe('127.0.0.1');
    const hostPort = Number(mapped.HostPort);
    expect(hostPort).toBeGreaterThan(0);

    // Send real bytes through the allocated proxy port to the echo server
    const echoed = await new Promise<string>((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: hostPort }, () => sock.write('hello-tc'));
      sock.once('data', (chunk) => {
        sock.destroy();
        resolve(chunk.toString('utf8'));
      });
      sock.on('error', reject);
      sock.once('close', () => reject(new Error('Proxy closed before echoing data')));
    });
    expect(echoed).toBe('hello-tc');
  }

  it('enforces concurrent container quota (maxContainers)', async () => {
    const c1 = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', { Image: 'postgres:16-alpine' });
    const c2 = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', { Image: 'postgres:16-alpine' });
    const c3 = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', { Image: 'postgres:16-alpine' });
    expect(c1.status).toBe(201);
    expect(c2.status).toBe(201);
    expect(c3.status).toBe(429);

    // Deleting one frees a slot
    await requestUnix(brokerSocket, 'DELETE', `/v1.45/containers/${c1.data.Id}?force=1`);
    const c4 = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', { Image: 'postgres:16-alpine' });
    expect(c4.status).toBe(201);
  });

  it('allows HEAD /_ping, strips foreign NetworkingConfig endpoints, preserves map-format filters, and forwards upgrade bodies', async () => {
    const headPing = await requestUnix(brokerSocket, 'HEAD', '/_ping');
    expect(headPing.status).toBe(200);

    const created = await requestUnix(brokerSocket, 'POST', '/v1.45/containers/create', {
      Image: 'postgres:16-alpine',
      NetworkingConfig: { EndpointsConfig: { default: {} } },
    });
    expect(created.status).toBe(201);
    expect(lastCreateBody.NetworkingConfig).toEqual({
      EndpointsConfig: { 'awf-tc-testrun': {} },
    });

    const filters = encodeURIComponent(
      JSON.stringify({ status: { running: true }, label: { 'org.testcontainers.ryuk=true': true } }),
    );
    const listed = await requestUnix(brokerSocket, 'GET', `/v1.45/containers/json?filters=${filters}`);
    expect(listed.status).toBe(200);
    const parsedFilters = JSON.parse(new URL(`http://localhost/containers/json${lastListQuery}`).searchParams.get('filters')!);
    expect(parsedFilters.label).toEqual({
      'org.testcontainers.ryuk=true': true,
      [`${TESTCONTAINERS_RUN_LABEL}=run-123`]: true,
    });

    const execCreated = await requestUnix(brokerSocket, 'POST', `/v1.45/containers/${created.data.Id}/exec`, {
      Cmd: ['true'],
    });
    expect(execCreated.status).toBe(201);

    // Send raw HTTP/1.1 POST /exec/{id}/start with Connection: Upgrade + Content-Length body
    const execBody = JSON.stringify({ Detach: false, Tty: false });
    const upgradedResponse = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(brokerSocket, () => {
        sock.write(
          `POST /v1.45/exec/${execCreated.data.Id}/start HTTP/1.1\r\n`
          + 'Host: docker\r\n'
          + 'Content-Type: application/json\r\n'
          + `Content-Length: ${Buffer.byteLength(execBody)}\r\n`
          + 'Connection: Upgrade\r\n'
          + 'Upgrade: tcp\r\n\r\n'
          + execBody,
        );
      });
      const out: Buffer[] = [];
      sock.on('data', (c) => out.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      sock.on('end', () => resolve(Buffer.concat(out).toString('utf8')));
      sock.on('error', reject);
    });
    expect(upgradedResponse).toContain('HTTP/1.1 101 UPGRADED');
    expect(upgradedResponse).toContain(`ECHO:${execBody}`);
  });
});
