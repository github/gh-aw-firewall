import type { CloudHypervisorDirectoryExport } from './exports';
import {
  StagedHostMountTree,
  type MountTreeDependencies,
  type MountTreeTools,
  type VirtiofsdExportMountPlan,
} from './mount-tree';

export interface VirtiofsdStagedMount {
  readonly sharedDirectory: string;
  readonly readonlyBindPath?: string;
  readonly mountTree?: StagedHostMountTree;
}

export async function stageVirtiofsdMount(options: {
  readonly directoryExport: CloudHypervisorDirectoryExport;
  readonly rootPath: string;
  readonly plan?: VirtiofsdExportMountPlan;
  readonly tools: MountTreeTools;
  readonly dependencies: MountTreeDependencies;
  readonly orphanedMountTrees: StagedHostMountTree[];
}): Promise<VirtiofsdStagedMount> {
  const { directoryExport, rootPath, plan, tools, dependencies, orphanedMountTrees } = options;
  let sharedDirectory = directoryExport.source;
  let readonlyBindPath: string | undefined;
  let mountTree: StagedHostMountTree | undefined;
  if (plan) {
    mountTree = new StagedHostMountTree({
      directoryExport,
      rootPath,
      plan,
      tools,
      dependencies,
    });
    try {
      await mountTree.stage();
    } catch (error) {
      if (mountTree.hasResidue) orphanedMountTrees.push(mountTree);
      throw error;
    }
    sharedDirectory = mountTree.rootPath;
  } else if (directoryExport.mode === 'ro') {
    readonlyBindPath = rootPath;
    await dependencies.mkdir(readonlyBindPath, { recursive: true, mode: 0o700 });
    let bindMounted = false;
    try {
      await dependencies.runTool(tools.mount, [
        '--bind',
        directoryExport.source,
        readonlyBindPath,
      ]);
      bindMounted = true;
      await dependencies.runTool(tools.mount, [
        '-o',
        'remount,bind,ro,nosuid,nodev',
        readonlyBindPath,
      ]);
    } catch (error) {
      if (bindMounted) {
        try {
          await dependencies.runTool(tools.umount, [readonlyBindPath]);
        } catch {
          // Preserve the original mount setup failure.
        }
      }
      await dependencies.rmdir(readonlyBindPath).catch(() => undefined);
      throw error;
    }
    sharedDirectory = readonlyBindPath;
  }
  return { sharedDirectory, readonlyBindPath, mountTree };
}
