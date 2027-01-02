/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock shapes for hand-rolled collaborators */
import { createHash } from 'crypto';

const mockRm = jest.fn();
jest.mock('fs', () => ({
  promises: { rm: (...args: unknown[]) => mockRm(...args) },
}));

const mockExeca = jest.fn();
jest.mock('execa', () => ({
  __esModule: true,
  default: (...args: unknown[]) => mockExeca(...args),
}));

const mockPreflight = jest.fn();
jest.mock('../cloud-hypervisor/preflight', () => ({
  runCloudHypervisorPreflight: (...args: unknown[]) => mockPreflight(...args),
}));

const mockManagerInstances: any[] = [];
const mockResolveDeps = jest.fn();
jest.mock('../cloud-hypervisor/manager', () => ({
  CloudHypervisorManager: jest.fn().mockImplementation((...args: unknown[]) => {
    const instance: any = {
      args,
      paths: { vsockSocketPath: '/tmp/vsock.sock' },
      vmmIdentity: { uid: 1001, gid: 1002 },
      adoptPreRegisteredCleanupRecord: jest.fn(),
      start: jest.fn().mockResolvedValue(undefined),
      startInstance: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      completeCleanupRecord: jest.fn().mockResolvedValue(undefined),
    };
    mockManagerInstances.push(instance);
    return instance;
  }),
  createCloudHypervisorRunPaths: jest.fn(() => ({ vsockSocketPath: '/tmp/vsock.sock' })),
  resolveCloudHypervisorManagerDependencies: (...args: unknown[]) => mockResolveDeps(...args),
}));

const mockConnectServerVsock = jest.fn();
jest.mock('./server-vsock', () => ({
  connectServerVsock: (...args: unknown[]) => mockConnectServerVsock(...args),
}));

jest.mock('./server-oci', () => ({
  serverResources: jest.fn(() => ({ memoryMib: 512, vcpuCount: 2, cpuQuotaMilli: 1000 })),
  browserResources: jest.fn(() => ({ memoryMib: 1024, vcpuCount: 2, cpuQuotaMilli: 2000 })),
}));

