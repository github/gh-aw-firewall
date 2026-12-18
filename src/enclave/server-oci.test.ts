/* eslint-disable security/detect-non-literal-fs-filename -- Test fixture paths are scoped to a private directory. */
import { mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import type { EnclaveBrowserExecutorConfig, EnclaveServerExecutorConfig } from '../types/enclave-options';
import {
  BROWSER_CONTROL_PORT,
  BROWSER_GUEST_PROXY_PORT,
  BROWSER_HOST_PROXY_VSOCK_PORT,
  browserResources,
  serverResources,
  stageBrowserImage,
  stageServerImage,
} from './server-oci';

const server: EnclaveServerExecutorConfig = {
  enabled: true, runtime: 'cloud-hypervisor', image: `ghcr.io/example/service@sha256:${'a'.repeat(64)}`,
  port: 8080, healthcheck: '/ready', readinessTimeout: 30, writablePaths: ['/app/data'],
  timeout: 600, memoryLimit: '512m', cpuLimit: '1', pidsLimit: 128, tmpfsLimit: '64m',
  maxRequests: 500, requestsPerSecond: 10, maxRequestBytes: 65536, maxResponseBytes: 65536,
  requestTimeoutMs: 10000, receipts: false,
};
const labels = ['--label', 'awf.run=test', '--label', 'awf.expiry=123'];
const id = 'b'.repeat(64);
const tar = Buffer.alloc(1024, 0xab);
const image = {
  RepoDigests: [server.image], Os: 'linux', Architecture: 'amd64', Size: tar.length,
  Config: {
    Entrypoint: ['/app/service'], Cmd: ['--serve'], Env: ['TITLE=Démo'], WorkingDir: '/app',
    User: '1000:1000', StopSignal: 'SIGINT', Volumes: null,
  },
};

describe('serverResources', () => {
  it('preserves fractional quotas while provisioning whole vCPUs', () => {
    expect(serverResources(server)).toEqual({ memoryMib: 512, vcpuCount: 1, cpuQuotaMilli: 1000 });
    expect(serverResources({ ...server, cpuLimit: '1.125', memoryLimit: '1G' }))
      .toEqual({ memoryMib: 1024, vcpuCount: 2, cpuQuotaMilli: 1125 });
  });

  it.each([{ memoryLimit: '128m' }, { memoryLimit: '100g' }, { cpuLimit: '0.001' },
    { cpuLimit: '10' }, { tmpfsLimit: '1g' }])('rejects unsupported limits %j', limits => {
    expect(() => serverResources({ ...server, ...limits })).toThrow();
  });
});

describe('stageServerImage', () => {
  let dir: string;
  let destination: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(process.cwd(), '.server-oci-test-'));
    destination = join(dir, 'disk.raw');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function fixture(
    overrides: object = {},
    exportImage = async (output: Writable) => {
      output.end(tar);
    },
    serverConfig: EnclaveServerExecutorConfig = server,
  ) {
    const docker = jest.fn(async (args: string[], output?: Writable) => {
      switch (args[0]) {
        case 'image': return JSON.stringify([{ ...image, ...overrides }]);
        case 'create': return `${id}\n`;
        case 'export':
          if (!output) throw new Error('Missing export output');
          await exportImage(output);
          return '';
        case 'rm': return id;
        case 'ps': return '';
        default: throw new Error('Unexpected Docker operation');
      }
    });
    const stage = () => stageServerImage(serverConfig, destination, docker, Date.now() + 10000, labels);
    return { docker, stage };
  }

  it('exports a labeled, never-started container and frames a read-only sector-aligned disk', async () => {
    const { docker, stage } = fixture();
    await stage();
    expect(docker.mock.calls.map(([args]) => args)).toEqual([
      ['image', 'inspect', server.image],
      ['create', '--pull=never', '--network=none', ...labels, server.image],
      ['export', id],
      ['rm', '-fv', id],
    ]);
    expect(await readdir(dir)).toEqual(['disk.raw']);
    const diskHandle = await open(destination, 'r');
    let disk: Buffer;
    try {
      expect((await diskHandle.stat()).mode & 0o777).toBe(0o400);
      disk = await diskHandle.readFile();
    } finally {
      await diskHandle.close();
    }
    const end = 4 + disk.readUInt32LE();
    expect(JSON.parse(disk.toString('utf8', 4, end))).toEqual({
      argv: ['/app/service', '--serve'], env: ['TITLE=Démo'], workingDir: '/app', user: '1000:1000',
      stopSignal: 'SIGINT', port: 8080, tmpfsBytes: 64 * 1024 * 1024, pidsLimit: 128, writablePaths: ['/app/data'],
    });
    expect(disk.subarray(end, end + tar.length)).toEqual(tar);
    expect(disk.length).toBe(Math.ceil((end + tar.length) / 512) * 512);
    expect(disk.subarray(end + tar.length).every(byte => byte === 0)).toBe(true);
  });

  it('supports a command-only image with Docker defaults without replacing an existing disk', async () => {
    const { stage } = fixture({ Config: { Entrypoint: null, Cmd: ['service'], Env: null } });
    await stage();
    const disk = await readFile(destination);
    expect(JSON.parse(disk.toString('utf8', 4, 4 + disk.readUInt32LE()))).toMatchObject({
      argv: ['service'], env: [], workingDir: '/', user: '', stopSignal: 'SIGTERM',
    });
    await expect(stage()).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(destination)).toEqual(disk);
    expect(await readdir(dir)).toEqual(['disk.raw']);
  });

  it.each([
    { RepoDigests: [] }, { Architecture: 'arm64' }, { Os: 'windows' }, { Size: 2 ** 30 },
    { Config: { ...image.Config, Volumes: { '/data': {} } } }, { Config: { Cmd: [] } },
    { Config: { Cmd: ['app\0'] } }, { Config: { Cmd: ['x'.repeat(65536)] } },
  ])('rejects invalid image metadata before create (case %#)', async overrides => {
    const { docker, stage } = fixture(overrides);
    await expect(stage()).rejects.toThrow();
    expect(docker).toHaveBeenCalledTimes(1);
    expect(await readdir(dir)).toEqual([]);
  });

  it.each(['failed', 'oversized'])('cleans up after a %s export', async failure => {
    const { docker, stage } = fixture({}, async output => {
      if (failure === 'failed') throw new Error('Export failed');
      for (let index = 0; index < 129; index++) {
        if (!output.write(Buffer.alloc(1024 * 1024))) {
          await new Promise<void>(resolve => {
            output.once('drain', resolve);
            output.once('close', resolve);
          });
          if (output.destroyed) return;
        }
      }
      output.end();
    }, { ...server, memoryLimit: '256m' });
    await expect(stage()).rejects.toThrow();
    expect(docker).toHaveBeenLastCalledWith(['rm', '-fv', id]);
    expect(await readdir(dir)).toEqual([]);
  });

  it('bounds stalled inspection by the server deadline', async () => {
    const docker = () => new Promise<string>(() => {});
    await expect(stageServerImage(server, destination, docker, Date.now() + 20, labels))
      .rejects.toThrow(/timed out/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('reconciles this run’s staging containers when create times out', async () => {
    const docker = jest.fn(async (args: string[]) => {
      if (args[0] === 'image') return JSON.stringify([image]);
      if (args[0] === 'create') return new Promise<string>(() => {});
      if (args[0] === 'ps') return '';
      throw new Error('Unexpected Docker operation');
    });
    await expect(stageServerImage(server, destination, docker, Date.now() + 20, labels))
      .rejects.toThrow(/timed out/);
    expect(docker.mock.calls.filter(([args]) => args[0] === 'ps')).toHaveLength(5);
    expect(await readdir(dir)).toEqual([]);
  });

  it('stages a browser enclave image with shm, proxy vsock ports, and forced proxy env overrides', async () => {
    const browser: EnclaveBrowserExecutorConfig = {
      enabled: true,
      runtime: 'cloud-hypervisor',
      image: `ghcr.io/example/browser@sha256:${'c'.repeat(64)}`,
      readinessTimeout: 60,
      memoryLimit: '2g',
      cpuLimit: '2',
      pidsLimit: 512,
      tmpfsLimit: '256m',
      shmLimit: '256m',
      writablePaths: [],
      receipts: true,
      redactHeaders: ['authorization'],
      maxRequests: 512,
      maxRequestBytes: 131_072,
      maxResponseBytes: 4_194_304,
      requestsPerSecond: 50,
      requestTimeoutMs: 15_000,
    };
    expect(browserResources(browser)).toEqual({ memoryMib: 2048, vcpuCount: 2, cpuQuotaMilli: 2000 });
    expect(() => browserResources({ ...browser, memoryLimit: '512m', tmpfsLimit: '200m', shmLimit: '200m' }))
      .toThrow(/tmpfs and shm limits combined/);

    const docker = jest.fn(async (args: string[], output?: Writable) => {
      switch (args[0]) {
        case 'image':
          return JSON.stringify([{
            ...image,
            RepoDigests: [browser.image],
            Config: {
              Entrypoint: ['/usr/bin/browser-runner'],
              Cmd: [],
              Env: ['HTTP_PROXY=http://evil.invalid:8080', 'NO_PROXY=127.0.0.1', 'KEEP=1'],
              WorkingDir: '/app',
              User: '1000:1000',
              Volumes: null,
            },
          }]);
        case 'create': return `${id}\n`;
        case 'export':
          output!.end(tar);
          return '';
        case 'rm': return id;
        default: return '';
      }
    });

    await stageBrowserImage(browser, 8080, destination, docker, Date.now() + 10_000, labels);
    const disk = await readFile(destination);
    const header = JSON.parse(disk.toString('utf8', 4, 4 + disk.readUInt32LE()));
    expect(header.port).toBe(BROWSER_CONTROL_PORT);
    expect(header.shmBytes).toBe(256 * 1024 * 1024);
    expect(header.proxyPort).toBe(BROWSER_GUEST_PROXY_PORT);
    expect(header.hostProxyVsockPort).toBe(BROWSER_HOST_PROXY_VSOCK_PORT);
    expect(header.env).toContain('KEEP=1');
    expect(header.env).toContain(`HTTP_PROXY=http://127.0.0.1:${BROWSER_GUEST_PROXY_PORT}`);
    expect(header.env).toContain('NO_PROXY=');
    expect(header.env).toContain('AWF_BROWSER_TARGET_ORIGIN=http://127.0.0.1:8080');
    expect(header.env).not.toContain('HTTP_PROXY=http://evil.invalid:8080');
  });
});
