import { formatError } from './backend-utils';
import type { MountTreeDependencies, MountTreeTools, StagedHostMountTree } from './mount-tree';
import type { RunningDaemon } from './virtiofsd-launch';

const STOP_TIMEOUT_MS = 2_000;

export interface VirtiofsdTeardownDependencies
  extends Pick<MountTreeDependencies, 'runTool' | 'rmdir'> {
  writeFile(filePath: string, contents: Buffer | string, options: { mode: number }): Promise<void>;
  rm(filePath: string, options: { force: true }): Promise<void>;
}

export async function stopVirtiofsdDaemons(
  running: RunningDaemon[],
  orphanedMountTrees: StagedHostMountTree[],
  shareDirectory: string,
  tools: Pick<MountTreeTools, 'umount'>,
  dependencies: VirtiofsdTeardownDependencies,
): Promise<void> {
  const errors: unknown[] = [];
  const remaining: RunningDaemon[] = [];
  for (const tree of [...orphanedMountTrees]) {
    try {
      await tree.unmount();
    } catch (error) {
      errors.push(error);
    }
    if (!tree.hasResidue) {
      orphanedMountTrees.splice(orphanedMountTrees.indexOf(tree), 1);
    }
  }
  for (const daemon of [...running].reverse()) {
    daemon.cleanupStarted = true;
    let processTerminated = daemon.process.exitCode !== null || daemon.process.signalCode !== null;
    try {
      if (!processTerminated) {
        daemon.process.kill('SIGTERM', { forceKillAfterTimeout: STOP_TIMEOUT_MS });
      }
      await daemon.process;
      processTerminated = daemon.process.exitCode !== null || daemon.process.signalCode !== null;
    } catch (error) {
      processTerminated = daemon.process.exitCode !== null || daemon.process.signalCode !== null;
      if (!processTerminated) {
        errors.push(error);
      }
    }
    if (!processTerminated) {
      remaining.unshift(daemon);
      continue;
    }
    try {
      const diagnostic = Buffer.concat([
        Buffer.from(`${JSON.stringify({
          exportTag: daemon.export.tag,
          parentPid: daemon.process.pid,
          exit: daemon.exit ?? null,
        })}\n`),
        Buffer.from('--- stdout ---\n'),
        daemon.stdout.contents(),
        Buffer.from('\n--- stderr ---\n'),
        daemon.stderr.contents(),
        Buffer.from('\n'),
      ]);
      await dependencies.writeFile(daemon.logPath, diagnostic, { mode: 0o600 });
    } catch (error) {
      errors.push(error);
    }
    if (!daemon.socketRemoved) {
      try {
        await dependencies.rm(daemon.socketPath, { force: true });
        daemon.socketRemoved = true;
      } catch (error) {
        errors.push(error);
      }
    }
    if (daemon.readonlyBindPath) {
      try {
        await dependencies.runTool(tools.umount, [daemon.readonlyBindPath]);
        await dependencies.rmdir(daemon.readonlyBindPath);
        daemon.readonlyBindPath = undefined;
      } catch (error) {
        errors.push(error);
      }
    }
    if (daemon.mountTree) {
      try {
        await daemon.mountTree.unmount();
      } catch (error) {
        errors.push(error);
      }
      if (!daemon.mountTree.hasResidue) daemon.mountTree = undefined;
    }
    if (!daemon.socketRemoved || daemon.readonlyBindPath || daemon.mountTree) {
      remaining.unshift(daemon);
    }
  }
  running.splice(0, running.length, ...remaining);
  if (running.length === 0 && orphanedMountTrees.length === 0) {
    try {
      await dependencies.rmdir(shareDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new Error(`virtiofsd cleanup failed: ${errors.map(formatError).join('; ')}`);
  }
}
