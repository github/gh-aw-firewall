import { promises as fs } from 'fs';
import * as path from 'path';
import type { HostExecutorResourceJournal } from '../enclave/host-executor-resource-journal';
import { parseMountInfoLine } from './cleanup-identity';
import {
  HostPreflightReporter, markHostPreflightError, type HostPreflightCheck,
} from './host-preflight-progress';
import {
  assertPrivateStorageObservation, observeStorageMount,
  type StoragePropagationEvidence, type StoragePropagationSlot,
} from './mount-topology';

export async function observeTrustedStorageRoot(
  root: string, propagation: StoragePropagationEvidence, report: HostPreflightReporter,
): Promise<void> {
  propagation.mounts.rootAfterPrivate = observeStorageMount(await fs.readFile('/proc/self/mountinfo', 'utf8'), root);
  report.propagation(propagation);
  assertPrivateStorageObservation(propagation.mounts.rootAfterPrivate);
}

export async function observeTrustedStorageLayout(
  root: string, artifacts: string, propagation: StoragePropagationEvidence, report: HostPreflightReporter,
): Promise<void> {
  const info = await fs.readFile('/proc/self/mountinfo', 'utf8');
  propagation.mounts.rootAfterLayout = observeStorageMount(info, root);
  propagation.mounts.artifactsAfterLayout = observeStorageMount(info, artifacts);
  propagation.mounts.runsAfterLayout = observeStorageMount(info, path.join(root, 'runs'));
  propagation.mounts.rootfsAfterLayout = observeStorageMount(info, path.join(root, 'cloud-hypervisor-rootfs'));
  report.propagation(propagation);
}

export async function verifyTrustedStorage(
  { root, artifacts, invocationHostDir, writableStorageBytes, hostStorageBytes, isolateHostStorage,
    snapshotMount, journal, report, propagation }: {
    root: string; artifacts: string; invocationHostDir: string;
    writableStorageBytes: number; hostStorageBytes: number; isolateHostStorage: boolean;
    snapshotMount: string | undefined; journal: HostExecutorResourceJournal;
    report: HostPreflightReporter; propagation: StoragePropagationEvidence;
  },
  directory: string, maximumBytes: number, writable: readonly string[] = [],
): Promise<void> {
  if (directory !== invocationHostDir || maximumBytes !== writableStorageBytes ||
    writable.some((candidate) => path.dirname(candidate) !== directory || path.normalize(candidate) !== candidate ||
      !['output', 'runtime', 'session-handoff', 'session-state'].includes(path.basename(candidate)))) {
    throw new Error('Writable paths escape invocation storage');
  }
  const verification = report.fork('storage-verification');
  for (const slot of ['rootVerified', 'invocationVerified', 'runsVerified', 'rootfsVerified',
    'artifactsVerified', 'snapshotVerified'] as const) propagation.mounts[slot] = null;
  report.propagation(propagation);
  verification.propagation(propagation);
  await verification.check('journal-identity', () => journal.verifyStorage());
  const info = await verification.check('mountinfo-read', () => fs.readFile('/proc/self/mountinfo', 'utf8'));
  const targets: {
    target: string; slot: StoragePropagationSlot; check: HostPreflightCheck;
    mode: 'rw' | 'ro'; executable: boolean;
  }[] = [
    { target: root, slot: 'rootVerified', check: 'allocation-root', mode: 'rw', executable: false },
    { target: directory, slot: 'invocationVerified', check: 'invocation-state', mode: 'rw', executable: false },
    { target: path.join(root, 'runs'), slot: 'runsVerified', check: 'run-storage', mode: 'rw', executable: false },
    { target: path.join(root, 'cloud-hypervisor-rootfs'), slot: 'rootfsVerified', check: 'rootfs-preparation',
      mode: 'rw', executable: false },
    { target: artifacts, slot: 'artifactsVerified', check: 'artifact-parent', mode: 'rw', executable: true },
    ...(snapshotMount ? [{ target: snapshotMount, slot: 'snapshotVerified' as const, check: 'sealed-snapshot' as const,
      mode: 'ro' as const, executable: true }] : []),
  ];
  verification.checkSync('mountinfo-observation', () => {
    for (const { target, slot } of targets) propagation.mounts[slot] = observeStorageMount(info, target);
    report.propagation(propagation);
    verification.propagation(propagation);
  });
  if (!snapshotMount) verification.notRequired('sealed-snapshot');
  for (const { target, slot, check, mode, executable } of targets) {
    verification.checkSync(check, () => {
      assertPrivateStorageObservation(propagation.mounts[slot]!);
      const matches = info.trim().split('\n').filter((line) => parseMountInfoLine(line).mountPoint === target);
      const options = matches[0]?.split(' ')[5].split(',') ?? [];
      if (matches.length !== 1 || ![mode, 'nosuid', 'nodev'].every((flag) => options.includes(flag)) ||
        options.includes('noexec') === executable) {
        throw markHostPreflightError(new Error('Invocation storage mount options changed'), 'storage-mount-options');
      }
    });
  }
  const hostRoots = [artifacts, path.join(root, 'runs'), path.join(root, 'cloud-hypervisor-rootfs')];
  const rootDevice = (await fs.stat(root)).dev;
  const hostDevices = new Set<number>();
  for (const candidate of [root, directory, ...writable, ...hostRoots, ...(snapshotMount ? [snapshotMount] : [])]) {
    const identity = await fs.lstat(candidate);
    if (!identity.isDirectory() || identity.isSymbolicLink()) {
      throw markHostPreflightError(new Error('Invocation export is not a real directory'),
        identity.isSymbolicLink() ? 'file-symlink' : 'file-type');
    }
    if (await fs.realpath(candidate) !== candidate) {
      throw markHostPreflightError(new Error('Invocation storage path changed'), 'storage-path-changed');
    }
    const stat = await fs.statfs(candidate, { bigint: true });
    const hostStorage = isolateHostStorage && (hostRoots.includes(candidate) || candidate === snapshotMount);
    const capacity = hostStorage ? hostStorageBytes : maximumBytes;
    const device = (await fs.stat(candidate)).dev;
    const invalidDevice = hostStorage
      ? device === rootDevice || (candidate === snapshotMount
        ? device !== (await fs.stat(artifacts)).dev : hostDevices.has(device))
      : device !== rootDevice;
    if (stat.type !== 0x01021994n || stat.blocks * stat.bsize !== BigInt(capacity) ||
      invalidDevice) {
      throw markHostPreflightError(new Error('Invocation storage cap changed'), 'storage-cap-changed');
    }
    if (hostStorage && candidate !== snapshotMount) hostDevices.add(device);
  }
}
