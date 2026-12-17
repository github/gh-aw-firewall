import { constants, promises as fs } from 'fs';
import * as path from 'path';
import type { ExecaChildProcess } from 'execa';
import type {
  MicrovmNetworkLifecycle,
  MicrovmNetworkPlan,
} from '../microvm/network';
import { createMicrovmNetworkPlan } from '../microvm/network';
import type { MicrovmRootfsPreparer } from '../microvm/rootfs';
import type { CloudHypervisorApiClient } from './api-client';
import type { CloudHypervisorCgroup } from './launcher';
import type { VirtiofsdManager } from './virtiofsd';
import type { CloudHypervisorDirectoryExport } from './exports';
import type { CloudHypervisorEnclaveExportRole, CloudHypervisorEnclaveExportPlan } from './enclave-export-plan';
import {
  type CloudHypervisorManagerDependencies,
  type CloudHypervisorManagerNetworkConfig,
} from './manager';
import type {
  CloudHypervisorCleanupHandle,
  CloudHypervisorCleanupRegistry,
} from './cleanup-registry';
import type { CloudHypervisorVmmIdentityManager } from './vmm-identity';
import type { CloudHypervisorNetworkLifecycle } from './network-namespace';
import {
  cloudHypervisorHostTools as hostTools,
  createCloudHypervisorOptions as config,
} from './test-fixtures.test-utils';

const exportsConfig = [
  { tag: 'workspace', source: '/workspace', target: '/workspace', mode: 'rw' as const },
];

function rootfsPreparerMock(): MicrovmRootfsPreparer {
  return {
    rootfsImagePath: '/prepared/rootfs.ext4',
    prepare: jest.fn().mockResolvedValue('/prepared/rootfs.ext4'),
  } as unknown as MicrovmRootfsPreparer;
}

function virtiofsdManagerMock(): VirtiofsdManager {
  const devices = exportsConfig.map((item, index) => ({
    export: item,
    socketPath: `/run/virtiofs-${index}.sock`,
    logPath: `/run/virtiofs-${index}.log`,
    evidencePath: `/run/virtiofs-${index}-confinement.json`,
  }));
  return {
    start: jest.fn(async (exports: readonly CloudHypervisorDirectoryExport[]) => devices.map(
      (device, index) => ({ ...device, export: exports[index] }),
    )),
    stop: jest.fn().mockResolvedValue(undefined),
    getDiagnosticDevices: jest.fn(() => devices),
  } as unknown as VirtiofsdManager;
}

export function guestClientMock() {
  return {
    connect: jest.fn().mockResolvedValue(undefined),
    shutdown: jest.fn().mockResolvedValue(undefined),
    destroy: jest.fn(),
  };
}

function processMock(): ExecaChildProcess<string> {
  const child = Promise.resolve({ exitCode: 0 }) as unknown as ExecaChildProcess<string>;
  Object.assign(child, {
    exitCode: null,
    signalCode: null,
    killed: false,
    pid: 4242,
    kill: jest.fn(() => {
      Object.assign(child, { exitCode: 0, killed: true });
      return true;
    }),
  });
  return child;
}

function networkConfig(
  overrides: Partial<CloudHypervisorManagerNetworkConfig> = {},
): CloudHypervisorManagerNetworkConfig {
  return {
    infrastructureBridge: 'awfbr0',
    enableApiProxy: true,
    apiProxyIp: '172.30.0.30',
    ...overrides,
  };
}

function guestConfig() {
  return {
    exports: exportsConfig,
    supervisorBinaryPath: '/opt/awf-supervisor',
    supervisorSha256: 'a'.repeat(64),
  };
}

