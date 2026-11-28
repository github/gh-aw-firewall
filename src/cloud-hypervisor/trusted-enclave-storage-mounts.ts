import { promises as fs } from 'fs';
import * as path from 'path';
import execa from 'execa';
import type { HostExecutorResourceJournal } from '../enclave/host-executor-resource-journal';
import type { CloudHypervisorCommonArtifactSnapshot } from './artifact-snapshot';
import { ENCLAVE_STORAGE_SOURCE } from './enclave-storage';
import { HostPreflightReporter, markHostPreflightError } from './host-preflight-progress';
import {
  assertPrivateStorageObservation, observeCoveringPropagation, observeStorageMount, observeMountTopology,
  type MountTopologyEvidence, type StoragePropagationEvidence,
} from './mount-topology';
import type { CloudHypervisorHostToolPaths } from './preflight';
import { observeTrustedStorageLayout, observeTrustedStorageRoot } from './trusted-enclave-storage-propagation';

export interface TrustedStorageProfile {
  readonly writableStorageBytes: number;
  readonly uid: number;
  readonly gid: number;
}

// Cover the shared release image (over 3 GiB, even with rsync --sparse) plus tools, kernel,
// manifest, attestation and SBOM bytes. Invocation snapshot, preparation and
// final run staging each need an independent copy-sized host allocation.
// This host-only budget must never change the guest invocation profiles.
export const ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE = Object.freeze({
  writableStorageBytes: 4 * 1024 * 1024 * 1024,
  uid: 0,
  gid: 0,
});

type StorageMountTools = Pick<CloudHypervisorHostToolPaths, 'mount'>;