jest.mock('../logger', () => ({
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

import { logger } from '../logger';
import { startServerVm, startBrowserVm } from './server-cloud-hypervisor';

const SUPERVISOR_BYTES = Buffer.from('supervisor-binary awf.server=1 awf.browser=1');
const SUPERVISOR_DIGEST = createHash('sha256').update(SUPERVISOR_BYTES).digest('hex');

function makeConfig(overrides: Partial<any> = {}): any {
  return {
    workDir: '/tmp/awf-test',
    cloudHypervisor: {
      previewEnabled: true,
      rootfsPath: '/artifacts/rootfs.ext4',
    },
    enclaves: {
      server: {
        runtime: 'cloud-hypervisor',
        memoryLimit: '512m',
        cpuLimit: '2',
        browser: { runtime: 'cloud-hypervisor', memoryLimit: '1g', cpuLimit: '2' },
      },
    },
    ...overrides,
  };
}

function makeArtifacts(overrides: Partial<any> = {}) {
  return {
    cloudHypervisorBinary: '/usr/bin/cloud-hypervisor',
    artifactSnapshotDirectory: '/tmp/snapshot',
    rootfsPath: '/artifacts/rootfs.ext4',
    tools: { debugfs: '/usr/sbin/debugfs', ip: '/usr/sbin/ip' },
    artifactDigests: { supervisor: SUPERVISOR_DIGEST },
    ...overrides,
  };
}

function makeCleanupRecord() {
  return {
    captureArtifactSnapshot: jest.fn().mockResolvedValue(undefined),
    complete: jest.fn().mockResolvedValue(undefined),
  };
}

function makeStream() {
  return { end: jest.fn(), destroy: jest.fn() };
}

describe('server-cloud-hypervisor', () => {
  let cleanupRecord: ReturnType<typeof makeCleanupRecord>;
  let registry: { createPending: jest.Mock };
  let stageDisk: jest.Mock;
  let checkActive: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockManagerInstances.length = 0;
    mockRm.mockResolvedValue(undefined);
    cleanupRecord = makeCleanupRecord();
    registry = { createPending: jest.fn().mockResolvedValue(cleanupRecord) };
    mockResolveDeps.mockReturnValue({
      launch: jest.fn().mockResolvedValue(undefined),
      createRunPaths: undefined,
      cleanupRegistry: registry,
    });
    mockPreflight.mockImplementation(async (_runtime: unknown, hooks: any) => {
      await hooks.onArtifactSnapshotDirectoryCreated(
        '/tmp/snapshot',
        '/usr/bin/cloud-hypervisor',
        { ip: '/usr/sbin/ip', debugfs: '/usr/sbin/debugfs' },
      );
      return makeArtifacts();
    });
    mockExeca.mockResolvedValue({ stdout: SUPERVISOR_BYTES });
    stageDisk = jest.fn().mockResolvedValue(undefined);
    checkActive = jest.fn();
  });

  describe('startServerVm', () => {
    it('rejects when the server is not configured for cloud-hypervisor', async () => {
      const config = makeConfig({ enclaves: { server: { runtime: 'docker' } } });
      await expect(
        startServerVm(config, 'run-1', jest.fn(), stageDisk, checkActive),
      ).rejects.toThrow('Cloud Hypervisor server requires preview opt-in');
      expect(mockPreflight).not.toHaveBeenCalled();
    });

    it('rejects when enclaves config is missing entirely', async () => {
      const config = makeConfig({ enclaves: undefined });
      await expect(
        startServerVm(config, 'run-1', jest.fn(), stageDisk, checkActive),
      ).rejects.toThrow('Cloud Hypervisor server requires preview opt-in');
    });

    it('rejects when preview is not enabled and cleans up nothing', async () => {
      const config = makeConfig({ cloudHypervisor: { previewEnabled: false, rootfsPath: '/r' } });
      await expect(
        startServerVm(config, 'run-1', jest.fn(), stageDisk, checkActive),
      ).rejects.toThrow('Cloud Hypervisor server requires preview opt-in');
      expect(mockPreflight).not.toHaveBeenCalled();
    });

    it('starts the VM and returns stop/connect helpers on success', async () => {
      const arm = jest.fn().mockResolvedValue(undefined);
      const stream = makeStream();
      mockConnectServerVsock.mockReturnValue({ stream, settled: Promise.resolve() });

      const result = await startServerVm(makeConfig(), 'run-1', arm, stageDisk, checkActive);

      expect(registry.createPending).toHaveBeenCalledTimes(1);
      expect(cleanupRecord.captureArtifactSnapshot).toHaveBeenCalledWith('/tmp/snapshot');
      expect(arm).toHaveBeenCalledWith(expect.objectContaining({ ip: '/usr/sbin/ip' }));
      expect(mockManagerInstances[0].start).toHaveBeenCalled();
      expect(mockManagerInstances[0].startInstance).toHaveBeenCalled();
      expect(result.connect).toBeInstanceOf(Function);

      result.connect(750);
      expect(mockConnectServerVsock).toHaveBeenLastCalledWith('/tmp/vsock.sock', 750);
    });

    it('uses the server profile for a server-enclave kind', async () => {
      mockConnectServerVsock.mockReturnValue({ stream: makeStream(), settled: Promise.resolve() });
      await startServerVm(makeConfig(), 'run-2', jest.fn(), stageDisk, checkActive);
      const managerArgs = mockManagerInstances[0].args;
      const profile = managerArgs[4];
      expect(profile).toEqual(expect.objectContaining({
        kind: 'server-enclave',
        identity: { kind: 'server-enclave', ownerId: 'server', invocationId: 'run-2' },
        network: { mode: 'none' },
        rawOutput: 'discard',
        cpuQuotaMilli: 1000,
      }));
    });

    it('fails and cleans up when the supervisor digest does not match', async () => {
      mockExeca.mockResolvedValue({ stdout: Buffer.from('tampered awf.server=1') });
      await expect(
        startServerVm(makeConfig(), 'run-1', jest.fn(), stageDisk, checkActive),
      ).rejects.toThrow('requires the pinned server-capable awf-supervisor');
      expect(mockManagerInstances[0].start).not.toHaveBeenCalled();
      expect(mockRm).toHaveBeenCalledWith('/tmp/snapshot', { recursive: true, force: true });
      expect(mockManagerInstances[0].completeCleanupRecord).toHaveBeenCalled();
    });

    it('fails when the supervisor lacks the cmdline marker even with a matching digest', async () => {
      const bytes = Buffer.from('no marker here');
      mockExeca.mockResolvedValue({ stdout: bytes });
      mockPreflight.mockImplementation(async (_runtime: unknown, hooks: any) => {
        await hooks.onArtifactSnapshotDirectoryCreated('/tmp/snapshot', '/cbin', { ip: 'ip', debugfs: 'dbg' });
        return makeArtifacts({
          artifactDigests: { supervisor: createHash('sha256').update(bytes).digest('hex') },
        });
      });
      await expect(
        startServerVm(makeConfig(), 'run-1', jest.fn(), stageDisk, checkActive),
      ).rejects.toThrow('requires the pinned server-capable awf-supervisor');
    });

    it('propagates preflight failures and still runs cleanup for the pending record', async () => {
      mockPreflight.mockRejectedValue(new Error('preflight boom'));
      await expect(
        startServerVm(makeConfig(), 'run-1', jest.fn(), stageDisk, checkActive),
      ).rejects.toThrow('preflight boom');
      expect(mockExeca).not.toHaveBeenCalled();
      expect(mockManagerInstances).toHaveLength(0);
    });

    it('throws when preflight never invoked the snapshot hook', async () => {
      mockPreflight.mockResolvedValue(makeArtifacts());
      await expect(
        startServerVm(makeConfig(), 'run-1', jest.fn(), stageDisk, checkActive),
      ).rejects.toThrow('Cloud Hypervisor artifact cleanup was not registered');
    });

    it('logs but does not mask the original error when cleanup fails', async () => {
      mockExeca.mockResolvedValue({ stdout: Buffer.from('bad') });
      mockRm.mockRejectedValue(new Error('rm failed'));
      await expect(
        startServerVm(makeConfig(), 'run-1', jest.fn(), stageDisk, checkActive),
      ).rejects.toThrow('requires the pinned server-capable awf-supervisor');
      expect(logger.error).toHaveBeenCalledWith(
        'Server VM startup cleanup failed',
        expect.any(Error),
      );
    });

    it('aborts before boot when checkActive throws inside the launch wrapper', async () => {
      const deps = { launch: jest.fn(), createRunPaths: undefined, cleanupRegistry: registry };
      mockResolveDeps.mockReturnValue(deps);
      mockPreflight.mockImplementation(async (_runtime: unknown, hooks: any) => {
        await hooks.onArtifactSnapshotDirectoryCreated('/tmp/snapshot', '/cbin', { ip: 'ip', debugfs: 'dbg' });
        return makeArtifacts();
      });
      checkActive.mockImplementation(() => {
        throw new Error('run cancelled');
      });
      await expect(
        startServerVm(makeConfig(), 'run-1', jest.fn(), stageDisk, checkActive),
      ).rejects.toThrow('run cancelled');
      expect(mockManagerInstances[0].start).not.toHaveBeenCalled();
    });

    it('falls back to VMM stop when guest shutdown fails during cleanup', async () => {
      const stream = makeStream();
      mockConnectServerVsock.mockImplementation(() => ({
        stream,
        settled: Promise.reject(new Error('guest unreachable')),
      }));
      mockExeca.mockResolvedValue({ stdout: Buffer.from('bad') });
      await expect(
        startServerVm(makeConfig(), 'run-1', jest.fn(), stageDisk, checkActive),
      ).rejects.toThrow('requires the pinned');
      expect(stream.end).toHaveBeenCalledWith('SHUTDOWN\n');
      expect(mockManagerInstances[0].stop).toHaveBeenCalled();
    });
  });

  describe('startBrowserVm', () => {
    it('rejects when the browser is not configured for cloud-hypervisor', async () => {
      const config = makeConfig({ enclaves: { server: { runtime: 'cloud-hypervisor' } } });
      await expect(
        startBrowserVm(config, 'b-1', stageDisk, checkActive),
      ).rejects.toThrow('Cloud Hypervisor browser requires preview opt-in');
    });

    it('rejects when preview is disabled for the browser', async () => {
      const config = makeConfig({ cloudHypervisor: { previewEnabled: false, rootfsPath: '/r' } });
      await expect(
        startBrowserVm(config, 'b-1', stageDisk, checkActive),
      ).rejects.toThrow('requires preview opt-in');
      expect(mockPreflight).not.toHaveBeenCalled();
    });

    it('uses the browser profile and cmdline marker', async () => {
      mockConnectServerVsock.mockReturnValue({ stream: makeStream(), settled: Promise.resolve() });
      mockExeca.mockResolvedValue({ stdout: Buffer.from('awf.browser=1') });
      mockPreflight.mockImplementation(async (_runtime: unknown, hooks: any) => {
        await hooks.onArtifactSnapshotDirectoryCreated('/tmp/snapshot', '/cbin', { ip: 'ip', debugfs: 'dbg' });
        return makeArtifacts({
          artifactDigests: {
            supervisor: createHash('sha256').update(Buffer.from('awf.browser=1')).digest('hex'),
          },
        });
      });
      const beforeBoot = jest.fn().mockResolvedValue(undefined);
      const result = await startBrowserVm(makeConfig(), 'b-1', stageDisk, checkActive, beforeBoot);

      const profile = mockManagerInstances[0].args[4];
      expect(profile.kind).toBe('browser-enclave');
      expect(profile.identity).toEqual({ kind: 'browser-enclave', ownerId: 'browser', invocationId: 'b-1' });
      expect(beforeBoot).toHaveBeenCalledWith({
        vsockSocketPath: '/tmp/vsock.sock',
        vmmIdentity: { uid: 1001, gid: 1002 },
      });
      expect(result.vsockSocketPath).toBe('/tmp/vsock.sock');
    });

    it('fails when the VMM identity is missing before beforeBoot', async () => {
      mockExeca.mockResolvedValue({ stdout: Buffer.from('awf.browser=1') });
      mockPreflight.mockImplementation(async (_runtime: unknown, hooks: any) => {
        await hooks.onArtifactSnapshotDirectoryCreated('/tmp/snapshot', '/cbin', { ip: 'ip', debugfs: 'dbg' });
        return makeArtifacts({
          artifactDigests: {
            supervisor: createHash('sha256').update(Buffer.from('awf.browser=1')).digest('hex'),
          },
        });
      });
      const originalImpl = jest.requireMock('../cloud-hypervisor/manager').CloudHypervisorManager
        .getMockImplementation();
      jest.requireMock('../cloud-hypervisor/manager').CloudHypervisorManager.mockImplementationOnce(
        (...args: unknown[]) => {
          const instance = originalImpl(...args);
          instance.vmmIdentity = undefined;
          return instance;
        },
      );
      const beforeBoot = jest.fn();
      await expect(
        startBrowserVm(makeConfig(), 'b-1', stageDisk, checkActive, beforeBoot),
      ).rejects.toThrow('Cloud Hypervisor browser VMM identity is missing');
      expect(beforeBoot).not.toHaveBeenCalled();
    });

    it('does not call beforeBoot when none is supplied', async () => {
      mockConnectServerVsock.mockReturnValue({ stream: makeStream(), settled: Promise.resolve() });
      mockExeca.mockResolvedValue({ stdout: Buffer.from('awf.browser=1') });
      mockPreflight.mockImplementation(async (_runtime: unknown, hooks: any) => {
        await hooks.onArtifactSnapshotDirectoryCreated('/tmp/snapshot', '/cbin', { ip: 'ip', debugfs: 'dbg' });
        return makeArtifacts({
          artifactDigests: {
            supervisor: createHash('sha256').update(Buffer.from('awf.browser=1')).digest('hex'),
          },
        });
      });
      await expect(
        startBrowserVm(makeConfig(), 'b-1', stageDisk, checkActive),
      ).resolves.toBeDefined();
    });
  });
});