function enclaveExportPlan(
  role: CloudHypervisorEnclaveExportRole,
  entryId = role === 'script' ? 'script-entry' : 'agent-entry',
  invocationId = role === 'script' ? 'b'.repeat(32) : 'd'.repeat(32),
): CloudHypervisorEnclaveExportPlan {
  const seedsDir = '/trusted/seeds';
  const invocationsDir = '/trusted/invocations';
  const seedId = 'c'.repeat(32);
  const invocationHostDir = path.join(invocationsDir, entryId, invocationId);
  const exports: CloudHypervisorDirectoryExport[] = [
    { tag: 'enclave-seed', source: path.join(seedsDir, seedId), target: '/input-seed', mode: 'ro' },
    { tag: 'enclave-request', source: path.join(invocationHostDir, 'request'), target: '/input-request', mode: 'ro' },
    { tag: 'enclave-output', source: path.join(invocationHostDir, 'output'), target: '/output', mode: 'rw' },
    { tag: 'enclave-runtime', source: path.join(invocationHostDir, 'runtime'), target: '/runtime', mode: 'rw' },
  ];
  if (role === 'agent') {
    exports.push(
      {
        tag: 'enclave-session-handoff',
        source: path.join(invocationHostDir, 'session-handoff'),
        target: '/session-handoff',
        mode: 'ro',
      },
      {
        tag: 'enclave-session-state',
        source: path.join(invocationHostDir, 'session-state'),
        target: '/session-state',
        mode: 'rw',
      },
    );
  }
  return {
    role,
    runId: 'a'.repeat(32),
    entryId,
    invocationId,
    seedId,
    seedsDir,
    invocationsDir,
    invocationHostDir,
    exports,
  };
}

function createTestNetworkPlan(
  overrides: Partial<MicrovmNetworkPlan> = {},
): MicrovmNetworkPlan {
  return {
    runId: 'run',
    resourceToken: '000000000000',
    namespaceName: 'ns',
    netnsPath: '/var/run/netns/ns',
    nftTableName: 'table',
    hostForwardRuleComment: 'awf:awf_vm_0123456789ab',
    infrastructureBridge: 'awfbr0',
    hostVethName: 'host',
    namespaceVethName: 'namespace',
    tapName: 'tap',
    infrastructureIp: '172.30.0.20',
    infrastructureCidr: '172.30.0.0/24',
    hostGatewayIp: '172.30.0.1',
    guestSubnet: '100.64.0.0/30',
    guestIp: '100.64.0.2',
    guestGatewayIp: '100.64.0.1',
    guestPrefixLength: 30,
    guestMac: '02:00:00:00:00:01',
    tapOwnerUid: 1000,
    tapOwnerGid: 1000,
    tapVnetHdr: true,
    allowedEndpoints: [],
    networkInterface: { iface_id: 'eth0', host_dev_name: 'tap', guest_mac: '02:00:00:00:00:01' },
    ...overrides,
  };
}

function networkLifecycle(plan: MicrovmNetworkPlan): MicrovmNetworkLifecycle {
  return {
    plan,
    setup: jest.fn().mockResolvedValue(plan),
    cleanup: jest.fn().mockResolvedValue(undefined),
  };
}

function emptyNetworkLifecycle(): CloudHypervisorNetworkLifecycle {
  return {
    setup: jest.fn().mockResolvedValue(undefined),
    cleanup: jest.fn().mockResolvedValue(undefined),
    captureDiagnostics: jest.fn().mockResolvedValue(''),
  };
}

function cgroupMock(): CloudHypervisorCgroup {
  return {
    cgroupPath: '/sys/fs/cgroup/awf-cloud-hypervisor/run',
    setup: jest.fn().mockResolvedValue(undefined),
    assign: jest.fn().mockResolvedValue(undefined),
    expectedLimits: jest.fn().mockReturnValue({
      memoryMax: String(768 * 1024 * 1024),
      cpuMax: '300000 100000',
      pidsMax: '256',
    }),
    cleanup: jest.fn().mockResolvedValue(undefined),
  } as unknown as CloudHypervisorCgroup;
}

