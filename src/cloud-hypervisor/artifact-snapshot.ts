import { constants, promises as fs } from 'fs';
import * as path from 'path';
import { prepareArtifactRoot } from './artifact-root-validation';
import { HostPreflightCleanupError, type HostPreflightReporter } from './host-preflight-progress';

export { copySparseFileWithRsync } from './sparse-copy';

export interface CloudHypervisorCommonArtifactSnapshotSources {
  cloudHypervisorBinary: string;
  virtiofsdBinary: string;
  kernelPath: string;
  supervisorPath: string;
  manifestPath?: string;
  bundlePath?: string;
}

export interface CloudHypervisorArtifactSnapshotSources extends CloudHypervisorCommonArtifactSnapshotSources {
  rootfsPath: string;
  rootfsSbomPath?: string;
}

export interface CloudHypervisorCommonArtifactSnapshot extends CloudHypervisorCommonArtifactSnapshotSources {
  directory: string;
}

export interface CloudHypervisorArtifactSnapshot extends CloudHypervisorCommonArtifactSnapshot,
  CloudHypervisorArtifactSnapshotSources {}

export async function createArtifactSnapshot(
  sources: CloudHypervisorArtifactSnapshotSources,
  copySparseFile: (source: string, destination: string) => Promise<void>,
  onDirectoryCreated?: (directory: string) => Promise<void>,
  invocationRoot?: string,
  report?: HostPreflightReporter,
): Promise<CloudHypervisorArtifactSnapshot> {
  return stageArtifactSnapshot(sources, copySparseFile, onDirectoryCreated, invocationRoot, report);
}

export async function createCommonArtifactSnapshot(
  sources: CloudHypervisorCommonArtifactSnapshotSources,
  copySparseFile: (source: string, destination: string) => Promise<void>,
  onDirectoryCreated?: (directory: string) => Promise<void>,
  invocationRoot?: string,
  report?: HostPreflightReporter,
): Promise<CloudHypervisorCommonArtifactSnapshot> {
  return stageArtifactSnapshot(sources, copySparseFile, onDirectoryCreated, invocationRoot, report);
}

function stageArtifactSnapshot(
  sources: CloudHypervisorArtifactSnapshotSources,
  copySparseFile: (source: string, destination: string) => Promise<void>,
  onDirectoryCreated?: (directory: string) => Promise<void>,
  invocationRoot?: string,
  report?: HostPreflightReporter,
): Promise<CloudHypervisorArtifactSnapshot>;
function stageArtifactSnapshot(
  sources: CloudHypervisorCommonArtifactSnapshotSources,
  copySparseFile: (source: string, destination: string) => Promise<void>,
  onDirectoryCreated?: (directory: string) => Promise<void>,
  invocationRoot?: string,
  report?: HostPreflightReporter,
): Promise<CloudHypervisorCommonArtifactSnapshot>;
async function stageArtifactSnapshot(
  sources: CloudHypervisorArtifactSnapshotSources | CloudHypervisorCommonArtifactSnapshotSources,
  copySparseFile: (source: string, destination: string) => Promise<void>,
  onDirectoryCreated?: (directory: string) => Promise<void>,
  invocationRoot?: string,
  report?: HostPreflightReporter,
): Promise<CloudHypervisorArtifactSnapshot | CloudHypervisorCommonArtifactSnapshot> {
  const check = async <T>(
    id: Parameters<HostPreflightReporter['check']>[0], operation: () => Promise<T>,
  ): Promise<T> => report ? report.check(id, operation) : operation();
  const root = await check('root', () => prepareArtifactRoot(invocationRoot));
  const directory = await check('directory', () => fs.mkdtemp(path.join(root, 'run-')));
  const copy = async (
    source: string,
    name: string,
    mode: number,
    gate: 'vmm' | 'virtiofsd' | 'kernel' | 'rootfs' | 'supervisor' | 'manifest' | 'bundle' | 'sbom',
  ): Promise<string> => {
    const destination = path.join(directory, name);
    await check(`${gate}-copy`, async () => {
      if (name === 'rootfs.ext4') {
        await copySparseFile(source, destination);
      } else {
        await fs.copyFile(source, destination, constants.COPYFILE_EXCL);
      }
    });
    await check(`${gate}-mode`, () => fs.chmod(destination, mode));
    return destination;
  };
  try {
    await check('identity', async () => { await onDirectoryCreated?.(directory); });
    const common = {
      directory,
      cloudHypervisorBinary: await copy(
        sources.cloudHypervisorBinary,
        'cloud-hypervisor',
        0o555,
        'vmm',
      ),
      virtiofsdBinary: await copy(sources.virtiofsdBinary, 'virtiofsd', 0o555, 'virtiofsd'),
      kernelPath: await copy(sources.kernelPath, 'vmlinux.bin', 0o444, 'kernel'),
    };
    async function copyOptionalArtifacts(snapshot: CloudHypervisorCommonArtifactSnapshot): Promise<void> {
      if (sources.manifestPath) {
        snapshot.manifestPath = await copy(sources.manifestPath, 'manifest.json', 0o444, 'manifest');
      } else {
        report?.notRequired('manifest-copy');
        report?.notRequired('manifest-mode');
      }
      if (sources.bundlePath) {
        snapshot.bundlePath = await copy(sources.bundlePath, 'manifest.sigstore.jsonl', 0o444, 'bundle');
      } else {
        report?.notRequired('bundle-copy');
        report?.notRequired('bundle-mode');
      }
      await check('directory-mode', () => fs.chmod(directory, 0o555));
      report?.notRequired('partial-remove');
    }
    if ('rootfsPath' in sources) {
      const rootfsPath = await copy(sources.rootfsPath, 'rootfs.ext4', 0o444, 'rootfs');
      const snapshot: CloudHypervisorArtifactSnapshot = {
        ...common, rootfsPath,
        supervisorPath: await copy(sources.supervisorPath, 'awf-supervisor', 0o555, 'supervisor'),
      };
      if (sources.rootfsSbomPath) {
        snapshot.rootfsSbomPath = await copy(sources.rootfsSbomPath, 'rootfs.sbom.spdx.json', 0o444, 'sbom');
      } else {
        report?.notRequired('sbom-copy');
        report?.notRequired('sbom-mode');
      }
      await copyOptionalArtifacts(snapshot);
      return snapshot;
    } else {
      const snapshot: CloudHypervisorCommonArtifactSnapshot = {
        ...common,
        supervisorPath: await copy(sources.supervisorPath, 'awf-supervisor', 0o555, 'supervisor'),
      };
      report?.notRequired('rootfs-copy');
      report?.notRequired('rootfs-mode');
      report?.notRequired('sbom-copy');
      report?.notRequired('sbom-mode');
      await copyOptionalArtifacts(snapshot);
      return snapshot;
    }
  } catch (error) {
    try {
      await check('partial-remove', () => fs.rm(directory, { recursive: true, force: true }));
    } catch (cleanupError) {
      throw new HostPreflightCleanupError(error, cleanupError);
    }
    throw error;
  }
}