async function mount(tools: StorageMountTools, args: string[]): Promise<void> {
  const result = await execa(tools.mount, args, { reject: false, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.exitCode !== 0) {
    throw markHostPreflightError(new Error(`Invocation storage mount failed: ${result.stderr.trim()}`), 'command-failed');
  }
}

export async function mountStorageDirectory(
  { directory, isolateHostStorage, executable, journal, tools }: {
    directory: string; isolateHostStorage: boolean; executable: boolean;
    journal: HostExecutorResourceJournal; tools: StorageMountTools;
  },
): Promise<void> {
  const execution = executable ? 'exec' : 'noexec';
  await journal.prepareStorageMount(directory);
  await mount(tools, isolateHostStorage
    ? ['-t', 'tmpfs', '-o',
      `size=${ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE.writableStorageBytes},mode=0711,uid=0,gid=0,nosuid,nodev,${execution}`,
      ENCLAVE_STORAGE_SOURCE, directory]
    : ['--bind', directory, directory]);
  await journal.captureStorageMount();
  await mount(tools, ['-o', `remount,bind,rw,nosuid,nodev,${execution}`, directory]);
}

export async function prepareTrustedStorageMounts(
  { root, profile, isolateHostStorage, journal, tools, report, propagation }: {
    root: string; profile: TrustedStorageProfile; isolateHostStorage: boolean;
    journal: HostExecutorResourceJournal; tools: StorageMountTools;
    report: HostPreflightReporter; propagation: StoragePropagationEvidence;
  },
): Promise<{ state: string; artifacts: string }> {
  await report.check('storage-tmpfs', async () => {
    await journal.prepareStorageMount(root);
    await mount(tools, ['-t', 'tmpfs', '-o',
      `size=${profile.writableStorageBytes},mode=0711,uid=0,gid=0,nosuid,nodev,noexec`,
      ENCLAVE_STORAGE_SOURCE, root]);
    await journal.captureStorageMount();
  });
  await report.check('storage-propagation-set', async () => {
    await journal.verifyStorage();
    await mount(tools, ['--make-private', root]);
  });
  await report.check('storage-propagation', async () => {
    await journal.verifyStorage();
    await observeTrustedStorageRoot(root, propagation, report);
  });
  const state = path.join(root, 'state');
  const artifacts = path.join(root, 'artifacts');
  await report.check('storage-layout', async () => {
    await fs.mkdir(state, { mode: 0o700 });
    await fs.chown(state, profile.uid, profile.gid);
    await fs.mkdir(artifacts, { mode: 0o711 });
  });
  await report.check('storage-artifact-mount', () =>
    mountStorageDirectory({ directory: artifacts, isolateHostStorage, executable: true, journal, tools }));
  await report.check('storage-run-mounts', async () => {
    for (const name of ['runs', 'cloud-hypervisor-rootfs']) {
      const directory = path.join(root, name);
      await fs.mkdir(directory, { mode: 0o711 });
      await mountStorageDirectory({ directory, isolateHostStorage, executable: false, journal, tools });
    }
    await observeTrustedStorageLayout(root, artifacts, propagation, report);
  });
  return { state, artifacts };
}

export async function bindTrustedInvocationStorage(
  { state, directory, journal, tools, report, propagation }: {
    state: string; directory: string; journal: HostExecutorResourceJournal; tools: StorageMountTools;
    report: HostPreflightReporter; propagation: StoragePropagationEvidence;
  },
): Promise<void> {
  const before = await fs.readFile('/proc/self/mountinfo', 'utf8');
  propagation.sourceBeforeBind = observeCoveringPropagation(before, state);
  propagation.destinationBeforeBind = observeCoveringPropagation(before, directory);
  propagation.mounts.invocationBeforeBind = observeStorageMount(before, directory);
  report.propagation(propagation);
  await journal.prepareStorageMount(directory);
  await mount(tools, ['--bind', state, directory]);
  await journal.captureStorageMount();
  propagation.mounts.invocationAfterBind = observeStorageMount(await fs.readFile('/proc/self/mountinfo', 'utf8'), directory);
  report.propagation(propagation);
  // A bind beneath a shared external destination inherits shared propagation even from a
  // private source. Privatize only this captured invocation mount; host propagation is unchanged.
  await journal.verifyStorage();
  await mount(tools, ['--make-private', directory]);
  await mount(tools, ['-o', 'remount,bind,rw,nosuid,nodev,noexec', directory]);
  propagation.mounts.invocationAfterRemount = observeStorageMount(await fs.readFile('/proc/self/mountinfo', 'utf8'), directory);
  report.propagation(propagation);
  assertPrivateStorageObservation(propagation.mounts.invocationAfterRemount);
}

export function createTrustedSnapshotSealer(
  { root, artifacts, journal, tools, report, onSealed, verifyStorage }: {
    root: string; artifacts: string; journal: HostExecutorResourceJournal; tools: StorageMountTools;
    report: HostPreflightReporter; onSealed(directory: string): void; verifyStorage(): Promise<void>;
  },
): <T extends CloudHypervisorCommonArtifactSnapshot>(
  stage: (snapshotReport: HostPreflightReporter) => Promise<T>, invocationReport?: HostPreflightReporter,
) => Promise<T> {
  const snapshotBindCalls = new Map<string, number>();
  return async (stage, invocationReport) => {
    const snapshotReport = invocationReport ?? report.fork('artifact-snapshot');
    const snapshot = await stage(snapshotReport);
    await snapshotReport.check('mount-intent', () => journal.prepareStorageMount(snapshot.directory));
    const priorCalls = snapshotBindCalls.get(snapshot.directory) ?? 0;
    const topology: MountTopologyEvidence = {
      schemaVersion: 1, bindCalls: priorCalls === 0 ? 'zero' : priorCalls === 1 ? 'one' : 'multiple',
      before: null, after: null,
    };
    snapshotReport.topology(topology);
    await snapshotReport.check('topology-before', async () => {
      topology.before = observeMountTopology(await fs.readFile('/proc/self/mountinfo', 'utf8'),
        root, artifacts, snapshot.directory);
      snapshotReport.topology(topology);
    });
    await snapshotReport.check('bind', async () => {
      const count = Math.min(2, (snapshotBindCalls.get(snapshot.directory) ?? 0) + 1);
      snapshotBindCalls.set(snapshot.directory, count);
      topology.bindCalls = count === 1 ? 'one' : 'multiple';
      snapshotReport.topology(topology);
      await mount(tools, ['--bind', snapshot.directory, snapshot.directory]);
    });
    await snapshotReport.check('mount-capture', () =>
      journal.captureStorageMount(snapshotReport.fork('storage-mount-capture'), (text) => {
        topology.after = observeMountTopology(text, root, artifacts, snapshot.directory);
        snapshotReport.topology(topology);
      }));
    await snapshotReport.check('readonly-exec', () =>
      mount(tools, ['-o', 'remount,bind,ro,nosuid,nodev,exec', snapshot.directory]));
    onSealed(snapshot.directory);
    await snapshotReport.check('sealed-storage', verifyStorage);
    return snapshot;
  };
}