function cleanupHandleMock(): CloudHypervisorCleanupHandle {
  return {
    captureNetworkPlan: jest.fn().mockResolvedValue(undefined),
    captureEmptyNetworkNamespace: jest.fn().mockResolvedValue(undefined),
    captureArtifactSnapshot: jest.fn().mockResolvedValue(undefined),
    prepareVmmAccount: jest.fn().mockResolvedValue(undefined),
    captureVmmIdentity: jest.fn().mockResolvedValue(undefined),
    prepareVmmAcl: jest.fn().mockResolvedValue(undefined),
    releaseVmmAcl: jest.fn().mockResolvedValue(undefined),
    captureNetworkResource: jest.fn().mockResolvedValue(undefined),
    captureRunDirectory: jest.fn().mockResolvedValue(undefined),
    captureCgroup: jest.fn().mockResolvedValue(undefined),
    captureVirtiofsdResources: jest.fn().mockResolvedValue(undefined),
    prepareProcess: jest.fn().mockResolvedValue(undefined),
    captureProcess: jest.fn().mockResolvedValue(undefined),
    complete: jest.fn().mockResolvedValue(undefined),
  };
}

function cleanupRegistryMock(): CloudHypervisorCleanupRegistry {
  return {
    hasPendingRecord: jest.fn().mockResolvedValue(false),
    reapPending: jest.fn().mockResolvedValue(undefined),
    createPending: jest.fn().mockResolvedValue(cleanupHandleMock()),
    create: jest.fn().mockResolvedValue(cleanupHandleMock()),
  };
}

function vmmIdentityMock(): CloudHypervisorVmmIdentityManager {
  return {
    allocate: jest.fn().mockResolvedValue({ name: 'awfvmm-test', uid: 2001, gid: 2002 }),
    withDeviceAccess: jest.fn(async (operation: () => Promise<unknown>) => operation()),
    validateOwnedPaths: jest.fn().mockResolvedValue(undefined),
    validateTapOwnership: jest.fn().mockResolvedValue(undefined),
    cleanup: jest.fn().mockResolvedValue(undefined),
  } as unknown as CloudHypervisorVmmIdentityManager;
}

