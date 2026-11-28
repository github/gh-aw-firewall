import { constants, promises as fs } from 'fs';
import * as path from 'path';
import execa from 'execa';
import type { WrapperConfig } from '../types';
import {
  CLOUD_HYPERVISOR_ENCLAVE_STORAGE_REQUIRED,
  type TrustedCloudHypervisorEnclaveStorageProvider,
} from '../enclave/cloud-hypervisor-lifecycle';
import {
  hostExecutorStorageDirectory, hostExecutorVmRunId,
} from '../enclave/host-executor-journal';
import type { HostExecutorResourceJournal } from '../enclave/host-executor-resource-journal';
import type { CloudHypervisorEnclaveHostServiceOptions } from '../enclave/cloud-hypervisor-host-service';
import type { HostExecutorInvocationPlan, HostExecutorRunState } from '../enclave/host-executor-server';
import { createArtifactSnapshot, createCommonArtifactSnapshot } from './artifact-snapshot';
import { resolveCloudHypervisorManagerDependencies } from './manager';
import { createCloudHypervisorRunPaths, type CloudHypervisorManagerDependencies } from './manager-types';
import type { CloudHypervisorHostToolPaths } from './preflight';
import { createBoundedEnclavePreflight } from './trusted-enclave-preflight';
import { CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES } from './workload-profile';
import { VirtiofsdManager } from './virtiofsd';
import { evaluateGithubHostedRunnerEligibility } from './host-eligibility';
import { createStoragePropagationEvidence } from './mount-topology';
import {
  HostPreflightReporter, HostPreflightCleanupError, markHostPreflightError,
  type HostPreflightProgress,
} from './host-preflight-progress';
import {
  bindTrustedInvocationStorage, createTrustedSnapshotSealer, prepareTrustedStorageMounts,
  ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE, type TrustedStorageProfile,
} from './trusted-enclave-storage-mounts';
import { verifyTrustedStorage } from './trusted-enclave-storage-propagation';
import { prepareTrustedStorageRoot } from './trusted-enclave-storage-root';

export { ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE } from './trusted-enclave-storage-mounts';

export interface TrustedEnclaveStorageHostDependencies {
  platform: string;
  arch: string;
  environment: NodeJS.ProcessEnv;
  uid: number;
  readFile(file: string): Promise<string>;
  access(file: string, mode: number): Promise<void>;
  lstat(file: string): Promise<{ isCharacterDevice(): boolean }>;
  openKvm(): Promise<void>;
}

const hostDependencies: TrustedEnclaveStorageHostDependencies = {
  platform: process.platform, arch: process.arch, environment: process.env,
  uid: process.getuid?.() ?? -1,
  readFile: (file) => fs.readFile(file, 'utf8'), access: fs.access,
  lstat: fs.lstat,
  openKvm: async () => {
    const handle = await fs.open('/dev/kvm', constants.O_RDWR | constants.O_NOFOLLOW);
    await handle.close();
  },
};

/** Host-only integration: no configuration option can opt an unsupported runner in. */
export class ProductionTrustedCloudHypervisorEnclaveStorageProvider implements TrustedCloudHypervisorEnclaveStorageProvider {
  constructor(private readonly host = hostDependencies) { }

