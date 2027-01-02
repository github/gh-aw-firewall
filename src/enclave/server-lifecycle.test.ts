import { EventEmitter } from 'events';
import fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { DurableCloudHypervisorCleanupRegistry } from '../cloud-hypervisor/cleanup-registry';
import type { CloudHypervisorNonDockerHostToolPaths } from '../cloud-hypervisor/preflight';
import type { WrapperConfig } from '../types';
import { resolveEnclavePaths } from './paths';
import {
  exportServerImageToStream, startServerEnclave, stopServerEnclave,
} from './server-lifecycle';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import { makeCloudHypervisorEnclaves } from './server.test-utils';
import * as serverVm from './server-cloud-hypervisor';
import { BrowserControlBroker } from './browser-control-listener';
import { preserveHostExecutorAudit } from './server-run-audit';
import { assertCloudHypervisorEnclaveLifecycleReady } from './cloud-hypervisor-lifecycle';

const containerId = 'a'.repeat(64);
const requestBroker = jest.fn();

jest.mock('execa', () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  spawn: jest.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      exitCode: null,
      signalCode: null,
      unref: jest.fn(),
      stdout: new PassThrough(),
    });
    process.nextTick(() => {
      child.emit('spawn');
      child.stdout.write('READY');
    });
    return child;
  }),
}));

jest.mock('./server-http', () => ({
  ServerHttpConnectError: jest.requireActual('./server-http').ServerHttpConnectError,
  ServerHttpBroker: jest.fn().mockImplementation(() => ({
    healthy: jest.fn(async () => true),
    request: (...args: unknown[]) => requestBroker(...args),
  })),
  ServerHttpBrokerError: class ServerHttpBrokerError extends Error {
    constructor(readonly reason: string) { super(reason); }
  },
}));

jest.mock('../docker-host', () => ({
  getAwfDockerBinary: () => 'docker',
  getLocalDockerEnv: () => ({ ...process.env }),
}));

const execa = jest.requireMock('execa').default as jest.Mock;
const spawn = jest.requireMock('child_process').spawn as jest.Mock;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(resolvePromise => { resolve = resolvePromise; });
  return { promise, resolve };
}

function post(socketPath: string, value: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      socketPath,
      method: 'POST',
      path: '/request',
      headers: { 'Content-Type': 'application/json' },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.once('error', reject);
    request.end(value);
  });
}

function startAbortedPost(socketPath: string): http.ClientRequest {
  const request = http.request({
    socketPath,
    method: 'POST',
    path: '/request',
    headers: { 'Content-Type': 'application/json' },
  });
  request.on('error', () => undefined);
  request.end('{"path":"/"}');
  return request;
}

function unixSocketTempRoot(): string {
  const tmp = os.tmpdir();
  return tmp.length <= 20 ? tmp : '/tmp';
}