function dependencies(
  overrides: Partial<CloudHypervisorManagerDependencies> = {},
): CloudHypervisorManagerDependencies {
  const client = {
    ping: jest.fn().mockResolvedValue({ version: '53.0' }),
    vmCreate: jest.fn().mockResolvedValue(undefined),
    vmBoot: jest.fn().mockResolvedValue(undefined),
    vmInfo: jest.fn().mockResolvedValue({ state: 'Running' }),
    vmCounters: jest.fn().mockResolvedValue({ net0: { rx_bytes: 0 } }),
    vmShutdown: jest.fn().mockResolvedValue(undefined),
    vmmShutdown: jest.fn().mockResolvedValue(undefined),
  } as unknown as CloudHypervisorApiClient;
  const { cloudHypervisorBinary, kernelPath, rootfsPath, supervisorPath } = config();
  const testDependencies: CloudHypervisorManagerDependencies = {
    preflight: jest.fn().mockResolvedValue({
      version: '53.0',
      cloudHypervisorBinary,
      virtiofsdBinary: '/opt/virtiofsd',
      kernelPath,
      rootfsPath,
      tools: hostTools,
      supervisorPath,
      cgroupVersion: 2,
      kvmGid: 978,
    }),
    launch: jest.fn().mockReturnValue(processMock()),
    mkdir: jest.fn().mockResolvedValue(undefined),
    copyFile: jest.fn().mockResolvedValue(undefined),
    copySparseFile: jest.fn().mockResolvedValue(undefined),
    chmod: jest.fn().mockResolvedValue(undefined),
    chown: jest.fn().mockResolvedValue(undefined),
    lstat: jest.fn().mockResolvedValue({
      uid: 0,
      mode: 0o755,
      isSymbolicLink: () => false,
      isDirectory: () => true,
    }),
    realpath: jest.fn(async (filePath) => String(filePath)) as unknown as typeof fs.realpath,
    open: jest.fn(),
    writeFile: jest.fn().mockResolvedValue(undefined),
    readFileTail: jest.fn().mockResolvedValue(Buffer.alloc(0)),
    access: jest.fn().mockResolvedValue(undefined),
    rm: jest.fn().mockResolvedValue(undefined),
    sleep: jest.fn().mockResolvedValue(undefined),
    createClient: jest.fn().mockReturnValue(client),
    reserveNetwork: jest.fn(async (runId, options) => {
      const plan = createMicrovmNetworkPlan(runId, options);
      return { plan, release: jest.fn().mockResolvedValue(undefined) };
    }),
    createNetwork: jest.fn((plan) => networkLifecycle(plan)),
    createEmptyNetworkNamespace: jest.fn(() => emptyNetworkLifecycle()),
    cleanupRegistry: cleanupRegistryMock(),
    createRootfsPreparer: jest.fn(() => rootfsPreparerMock()),
    createVirtiofsdManager: jest.fn(() => virtiofsdManagerMock()),
    createVsockClient: jest.fn(),
    createCgroup: jest.fn(() => cgroupMock()),
    verifyConfinement: jest.fn().mockResolvedValue({
      schemaVersion: 1,
      verifiedAt: '2026-08-31T00:00:00.000Z',
      process: {
        pid: 4242,
        startTimeTicks: '123',
        executable: '/opt/cloud-hypervisor',
      },
      identity: { uid: 1000, gid: 1000, supplementaryGroups: [978] },
      capabilities: {
        inheritable: '0000000000001000',
        permitted: '0000000000001000',
        effective: '0000000000001000',
        bounding: '0000000000001000',
        ambient: '0000000000001000',
      },
      noNewPrivs: 1,
      seccomp: { mode: 2, relevantThreadIds: [4243], observedThreadCount: 2 },
      networkNamespace: { name: 'awfvm-test', inode: 'net:[42]' },
      cgroup: {
        path: '/sys/fs/cgroup/awf-cloud-hypervisor/run',
        membership: '/awf-cloud-hypervisor/run',
        limits: {
          memoryMax: String(768 * 1024 * 1024),
          cpuMax: '300000 100000',
          pidsMax: '256',
        },
      },
    }),
    createVmmIdentity: jest.fn(() => vmmIdentityMock()),
    resolveIdentity: jest.fn().mockReturnValue({ uid: 1000, gid: 1000 }),
  };
  const mergedDependencies = { ...testDependencies, ...overrides };
  if (!overrides.open) {
    mergedDependencies.open = jest.fn(async (filePath, flags) => {
      const directory = typeof flags === 'number' &&
        Boolean(flags & (constants.O_DIRECTORY ?? 0));
      const target = String(filePath);
      return {
        stat: async () => ({
          isDirectory: () => directory,
          isFile: () => !directory,
          nlink: 1,
          uid: 0,
          mode: 0o700,
        }),
        chmod: (mode: number) => mergedDependencies.chmod(target, mode),
        chown: (uid: number, gid: number) => mergedDependencies.chown(target, uid, gid),
        truncate: async () => undefined,
        writeFile: (contents: string | Buffer) =>
          mergedDependencies.writeFile(target, contents, { mode: 0o600 }),
        close: async () => undefined,
      } as Awaited<ReturnType<typeof fs.open>>;
    });
  }
  return mergedDependencies;
}


export { hostTools, exportsConfig, rootfsPreparerMock, virtiofsdManagerMock, config, processMock, networkConfig, guestConfig, enclaveExportPlan, createTestNetworkPlan, networkLifecycle, emptyNetworkLifecycle, cgroupMock, cleanupHandleMock, cleanupRegistryMock, vmmIdentityMock, dependencies };