  async assertAvailable(_config: WrapperConfig, publish?: (progress: HostPreflightProgress) => void): Promise<void> {
    const report = new HostPreflightReporter('storage-admission', publish);
    const requireHost = (condition: boolean, message: string): void => {
      if (!condition) throw markHostPreflightError(new Error(message), 'requirement-not-met');
    };
    try {
      const host = this.host;
      await report.check('root', () => requireHost(host.uid === 0, 'Unsupported runner'));
      await report.check('runner-eligibility', () => {
        const eligibility = evaluateGithubHostedRunnerEligibility({
          platform: host.platform as NodeJS.Platform, arch: host.arch,
          githubActions: host.environment.GITHUB_ACTIONS,
          runnerEnvironment: host.environment.RUNNER_ENVIRONMENT,
          imageOs: host.environment.ImageOS,
        });
        if (!eligibility.eligible) {
          throw markHostPreflightError(new Error('Unsupported runner'), eligibility.code ?? 'unknown');
        }
      });
      await report.check('ubuntu-distribution', async () => {
        const release = await host.readFile('/etc/os-release');
        requireHost(/^ID=(?:"ubuntu"|ubuntu)$/m.test(release), 'Unsupported distribution');
      });
      await report.check('mount-capability', async () => {
        const capabilities = /^CapEff:\s+([0-9a-fA-F]{1,16})$/m.exec(await host.readFile('/proc/self/status'));
        requireHost(!!capabilities && (BigInt(`0x${capabilities[1]}`) & (1n << 21n)) !== 0n,
          'Required host mount capability unavailable');
      });
      await report.check('tmpfs-support', async () => {
        requireHost((await host.readFile('/proc/filesystems')).split('\n').some((line) => {
          const fields = line.trim().split(/\s+/);
          return fields.length === 2 && fields[0] === 'nodev' && fields[1] === 'tmpfs';
        }), 'Kernel tmpfs support unavailable');
      });
      await report.check('kvm-access', () => host.access('/dev/kvm', constants.R_OK | constants.W_OK));
      await report.check('kvm-device', async () =>
        requireHost((await host.lstat('/dev/kvm')).isCharacterDevice(), 'KVM device unavailable'));
      await report.check('kvm-open', () => host.openKvm());
      await report.check('cgroup-writable', () => host.access('/sys/fs/cgroup', constants.W_OK));
      await report.check('cgroup-controllers', async () => {
        const controllers = (await host.readFile('/sys/fs/cgroup/cgroup.controllers')).trim().split(/\s+/);
        requireHost(['cpu', 'memory', 'pids'].every((controller) => controllers.includes(controller)),
          'Required cgroup v2 controllers unavailable');
      });
    } catch (error) {
      const unavailable = new Error(CLOUD_HYPERVISOR_ENCLAVE_STORAGE_REQUIRED);
      Object.defineProperty(unavailable, 'cause', { value: error });
      throw unavailable;
    }
  }

  async prepareRun(options: CloudHypervisorEnclaveHostServiceOptions): Promise<Awaited<
    ReturnType<TrustedCloudHypervisorEnclaveStorageProvider['prepareRun']>
  >> {
    const active = new Set<string>();
    return {
      backendDependencies: {
        ...createBoundedEnclavePreflight(options, active),
        removeArtifactSnapshot: async () => undefined,
        prepareInvocationStorage: async (run, plan, journal, tools, report) => {
          const root = hostExecutorStorageDirectory(hostExecutorVmRunId(plan));
          active.add(root);
          let storage: Awaited<ReturnType<typeof prepareTrustedInvocationStorage>>;
          try {
            storage = await prepareTrustedInvocationStorage(run, plan, journal, tools, report);
          } catch (error) {
            try {
              await (report ?? new HostPreflightReporter('bounded-runtime'))
                .fork('bounded-cleanup').check('storage-close', () => journal.closeStorage(tools.umount));
            } catch (cleanupError) {
              throw new HostPreflightCleanupError(error, cleanupError);
            }
            active.delete(root);
            throw error;
          }
          return {
            ...storage,
            close: async () => {
              await storage.close();
              active.delete(root);
            },
          };
        },
      },
      close: async () => {
        if (active.size) throw new Error('Invocation storage cleanup is pending; enforcement is preserved');
      },
    };
  }
}

/** @internal Host-only verification reuses invocation journal/mount protections. */
export function prepareTrustedArtifactVerificationStorage(
  run: HostExecutorRunState,
  plan: HostExecutorInvocationPlan,
  journal: HostExecutorResourceJournal,
  tools: Pick<CloudHypervisorHostToolPaths, 'mount' | 'umount'>,
  report = new HostPreflightReporter('bounded-artifacts'),
): ReturnType<typeof prepareTrustedInvocationStorage> {
  return prepareTrustedStorage(run, plan, journal, tools, report,
    ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE, false);
}

/** @internal Privileged probes use the same allocation, journal and sealing path as production. */
export async function prepareTrustedInvocationStorage(
  run: HostExecutorRunState,
  plan: HostExecutorInvocationPlan,
  journal: HostExecutorResourceJournal,
  tools: Pick<CloudHypervisorHostToolPaths, 'mount' | 'umount'>,
  report = new HostPreflightReporter('bounded-runtime'),
): ReturnType<typeof prepareTrustedStorage> {
  return prepareTrustedStorage(run, plan, journal, tools, report,
    CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES[plan.executorKind], true);
}

