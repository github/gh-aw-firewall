import { PassThrough } from 'stream';
import type { WrapperConfig } from '../types';
import * as hostEligibility from './host-eligibility';
import {
  cloudHypervisorRuntimeTestHelpers,
  createCloudHypervisorRuntimeBackend,
  type CloudHypervisorRuntimeBackendDependencies,
} from '../cloud-hypervisor-runtime-backend';
import {
  cloudHypervisorHostTools,
  createCloudHypervisorInfrastructureSnapshot as infrastructure,
} from './test-fixtures.test-utils';

export { createCloudHypervisorTestConfig as config } from './test-fixtures.test-utils';

type TestCloudHypervisorRuntimeBackend = ReturnType<typeof createCloudHypervisorRuntimeBackend> & {
  preserve(): Promise<void>;
};

export function createBackend(
  backendConfig: WrapperConfig,
  deps: CloudHypervisorRuntimeBackendDependencies,
): TestCloudHypervisorRuntimeBackend {
  return cloudHypervisorRuntimeTestHelpers.createBackendWithDependencies(
    backendConfig,
    deps,
  ) as TestCloudHypervisorRuntimeBackend;
}

export const preflightResult = {
  version: '53.0',
  cloudHypervisorBinary: '/snapshot/cloud-hypervisor',
  virtiofsdBinary: '/snapshot/virtiofsd',
  kernelPath: '/snapshot/vmlinux.bin',
  rootfsPath: '/snapshot/rootfs.ext4',
  supervisorPath: '/snapshot/awf-supervisor',
  artifactSnapshotDirectory: '/snapshot',
  artifactDigests: {
    cloudHypervisor: 'a'.repeat(64),
    virtiofsd: 'a'.repeat(64),
    kernel: 'a'.repeat(64),
    rootfs: 'a'.repeat(64),
    supervisor: 'a'.repeat(64),
  },
  cgroupVersion: 2 as const,
  kvmGid: 978,
  tools: cloudHypervisorHostTools,
};

export function harness(overrides: Partial<CloudHypervisorRuntimeBackendDependencies> = {}) {
  const order: string[] = [];
  const stdin = new PassThrough();
  const manager = {
    paths: { runDirectory: '/tmp/awf/cloud-hypervisor-run/cloud-hypervisor/test' },
    guestIp: '100.64.0.2',
    guestGatewayIp: '100.64.0.1',
    guestPrefixLength: 30,
    guestInterfaceName: 'eth0',
    networkNamespace: 'awfvm-test',
    start: jest.fn(async () => { order.push('vm-config'); }),
    startInstance: jest.fn(async () => { order.push('vm-start'); }),
    execute: jest.fn()
      .mockImplementationOnce(async () => {
        order.push('network-ready');
        return { requestId: 'network-ready', exitCode: 0, signal: null, timedOut: false };
      })
      .mockImplementationOnce(async () => {
        order.push('probe');
        return { requestId: 'probe', exitCode: 0, signal: null, timedOut: false };
      })
      .mockImplementationOnce(async () => ({
        requestId: 'agent',
        exitCode: 23,
        signal: null,
        timedOut: false,
      })),
    cancel: jest.fn().mockResolvedValue(undefined),
    writeStdin: jest.fn().mockResolvedValue(undefined),
    endStdin: jest.fn().mockResolvedValue(undefined),
    collectDiagnostics: jest.fn().mockResolvedValue(undefined),
    collectGuestOutputAudit: jest.fn().mockResolvedValue(undefined),
    completeCleanupRecord: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn(async (options?: { beforeCleanup?: () => Promise<void> }) => {
      order.push('vm-stop');
      await options?.beforeCleanup?.();
    }),
  };
  const infra = infrastructure();
  (infra.revalidate as jest.Mock).mockImplementation(async () => {
    order.push('revalidate');
  });
  const deps: CloudHypervisorRuntimeBackendDependencies = {
    startInfrastructure: jest.fn(async () => { order.push('compose'); }),
    preflight: jest.fn(async () => { order.push('preflight'); return preflightResult; }),
    resolveInfrastructure: jest.fn(async () => infra),
    createManager: jest.fn(() => manager),
    resolveExports: jest.fn().mockResolvedValue([
      { tag: 'workspace', source: '/workspace-host', target: '/workspace', mode: 'rw' },
    ]),
    identity: () => ({ uid: 1000, gid: 1000 }),
    stdin,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    logger: {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
    },
    sleep: jest.fn().mockResolvedValue(undefined),
    removeArtifactSnapshot: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return { order, manager, infra, deps, stdin };
}

export function mockNetworkReadyProbeSequence(manager: ReturnType<typeof harness>['manager']) {
  return manager.execute.mockReset()
    .mockResolvedValueOnce({ requestId: 'network-ready', exitCode: 0, signal: null, timedOut: false })
    .mockResolvedValueOnce({ requestId: 'probe', exitCode: 0, signal: null, timedOut: false });
}

export function useHostEligibilityMock() {
  let eligibilitySpy: jest.SpyInstance;

  beforeEach(() => {
    eligibilitySpy = jest.spyOn(hostEligibility, 'assertGithubHostedRunnerEligibility')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    eligibilitySpy.mockRestore();
  });

  return () => eligibilitySpy;
}