function readPrivateAudit(auditPath: string): string {
  const fd = fs.openSync(auditPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    expect(fs.fstatSync(fd).mode & 0o777).toBe(0o600);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

describe('server enclave lifecycle', () => {
  let workDir: string;
  let paths: ReturnType<typeof resolveEnclavePaths>;
  let config: WrapperConfig;
  let previousDockerConfig: string | undefined;
  let previousDockerHost: string | undefined;
  let previousDockerContext: string | undefined;

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(unixSocketTempRoot(), 'awf-srv-'));
    paths = resolveEnclavePaths(workDir, workDir);
    fs.mkdirSync(paths.root, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.hostExecutorDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(paths.runIdPath, `${'b'.repeat(32)}\n`, { mode: 0o600 });
    const dockerConfig = path.join(workDir, 'docker-config');
    fs.mkdirSync(path.join(dockerConfig, 'contexts', 'meta'), { recursive: true });
    fs.writeFileSync(path.join(dockerConfig, 'config.json'), JSON.stringify({
      currentContext: 'kept-context',
      proxies: { default: { httpsProxy: 'must-not-copy' } },
    }));
    previousDockerConfig = process.env.DOCKER_CONFIG;
    previousDockerHost = process.env.DOCKER_HOST;
    previousDockerContext = process.env.DOCKER_CONTEXT;
    process.env.DOCKER_CONFIG = dockerConfig;
    delete process.env.DOCKER_HOST;
    delete process.env.DOCKER_CONTEXT;
    config = {
      workDir,
      enclaves: {
        server: {
          enabled: true,
          timeout: 60,
          runtime: 'docker',
          image: 'trusted/server',
          memoryLimit: '128m',
          cpuLimit: '1',
          pidsLimit: 32,
          tmpfsLimit: '64m',
          port: 8080,
          requestTimeoutMs: 1000,
          healthcheck: '/',
          readinessTimeout: 30,
          writablePaths: [],
          maxRequestBytes: 1024,
          maxResponseBytes: 1024,
          maxRequests: 10,
          requestsPerSecond: 10,
        },
      },
    } as unknown as WrapperConfig;
    requestBroker.mockReset().mockResolvedValue({ status: 'ok' });
    execa.mockReset().mockImplementation(async (_binary: string, args: string[]) => {
      if (args.includes('context') && args.includes('show')) {
        return { exitCode: 0, stdout: 'kept-context' };
      }
      if (args.includes('context') && args.includes('inspect')) {
        return { exitCode: 0, stdout: JSON.stringify({ Host: 'unix:///var/run/docker.sock' }) };
      }
      if (args.includes('ps')) return { exitCode: 0, stdout: '' };
      if (args.includes('image') && args.includes('inspect')) return { exitCode: 0, stdout: '0' };
      if (args.includes('create')) return { exitCode: 0, stdout: containerId };
      return { exitCode: 0, stdout: '' };
    });
    spawn.mockClear();
  });

  afterEach(async () => {
    await stopServerEnclave(config);
    jest.restoreAllMocks();
    if (previousDockerConfig === undefined) delete process.env.DOCKER_CONFIG;
    else process.env.DOCKER_CONFIG = previousDockerConfig;
    if (previousDockerHost === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = previousDockerHost;
    if (previousDockerContext === undefined) delete process.env.DOCKER_CONTEXT;
    else process.env.DOCKER_CONTEXT = previousDockerContext;
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('kills a Docker export when its output consumer closes early', async () => {
    const child = new EventEmitter();
    const kill = jest.fn(() => {
      process.nextTick(() => child.emit('close', null, 'SIGKILL'));
      return true;
    });
    Object.assign(child, {
      exitCode: null,
      signalCode: null,
      stdout: new PassThrough(),
      kill,
    });
    spawn.mockImplementationOnce(() => child);
    const output = new PassThrough();
    const exported = exportServerImageToStream('docker', ['export'], {}, output, 1000);
    output.destroy();
    await expect(exported).rejects.toThrow(/Failed to export server image/);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  describe('Cloud Hypervisor', () => {
    beforeEach(() => {
      config.enclaves = normalizeEnclavesConfig([{ server: {
        image: `ghcr.io/example/server@sha256:${containerId}`, port: 8080, healthcheck: '/',
      } }]);
    });

    it('keeps server overrides local to each paired VM fixture', () => {
      const custom = makeCloudHypervisorEnclaves({ port: 9090 });
      const defaults = makeCloudHypervisorEnclaves();
      expect(custom?.server?.port).toBe(9090);
      expect(defaults?.server?.port).toBe(8080);
      expect(custom?.server?.browser).not.toBe(defaults?.server?.browser);
    });

    it('rejects missing artifacts without falling back to Docker', async () => {
      await expect(startServerEnclave(config, paths)).rejects.toThrow(/pinned kernel/);
      expect(execa.mock.calls.some(([, args]) => args.includes('create') || args.includes('start'))).toBe(false);
      expect(fs.existsSync(path.join(paths.root, 'server-instance.json'))).toBe(false);
    });

    it('passes the lifecycle facade exporting the cleanup registry to the VM watchdog', async () => {
      const tools = { ip: '/trusted/ip', umount: '/trusted/umount' } as CloudHypervisorNonDockerHostToolPaths;
      jest.spyOn(serverVm, 'startServerVm').mockImplementation(async (_config, _runId, arm) => {
        await arm(tools);
        return { connect: jest.fn(), stop: jest.fn() };
      });
      await startServerEnclave(config, paths);

      const args = spawn.mock.calls[0][1] as string[];
      expect(args.slice(-3)).toEqual([String(process.pid), JSON.stringify(tools), require.resolve('./server-lifecycle')]);
      expect(jest.requireActual(args[args.length - 1]).DurableCloudHypervisorCleanupRegistry)
        .toBe(DurableCloudHypervisorCleanupRegistry);
    });

    it('shares readiness and broker handling but uses only the VM transport', async () => {
      const vm = { connect: jest.fn(), stop: jest.fn(async () => undefined) };
      jest.spyOn(serverVm, 'startServerVm').mockResolvedValue(vm);
      await expect(assertCloudHypervisorEnclaveLifecycleReady(config)).rejects.toThrow(/not ready/);
      await startServerEnclave(config, paths);
      await expect(assertCloudHypervisorEnclaveLifecycleReady(config)).resolves.toBeUndefined();
      expect(jest.requireMock('./server-http').ServerHttpBroker).toHaveBeenCalledWith(config.enclaves!.server, vm.connect);
      expect(execa.mock.calls.some(([, args]) => args.includes('create') || args.includes('start'))).toBe(false);
      await stopServerEnclave(config);
      await expect(assertCloudHypervisorEnclaveLifecycleReady(config)).rejects.toThrow(/not ready/);
      expect(vm.stop).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(path.join(paths.hostExecutorDir, 'http.sock'))).toBe(false);
    });

    it('rejects readiness when the VM service stops responding or stops during the probe', async () => {
      const vm = { connect: jest.fn(), stop: jest.fn(async () => undefined) };
      jest.spyOn(serverVm, 'startServerVm').mockResolvedValue(vm);
      await startServerEnclave(config, paths);
      const Broker = jest.requireMock('./server-http').ServerHttpBroker as jest.Mock;
      const healthy = Broker.mock.results[Broker.mock.results.length - 1].value.healthy as jest.Mock;
      healthy.mockResolvedValueOnce(false);
      await expect(assertCloudHypervisorEnclaveLifecycleReady(config)).rejects.toThrow(/not ready/);
      const probe = deferred<boolean>();
      healthy.mockReturnValueOnce(probe.promise);
      const ready = assertCloudHypervisorEnclaveLifecycleReady(config);
      await stopServerEnclave(config);
      probe.resolve(true);
      await expect(ready).rejects.toThrow();
    });

    it('orchestrates a paired browser enclave with proxy socket, receipts, watchdog browserRunId, and reverse teardown', async () => {
      const httpMod = jest.requireActual<typeof import('http')>('http');
      const netMod = jest.requireActual<typeof import('net')>('net');
      const mockControl = httpMod.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200).end('ok');
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>(resolve => mockControl.listen(0, '127.0.0.1', () => resolve()));
      const controlPort = (mockControl.address() as { port: number }).port;

      config.enclaves = makeCloudHypervisorEnclaves();

      const order: string[] = [];
      const tools = { ip: '/trusted/ip', umount: '/trusted/umount' } as CloudHypervisorNonDockerHostToolPaths;
      const serverVmHandle = {
        connect: jest.fn(),
        stop: jest.fn(async () => { order.push('server-stop'); }),
      };
      const shortDir = fs.mkdtempSync(path.join(workDir, 'awf-bv-'));
      const shortHostExecutorDir = path.join(shortDir, 'he');
      fs.mkdirSync(shortHostExecutorDir, { recursive: true, mode: 0o700 });
      const testPaths = { ...paths, hostExecutorDir: shortHostExecutorDir };
      const browserVmHandle = {
        connect: jest.fn(() => {
          const stream = netMod.connect(controlPort, '127.0.0.1');
          const settled = new Promise<void>(resolve => stream.once('close', () => resolve()));
          return { stream, settled };
        }),
        vsockSocketPath: path.join(shortDir, 'vsock.sock'),
        stop: jest.fn(async () => { order.push('browser-stop'); }),
      };
      jest.spyOn(serverVm, 'startServerVm').mockImplementation(async (_cfg, _runId, arm) => {
        await arm(tools);
        return serverVmHandle;
      });
      const startBrowserSpy = jest.spyOn(serverVm, 'startBrowserVm').mockImplementation(
        async (_cfg, _browserRunId, _stage, _checkActive, beforeBoot) => {
          if (beforeBoot) {
            await beforeBoot({
              vsockSocketPath: browserVmHandle.vsockSocketPath,
              vmmIdentity: { uid: process.getuid!(), gid: process.getgid!() },
            });
          }
          return browserVmHandle;
        },
      );

      try {
        config.auditDir = path.join(workDir, 'exported-audit');
        await startServerEnclave(config, testPaths);
        await expect(assertCloudHypervisorEnclaveLifecycleReady(config)).resolves.toBeUndefined();

        expect(startBrowserSpy).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(path.join(testPaths.hostExecutorDir, 'browser.sock'))).toBe(true);
        expect(fs.existsSync(`${browserVmHandle.vsockSocketPath}_5003`)).toBe(true);
        expect(fs.existsSync(path.join(testPaths.auditDir, 'browser-receipt-public-key.pem'))).toBe(true);
        const metadata = JSON.parse(fs.readFileSync(path.join(testPaths.root, 'server-instance.json'), 'utf8'));
        expect(metadata.browserRunId).toMatch(/^[a-f0-9]{32}$/);
        expect(metadata.hostExecutorAuditLogPath).toBe(path.join(testPaths.auditDir, 'enclave-host-executor.jsonl'));
        const watchdogArgs = spawn.mock.calls[0][1] as string[];
        expect(watchdogArgs[watchdogArgs.length - 1]).toBe(metadata.browserRunId);

        await stopServerEnclave(config);
        expect(order).toEqual(['browser-stop', 'server-stop']);
        const audit = path.join(testPaths.auditDir, 'enclave-host-executor.jsonl');
        const records = readPrivateAudit(audit).trim().split('\n').map(line => JSON.parse(line).detail);
        expect(records).toMatchObject([
          { browserRunId: metadata.browserRunId, stage: 'vm_boot', status: 'started' },
          { stage: 'vm_readiness', deadline: expect.any(Number) },
          { stage: 'vm_readiness', status: 'ready' },
          { stage: 'cleanup', status: 'started' },
          { browserRunId: metadata.browserRunId, stage: 'cleanup', status: 'complete' },
        ]);
        expect(fs.existsSync(path.join(config.auditDir, 'enclave-host-executor.jsonl'))).toBe(false);
        expect(fs.existsSync(`${browserVmHandle.vsockSocketPath}_5003`)).toBe(false);
        expect(fs.existsSync(path.join(testPaths.hostExecutorDir, 'browser.sock'))).toBe(false);
      } finally {
        await new Promise<void>(resolve => mockControl.close(() => resolve()));
        fs.rmSync(shortDir, { recursive: true, force: true });
      }
    });

    it('awaits an in-progress browser VM boot before completing shutdown', async () => {
      const tools = { ip: '/trusted/ip', umount: '/trusted/umount' } as CloudHypervisorNonDockerHostToolPaths;
      const serverVmHandle = { connect: jest.fn(), stop: jest.fn(async () => undefined) };
      const browserVmHandle = { connect: jest.fn(), vsockSocketPath: '/unused/vsock.sock', stop: jest.fn(async () => undefined) };
      const browserCreation = deferred<typeof browserVmHandle>();
      const browserStarted = deferred<void>();
      config.enclaves = makeCloudHypervisorEnclaves();
      jest.spyOn(serverVm, 'startServerVm').mockImplementation(async (_cfg, _runId, arm) => {
        await arm(tools);
        return serverVmHandle;
      });
      jest.spyOn(serverVm, 'startBrowserVm').mockImplementation(() => {
        browserStarted.resolve();
        return browserCreation.promise;
      });

      const starting = startServerEnclave(config, paths);
      await browserStarted.promise;
      let stopped = false;
      const stopping = stopServerEnclave(config).then(() => { stopped = true; });
      await new Promise(resolve => setImmediate(resolve));
      expect(stopped).toBe(false);
      expect(serverVmHandle.stop).not.toHaveBeenCalled();

      browserCreation.resolve(browserVmHandle);
      await stopping;
      await expect(starting).rejects.toThrow(/expired during startup/);
      expect(browserVmHandle.stop).toHaveBeenCalledTimes(1);
      expect(serverVmHandle.stop).toHaveBeenCalledTimes(1);
      const audit = fs.readFileSync(path.join(paths.auditDir, 'enclave-host-executor.jsonl'), 'utf8')
        .trim().split('\n').map(line => JSON.parse(line).detail);
      expect(audit).toContainEqual(expect.objectContaining({
        stage: 'vm_boot', status: 'error', reason: 'startup_failed',
      }));
      expect(audit).not.toContainEqual(expect.objectContaining({
        stage: 'vm_readiness', status: 'error',
      }));
      const exportedAuditPath = path.join(workDir, 'audit', 'enclave-host-executor.jsonl');
      expect(fs.readFileSync(exportedAuditPath, 'utf8')).toContain('"stage":"vm_boot","status":"error"');
    });

    it('retains the watchdog and metadata when stopping the browser VM fails', async () => {
      const httpMod = jest.requireActual<typeof import('http')>('http');
      const netMod = jest.requireActual<typeof import('net')>('net');
      const mockControl = httpMod.createServer((req, res) => {
        if (req.url === '/health') res.writeHead(200).end('ok');
        else res.writeHead(404).end();
      });
      await new Promise<void>(resolve => mockControl.listen(0, '127.0.0.1', () => resolve()));
      const controlPort = (mockControl.address() as { port: number }).port;
      const tools = { ip: '/trusted/ip', umount: '/trusted/umount' } as CloudHypervisorNonDockerHostToolPaths;
      const serverVmHandle = { connect: jest.fn(), stop: jest.fn(async () => undefined) };
      const browserVmHandle = {
        connect: jest.fn(() => {
          const stream = netMod.connect(controlPort, '127.0.0.1');
          const settled = new Promise<void>(resolve => stream.once('close', () => resolve()));
          return { stream, settled };
        }),
        vsockSocketPath: path.join(workDir, 'vsock.sock'),
        stop: jest.fn(async () => { throw new Error('browser VM stop failed'); }),
      };
      config.enclaves = makeCloudHypervisorEnclaves();
      jest.spyOn(serverVm, 'startServerVm').mockImplementation(async (_cfg, _runId, arm) => {
        await arm(tools);
        return serverVmHandle;
      });
      jest.spyOn(serverVm, 'startBrowserVm').mockImplementation(
        async (_cfg, _browserRunId, _stage, _checkActive, beforeBoot) => {
          await beforeBoot?.({
            vsockSocketPath: browserVmHandle.vsockSocketPath,
            vmmIdentity: { uid: process.getuid!(), gid: process.getgid!() },
          });
          return browserVmHandle;
        },
      );
      const watchdog = Object.assign(new EventEmitter(), {
        pid: 42424,
        exitCode: null,
        signalCode: null,
        unref: jest.fn(),
        stdout: new PassThrough(),
      });
      spawn.mockImplementationOnce(() => {
        process.nextTick(() => watchdog.stdout.write('READY'));
        return watchdog;
      });
      const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true);

      try {
        await startServerEnclave(config, paths);
        await expect(stopServerEnclave(config)).rejects.toThrow('browser VM stop failed');
        expect(browserVmHandle.stop).toHaveBeenCalledTimes(1);
        expect(killSpy).not.toHaveBeenCalledWith(-42424, 'SIGTERM');
        expect(fs.existsSync(path.join(paths.root, 'server-instance.json'))).toBe(true);
        expect(fs.existsSync(`${browserVmHandle.vsockSocketPath}_5003`)).toBe(false);
      } finally {
        killSpy.mockRestore();
        await new Promise<void>(resolve => mockControl.close(() => resolve()));
      }
    });

    it('exports a single readiness timeout after browser boot and stops both VMs', async () => {
      config.enclaves = makeCloudHypervisorEnclaves();
      config.auditDir = path.join(workDir, 'exported-audit');
      const server = { connect: jest.fn(), stop: jest.fn(async () => undefined) };
      const browser = { connect: jest.fn(), stop: jest.fn(async () => undefined), vsockSocketPath: 'unused' };
      jest.spyOn(serverVm, 'startServerVm').mockResolvedValue(server);
      jest.spyOn(serverVm, 'startBrowserVm').mockResolvedValue(browser);
      jest.spyOn(BrowserControlBroker.prototype, 'healthy').mockRejectedValue(new Error('probe timed out'));

      await expect(startServerEnclave(config, paths)).rejects.toThrow('probe timed out');
      expect(browser.stop).toHaveBeenCalledTimes(1);
      expect(server.stop).toHaveBeenCalledTimes(1);
      const audit = readPrivateAudit(path.join(config.auditDir, 'enclave-host-executor.jsonl'));
      const errors = audit.trim().split('\n').map(line => JSON.parse(line).detail)
        .filter(detail => detail.status === 'error');
      expect(errors).toEqual([expect.objectContaining({ stage: 'vm_readiness', reason: 'timeout' })]);
    });

    it('retains recovery state when browser VM startup rejects without a handle', async () => {
      const tools = { ip: '/trusted/ip', umount: '/trusted/umount' } as CloudHypervisorNonDockerHostToolPaths;
      const serverVmHandle = { connect: jest.fn(), stop: jest.fn(async () => undefined) };
      config.auditDir = path.join(workDir, 'exported-audit');
      config.enclaves = makeCloudHypervisorEnclaves();
      jest.spyOn(serverVm, 'startServerVm').mockImplementation(async (_cfg, _runId, arm) => {
        await arm(tools);
        return serverVmHandle;
      });
      jest.spyOn(serverVm, 'startBrowserVm').mockRejectedValue(new Error('browser VM startup failed'));
      const watchdog = Object.assign(new EventEmitter(), {
        pid: 42425,
        exitCode: null,
        signalCode: null,
        unref: jest.fn(),
        stdout: new PassThrough(),
      });
      spawn.mockImplementationOnce(() => {
        process.nextTick(() => watchdog.stdout.write('READY'));
        return watchdog;
      });
      const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true);

      try {
        await expect(startServerEnclave(config, paths)).rejects.toThrow('browser VM startup failed');
        expect(serverVmHandle.stop).toHaveBeenCalledTimes(1);
        expect(killSpy).not.toHaveBeenCalledWith(-42425, 'SIGTERM');
        const auditPath = path.join(paths.auditDir, 'enclave-host-executor.jsonl');
        const metadata = JSON.parse(fs.readFileSync(path.join(paths.root, 'server-instance.json'), 'utf8'));
        expect(metadata.hostExecutorAuditLogPath).toBe(auditPath);
        expect(fs.existsSync(path.join(paths.root, 'server-instance.json'))).toBe(true);
        expect(fs.existsSync(auditPath)).toBe(true);
        const audit = fs.readFileSync(auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line).detail);
        expect(audit).toContainEqual(expect.objectContaining({
          stage: 'vm_boot', status: 'error', reason: 'startup_failed',
        }));
        expect(audit).toContainEqual(expect.objectContaining({
          stage: 'cleanup', status: 'error', reason: 'vm_cleanup_unconfirmed',
        }));
        expect(audit).not.toContainEqual(expect.objectContaining({
          stage: 'cleanup', status: 'complete',
        }));
        const exportedAudit = readPrivateAudit(path.join(config.auditDir, 'enclave-host-executor.jsonl'));
        expect(exportedAudit).toContain('"stage":"vm_boot","status":"error","reason":"startup_failed"');
        expect(exportedAudit).toContain('"reason":"vm_cleanup_unconfirmed"');
      } finally {
        killSpy.mockRestore();
      }
    });
  });

  it('preserves repeated audit events without duplicating them on retry', () => {
    config.auditDir = path.join(workDir, 'exported-audit');
    const source = path.join(workDir, 'source.jsonl');
    const destination = path.join(config.auditDir, 'enclave-host-executor.jsonl');
    const event = '{"stage":"vm_boot"}\n';
    fs.writeFileSync(source, event, { mode: 0o600 });
    preserveHostExecutorAudit(config, source);
    fs.appendFileSync(source, event);
    preserveHostExecutorAudit(config, source);
    preserveHostExecutorAudit(config, source);
    expect(readPrivateAudit(destination)).toBe(event.repeat(2));
  });

  it('persists expiry metadata, pins the selected local endpoint, and runs a watchdog before create', async () => {
    await startServerEnclave(config, paths);
    const metadata = JSON.parse(fs.readFileSync(path.join(paths.root, 'server-instance.json'), 'utf8'));
    expect(metadata).toEqual(expect.objectContaining({
      version: 1,
      runId: 'b'.repeat(32),
      expiresAt: expect.any(Number),
      containerId,
    }));

    const createCall = execa.mock.calls.find(([, args]) => (args as string[]).includes('create'));
    expect(createCall).toBeDefined();
    const args = createCall![1] as string[];
    expect(args).toContain('--config');
    expect(args).toContain('--host');
    expect(args).toContain('unix:///var/run/docker.sock');
    expect(args).toContain('awf.enclave.server=true');
    expect(args).toContain(`awf.enclave.expires-at=${metadata.expiresAt}`);
    const sanitizedConfig = args[args.indexOf('--config') + 1];
    expect(JSON.parse(fs.readFileSync(path.join(sanitizedConfig, 'config.json'), 'utf8')))
      .toEqual({});

    const watchdogCall = spawn.mock.calls[0];
    expect(watchdogCall[0]).toBe(process.execPath);
    expect(watchdogCall[1][0]).toBe('-e');
    expect(watchdogCall[1][1]).toContain('--no-trunc');
    expect(watchdogCall[1][1]).toContain('reapExpiredServerRun');
    expect(watchdogCall[1]).toEqual(expect.arrayContaining([
      expect.stringContaining('while (true)'),
      '300',
      expect.any(String),
      'docker',
      'unix:///var/run/docker.sock',
      'b'.repeat(32),
      String(metadata.expiresAt),
    ]));
    expect(watchdogCall[2]).toEqual(expect.objectContaining({ detached: true }));

    const callOrder = execa.mock.calls.map(([, args]) => (args as string[]).join(' '));
    expect(callOrder.findIndex(args => args.includes('create'))).toBeGreaterThan(-1);
    expect(spawn.mock.invocationCallOrder[0]).toBeLessThan(
      execa.mock.invocationCallOrder.find((_, index) =>
        (execa.mock.calls[index][1] as string[]).includes('create'))!,
    );
  });

  it('does not start a container whose create finishes after its entry-time TTL', async () => {
    (config.enclaves!.server as { timeout: number }).timeout = 1;
    execa.mockImplementation(async (_binary: string, args: string[]) => {
      if (args.includes('context') && args.includes('show')) {
        return { exitCode: 0, stdout: 'kept-context' };
      }
      if (args.includes('context') && args.includes('inspect')) {
        return { exitCode: 0, stdout: JSON.stringify({ Host: 'unix:///var/run/docker.sock' }) };
      }
      if (args.includes('ps')) return { exitCode: 0, stdout: '' };
      if (args.includes('image') && args.includes('inspect')) return { exitCode: 0, stdout: '0' };
      if (args.includes('create')) {
        await new Promise(resolve => setTimeout(resolve, 1_100));
        return { exitCode: 0, stdout: containerId };
      }
      return { exitCode: 0, stdout: '' };
    });

    await expect(startServerEnclave(config, paths)).rejects.toThrow(/TTL expired during startup/);
    expect(execa.mock.calls.some(([, args]) => (args as string[]).includes('start'))).toBe(false);
  });

  it('leaves failed TTL cleanup eligible for the next expired-container sweep', async () => {
    (config.enclaves!.server as { timeout: number }).timeout = 1;
    let containerPresent = false;
    let removals = 0;
    let expiredAt = 0;
    execa.mockImplementation(async (_binary: string, args: string[]) => {
      if (args.includes('context') && args.includes('show')) {
        return { exitCode: 0, stdout: 'kept-context' };
      }
      if (args.includes('context') && args.includes('inspect')) {
        return { exitCode: 0, stdout: JSON.stringify({ Host: 'unix:///var/run/docker.sock' }) };
      }
      if (args.includes('ps')) return { exitCode: 0, stdout: containerPresent ? containerId : '' };
      if (args.includes('image') && args.includes('inspect')) return { exitCode: 0, stdout: '0' };
      if (args.includes('inspect') && args.includes('--format')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            'awf.enclave.server': 'true',
            'awf.enclave.expires-at': String(expiredAt),
          }),
        };
      }
      if (args.includes('create')) {
        containerPresent = true;
        return { exitCode: 0, stdout: containerId };
      }
      if (args.includes('rm')) {
        removals++;
        if (removals === 1) return { exitCode: 1, stderr: 'daemon unavailable' };
        containerPresent = false;
        return { exitCode: 0, stdout: '' };
      }
      return { exitCode: 0, stdout: '' };
    });

    await startServerEnclave(config, paths);
    expiredAt = JSON.parse(fs.readFileSync(path.join(paths.root, 'server-instance.json'), 'utf8')).expiresAt;
    const cleanupDeadline = Date.now() + 2_000;
    while (removals === 0 && Date.now() < cleanupDeadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(removals).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 20));

    await startServerEnclave(config, paths);
    expect(removals).toBe(2);
    expect(execa.mock.calls.filter(([, args]) => (args as string[]).includes('create'))).toHaveLength(2);
  });

  it('passes client cancellation to the broker and waits for its relay promise to settle', async () => {
    await startServerEnclave(config, paths);
    const socketPath = path.join(paths.hostExecutorDir, 'http.sock');
    const relay = deferred<unknown>();
    let signal: AbortSignal | undefined;
    requestBroker.mockImplementation((_input: unknown, passedSignal: AbortSignal) => {
      signal = passedSignal;
      return relay.promise;
    });
    const request = startAbortedPost(socketPath);
    const deadline = Date.now() + 2_000;
    while (!signal && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    expect(signal).toBeDefined();
    request.destroy();
    const abortDeadline = Date.now() + 2_000;
    while (!signal?.aborted && Date.now() < abortDeadline) await new Promise(resolve => setTimeout(resolve, 10));
    expect(signal?.aborted).toBe(true);

    let settled = false;
    requestBroker.mock.results[0].value.finally(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    relay.resolve({ status: 'ok' });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(settled).toBe(true);
  });

  it('serializes safe broker errors and enforces the 1 MiB host request cap', async () => {
    await startServerEnclave(config, paths);
    const socketPath = path.join(paths.hostExecutorDir, 'http.sock');
    const BrokerError = jest.requireMock('./server-http').ServerHttpBrokerError as new (reason: string) => Error;
    requestBroker.mockRejectedValueOnce(new BrokerError('rate_limited'));
    await expect(post(socketPath, '{"path":"/"}')).resolves.toEqual({
      status: 429,
      body: JSON.stringify({ status: 'error', reason: 'rate_limited' }),
    });

    await expect(post(socketPath, 'null'.padEnd(1024 * 1024))).resolves.toMatchObject({ status: 200 });
    expect(requestBroker).toHaveBeenLastCalledWith(null, expect.any(AbortSignal));

    requestBroker.mockClear();
    await expect(post(socketPath, '{')).resolves.toEqual({
      status: 400,
      body: JSON.stringify({ status: 'error', reason: 'invalid_request' }),
    });
    expect(requestBroker).not.toHaveBeenCalled();

    await expect(post(socketPath, JSON.stringify({ data: 'x'.repeat(1024 * 1024) })))
      .resolves.toEqual({
        status: 413,
        body: JSON.stringify({ status: 'error', reason: 'invalid_request' }),
      });
    expect(requestBroker).not.toHaveBeenCalled();
  });

  it('preserves the startup failure when container cleanup also fails', async () => {
    execa.mockImplementation(async (_binary: string, args: string[]) => {
      if (args.includes('context') && args.includes('show')) {
        return { exitCode: 0, stdout: 'kept-context' };
      }
      if (args.includes('context') && args.includes('inspect')) {
        return { exitCode: 0, stdout: JSON.stringify({ Host: 'unix:///var/run/docker.sock' }) };
      }
      if (args.includes('ps')) return { exitCode: 0, stdout: '' };
      if (args.includes('image') && args.includes('inspect')) return { exitCode: 0, stdout: '0' };
      if (args.includes('create')) return { exitCode: 0, stdout: containerId };
      if (args.includes('start')) throw new Error('startup failed');
      if (args.includes('rm')) throw new Error('cleanup failed');
      return { exitCode: 0, stdout: '' };
    });

    await expect(startServerEnclave(config, paths)).rejects.toThrow('startup failed');
    expect(fs.existsSync(path.join(paths.root, 'server-instance.json'))).toBe(true);
  });

  it('rejects remote, TLS TCP, or prefixed Docker targets and invalid context endpoints', async () => {
    config.dockerHostPathPrefix = '/host';
    await expect(startServerEnclave(config, paths)).rejects.toThrow(/local Docker daemon/);
    delete config.dockerHostPathPrefix;

    process.env.DOCKER_HOST = 'tcp://192.0.2.1:2375';
    await expect(startServerEnclave(config, paths)).rejects.toThrow(/local Docker daemon/);

    process.env.DOCKER_HOST = 'tcp://127.0.0.1:2376';
    process.env.DOCKER_TLS_VERIFY = '1';
    try {
      await expect(startServerEnclave(config, paths)).rejects.toThrow(/TLS-dependent TCP/);
    } finally {
      delete process.env.DOCKER_TLS_VERIFY;
      delete process.env.DOCKER_HOST;
    }

    execa.mockImplementationOnce(async () => ({ exitCode: 0, stdout: 'kept-context' }))
      .mockImplementationOnce(async () => ({ exitCode: 0, stdout: 'not-json' }));
    await expect(startServerEnclave(config, paths)).rejects.toThrow(/context endpoint/);

    execa.mockImplementationOnce(async () => ({ exitCode: 0, stdout: 'kept-context' }))
      .mockImplementationOnce(async () => ({ exitCode: 0, stdout: JSON.stringify({ Host: 'tcp://10.0.0.5:2375' }) }));
    await expect(startServerEnclave(config, paths)).rejects.toThrow(/local Docker daemon/);
  });

  it('pulls missing images and rejects images declaring writable volumes', async () => {
    let inspects = 0;
    execa.mockImplementation(async (_binary: string, args: string[]) => {
      if (args.includes('context') && args.includes('show')) return { exitCode: 0, stdout: 'kept-context' };
      if (args.includes('context') && args.includes('inspect')) {
        return { exitCode: 0, stdout: JSON.stringify({ Host: 'unix:///var/run/docker.sock' }) };
      }
      if (args.includes('ps')) return { exitCode: 0, stdout: '' };
      if (args.includes('image') && args.includes('inspect')) {
        inspects++;
        return inspects === 1 ? { exitCode: 1, stdout: '' } : { exitCode: 0, stdout: '1' };
      }
      return { exitCode: 0, stdout: '' };
    });

    await expect(startServerEnclave(config, paths)).rejects.toThrow(/writable volumes/);
    expect(execa.mock.calls.some(([, args]) => (args as string[]).includes('pull'))).toBe(true);
  });

  it('returns 404 on unknown routes, 502 on unexpected broker errors, and connects via busybox relay', async () => {
    await startServerEnclave(config, paths);
    const socketPath = path.join(paths.hostExecutorDir, 'http.sock');

    const notFound = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ socketPath, method: 'GET', path: '/other' }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.once('error', reject);
      req.end();
    });
    expect(notFound.status).toBe(404);

    requestBroker.mockRejectedValueOnce(new Error('unexpected failure'));
    await expect(post(socketPath, '{"path":"/"}')).resolves.toEqual({
      status: 502,
      body: JSON.stringify({ status: 'error', reason: 'request_failed' }),
    });

    const BrokerCtor = jest.requireMock('./server-http').ServerHttpBroker as jest.Mock;
    const connectFn = BrokerCtor.mock.calls[BrokerCtor.mock.calls.length - 1][1] as (
      ms: number,
    ) => { stream: unknown; settled: Promise<void> };
    const relayChild = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stdin: new PassThrough(),
      kill: jest.fn(),
    });
    spawn.mockImplementationOnce(() => relayChild);
    const { stream, settled } = connectFn(1500);
    expect(spawn).toHaveBeenLastCalledWith(
      'docker',
      expect.arrayContaining(['exec', '-i', containerId, '/busybox', 'nc', '127.0.0.1', '8080']),
      expect.objectContaining({ timeout: 1500 }),
    );
    (stream as EventEmitter).emit('close');
    expect(relayChild.kill).toHaveBeenCalled();
    relayChild.emit('close', 0);
    await expect(settled).resolves.toBeUndefined();

    const errorChild = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stdin: new PassThrough(),
      kill: jest.fn(),
    });
    spawn.mockImplementationOnce(() => errorChild);
    const failed = connectFn(1500);
    (failed.stream as EventEmitter).on('error', () => undefined);
    errorChild.emit('error', new Error('exec failed'));
    await expect(failed.settled).rejects.toThrow('exec failed');
    await expect(failed.settled).rejects.toBeInstanceOf(jest.requireActual('./server-http').ServerHttpConnectError);
  });

  it('handles watchdog readiness failure, early exit cleanup, sweep errors, and readiness retry', async () => {
    process.env.DOCKER_HOST = 'unix:///var/run/docker.sock';
    const failWatchdog = Object.assign(new EventEmitter(), {
      exitCode: 1,
      signalCode: null,
      unref: jest.fn(),
      stdout: new PassThrough(),
    });
    spawn.mockImplementationOnce(() => {
      process.nextTick(() => failWatchdog.emit('exit', 1));
      return failWatchdog;
    });
    await expect(startServerEnclave(config, paths)).rejects.toThrow(/exited before readiness/);

    execa.mockImplementationOnce(async () => ({ exitCode: 1, stdout: '' }));
    await expect(startServerEnclave(config, paths)).rejects.toThrow(/Failed to list orphaned/);

    const BrokerCtor = jest.requireMock('./server-http').ServerHttpBroker as jest.Mock;
    const healthy = jest.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    BrokerCtor.mockImplementationOnce(() => ({
      healthy,
      request: (...args: unknown[]) => requestBroker(...args),
    }));
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true);
    const liveWatchdog = Object.assign(new EventEmitter(), {
      pid: 42424,
      exitCode: null,
      signalCode: null,
      unref: jest.fn(),
      stdout: new PassThrough(),
    });
    spawn.mockImplementationOnce(() => {
      process.nextTick(() => {
        liveWatchdog.emit('spawn');
        liveWatchdog.stdout.write('READY');
      });
      return liveWatchdog;
    });
    try {
      await startServerEnclave(config, paths);
      expect(healthy).toHaveBeenCalledTimes(2);
      liveWatchdog.emit('exit', 1);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(killSpy).toHaveBeenCalledWith(-42424, 'SIGTERM');
    } finally {
      killSpy.mockRestore();
    }
  });

  it('rejects sweep inspect and rm failures', async () => {
    process.env.DOCKER_HOST = 'unix:///var/run/docker.sock';
    execa.mockImplementationOnce(async () => ({ exitCode: 0, stdout: containerId }))
      .mockImplementationOnce(async () => ({ exitCode: 1, stdout: '' }));
    await expect(startServerEnclave(config, paths)).rejects.toThrow(/Failed to inspect orphaned/);

    execa.mockImplementationOnce(async () => ({ exitCode: 0, stdout: containerId }))
      .mockImplementationOnce(async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ 'awf.enclave.server': 'true', 'awf.enclave.expires-at': '1' }),
      }))
      .mockImplementationOnce(async () => ({ exitCode: 1, stderr: 'permission denied' }));
    await expect(startServerEnclave(config, paths)).rejects.toThrow(/Failed to remove expired/);
  });

  it('mounts configured writable_paths with tmpfs_limit and enforces readiness_timeout', async () => {
    const serverCfg = config.enclaves!.server as {
      tmpfsLimit: string;
      writablePaths: string[];
      readinessTimeout: number;
    };
    serverCfg.tmpfsLimit = '256m';
    serverCfg.writablePaths = ['/app/data', '/var/cache/app'];
    await startServerEnclave(config, paths);
    const createCall = execa.mock.calls.find(([, args]) => (args as string[]).includes('create'));
    const createArgs = createCall![1] as string[];
    expect(createArgs).toEqual(expect.arrayContaining([
      '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=256m',
      '--tmpfs', '/app/data:rw,nosuid,nodev,noexec,size=256m',
      '--tmpfs', '/var/cache/app:rw,nosuid,nodev,noexec,size=256m',
    ]));
    await stopServerEnclave(config);

    serverCfg.readinessTimeout = 1;
    const BrokerCtor = jest.requireMock('./server-http').ServerHttpBroker as jest.Mock;
    BrokerCtor.mockImplementationOnce(() => ({
      healthy: jest.fn(async () => false),
      request: (...args: unknown[]) => requestBroker(...args),
    }));
    await expect(startServerEnclave(config, paths)).rejects.toThrow(/readiness timed out/);
  });
});