async function prepareTrustedStorage(
  _run: HostExecutorRunState,
  plan: HostExecutorInvocationPlan,
  journal: HostExecutorResourceJournal,
  tools: Pick<CloudHypervisorHostToolPaths, 'mount' | 'umount'>,
  report: HostPreflightReporter,
  profile: TrustedStorageProfile,
  isolateHostStorage: boolean,
): Promise<NonNullable<Awaited<ReturnType<NonNullable<
  import('./enclave-executor-types').HostEnclaveExecutorDependencies['prepareInvocationStorage']
>>>>> {
  const vmRunId = hostExecutorVmRunId(plan);
  const root = hostExecutorStorageDirectory(vmRunId);
  const propagation = createStoragePropagationEvidence(root, plan.invocationHostDir);
  report.propagation(propagation);
  await prepareTrustedStorageRoot(root, journal, report);
  const { state, artifacts } = await prepareTrustedStorageMounts({
    root, profile, isolateHostStorage, journal, tools, report, propagation,
  });
  let snapshotMount: string | undefined;
  const verifyStorage = (directory: string, maximumBytes: number, writable: readonly string[] = []): Promise<void> =>
    verifyTrustedStorage({
      root, artifacts, invocationHostDir: plan.invocationHostDir, writableStorageBytes: profile.writableStorageBytes,
      hostStorageBytes: ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE.writableStorageBytes,
      isolateHostStorage, snapshotMount, journal, report, propagation,
    }, directory, maximumBytes, writable);
  const managerDependencies = resolveCloudHypervisorManagerDependencies({
    createRunPaths: (binary: string, id?: string, identity?: Parameters<typeof createCloudHypervisorRunPaths>[2]) => {
      if (id !== vmRunId || identity?.invocationId !== plan.invocationId) throw new Error('VM storage identity mismatch');
      return createCloudHypervisorRunPaths(binary, id, identity, root);
    },
    createVirtiofsdManager: (...args: Parameters<CloudHypervisorManagerDependencies['createVirtiofsdManager']>) =>
      VirtiofsdManager.withStorageVerifier(async (exports, bytes) => {
        const writable = exports.filter((entry) => entry.mode === 'rw').map((entry) => entry.source);
        if (!writable.length) throw new Error('Bounded writable exports are missing');
        await verifyStorage(plan.invocationHostDir, bytes, writable);
      }, plan.executorKind === 'agent' ? path.join(plan.invocationHostDir, 'session-state') : undefined, ...args),
  });
  const sealSnapshot = createTrustedSnapshotSealer({
    root, artifacts, journal, tools, report,
    onSealed: (directory) => { snapshotMount = directory; },
    verifyStorage: () => verifyStorage(plan.invocationHostDir, profile.writableStorageBytes),
  });
  return {
    workDir: root,
    managerDependencies,
    dependencies: {
      mountTmpfs: async (directory, bytes, uid, gid) => {
        if (directory !== plan.invocationHostDir || bytes !== profile.writableStorageBytes ||
          uid !== profile.uid || gid !== profile.gid) throw new Error('Invocation state identity mismatch');
        await bindTrustedInvocationStorage({ state, directory, journal, tools, report, propagation });
      },
      verifyStorage,
      createArtifactSnapshot: (sources, copy, capture, invocationReport) =>
        sealSnapshot((snapshotReport) =>
          createArtifactSnapshot(sources, copy, capture, artifacts, snapshotReport), invocationReport),
      createCommonArtifactSnapshot: (sources, copy, capture, invocationReport) =>
        sealSnapshot((snapshotReport) =>
          createCommonArtifactSnapshot(sources, copy, capture, artifacts, snapshotReport), invocationReport),
      removeArtifactSnapshot: async (directory) => {
        if (directory !== snapshotMount) throw new Error('Unowned artifact snapshot');
        await journal.verifyStorage();
        const result = await execa(tools.umount, [directory], { reject: false, stdio: ['ignore', 'pipe', 'pipe'] });
        if (result.exitCode !== 0) throw new Error('Artifact snapshot remains busy');
        await journal.releaseStorageMount(directory);
        await fs.rm(directory, { recursive: true, force: true });
        snapshotMount = undefined;
      },
    },
    close: () => journal.closeStorage(tools.umount),
  };
}
