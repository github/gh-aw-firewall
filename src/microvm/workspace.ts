import { promises as fs } from 'fs';
import * as path from 'path';
import {
  defaultMicrovmWorkspaceImageDependencies,
  prepareMicrovmWorkspaceImage,
  type MicrovmWorkspaceHostTools,
  type MicrovmWorkspaceImageConfig,
  type MicrovmWorkspaceImageDependencies,
  type MicrovmWorkspacePreparation,
} from './workspace-image';
import {
  assertDebugfsOperand,
  assertSafeRunId,
} from './workspace-guards';
import {
  assertExactWorkspaceManifest,
  assertNoWorkspaceConflicts,
  buildMicrovmWorkspaceManifest,
  type MicrovmWorkspaceManifest,
} from './workspace-manifest';

export {
  MICROVM_DEFAULT_MAX_WORKSPACE_IMAGE_BYTES,
  MICROVM_MIN_WORKSPACE_IMAGE_BYTES,
  calculateMicrovmWorkspaceImageBytes,
  type MicrovmWorkspaceHostTools,
  type MicrovmWorkspaceImageConfig,
  type MicrovmWorkspaceImageDependencies,
  type MicrovmWorkspacePreparation,
} from './workspace-image';
export {
  assertNoWorkspaceConflicts,
  buildMicrovmWorkspaceManifest,
  type MicrovmWorkspaceManifest,
  type MicrovmWorkspaceManifestEntry,
} from './workspace-manifest';

/** Orchestrates host-side image preparation, post-stop extraction, and cleanup. */
export class MicrovmWorkspaceImage {
  readonly runDirectory: string;
  readonly stagingDirectory: string;
  readonly workspaceImagePath: string;
  readonly rootfsImagePath: string;
  readonly recoveryImagePath: string;
  private originalManifest: MicrovmWorkspaceManifest | undefined;
  private prepared = false;
  private extractionSucceeded = false;
  private recoveryPreserved = false;

  constructor(
    private readonly config: MicrovmWorkspaceImageConfig,
    private readonly dependencies: MicrovmWorkspaceImageDependencies =
      defaultMicrovmWorkspaceImageDependencies,
    private readonly tools?: MicrovmWorkspaceHostTools,
  ) {
    assertSafeRunId(config.runId);
    this.runDirectory = path.join(config.workDir, 'microvm-images', config.runId);
    this.stagingDirectory = path.join(this.runDirectory, 'staging');
    this.workspaceImagePath = path.join(this.runDirectory, 'workspace.ext4');
    this.rootfsImagePath = path.join(this.runDirectory, 'rootfs.ext4');
    this.recoveryImagePath = path.join(
      config.workspacePath,
      '.awf-microvm-recovery',
      `${config.runId}-workspace.ext4`,
    );
  }

  private runTool(
    command: 'mke2fs' | 'debugfs' | 'e2fsck' | 'rsync',
    args: readonly string[],
  ): Promise<void> {
    return this.dependencies.runTool(this.tools?.[command] ?? command, args);
  }

  async prepare(): Promise<MicrovmWorkspacePreparation> {
    if (this.prepared) throw new Error('microVM workspace image is already prepared');
    const prepared = await prepareMicrovmWorkspaceImage(
      this.config,
      this.runDirectory,
      this.stagingDirectory,
      this.workspaceImagePath,
      this.dependencies,
      this.tools,
    );
    this.originalManifest = prepared.originalManifest;
    this.prepared = true;
    return {
      workspaceImagePath: this.workspaceImagePath,
      rootfsImagePath: this.rootfsImagePath,
      imageBytes: prepared.imageBytes,
      originalManifest: prepared.originalManifest,
    };
  }

  /**
   * Must only be called after the microVM process has terminated.
   */
  async extractAfterStop(changedImagePath = this.workspaceImagePath): Promise<void> {
    if (!this.prepared || !this.originalManifest) {
      throw new Error('microVM workspace image has not been prepared');
    }
    if (this.extractionSucceeded) return;
    const extractionDirectory = path.join(this.runDirectory, 'extracted');
    try {
      await fs.rm(extractionDirectory, { recursive: true, force: true });
      await fs.mkdir(extractionDirectory, { recursive: true, mode: 0o700 });
      assertDebugfsOperand(extractionDirectory, 'extraction directory');
      await this.runTool('e2fsck', ['-f', '-y', changedImagePath]);
      await this.runTool('debugfs', [
        '-R', `rdump / ${extractionDirectory}`,
        changedImagePath,
      ]);
      await fs.rm(path.join(extractionDirectory, '.awf-home'), {
        recursive: true,
        force: true,
      });
      await fs.rm(path.join(extractionDirectory, 'lost+found'), {
        recursive: true,
        force: true,
      });
      const guestManifest = await buildMicrovmWorkspaceManifest(extractionDirectory);
      const currentManifest = await buildMicrovmWorkspaceManifest(this.config.workspacePath);
      assertNoWorkspaceConflicts(this.originalManifest, guestManifest, currentManifest);
      await this.applyWorkspaceUpdateAtomically(extractionDirectory, guestManifest);
      this.extractionSucceeded = true;
    } catch (error) {
      await this.preserveRecoveryImage(changedImagePath);
      throw new Error(
        `microVM workspace copy-back failed; changed image preserved at ` +
        `${this.recoveryImagePath}: ${formatError(error)}`,
      );
    }
  }

  async cleanup(discardUnstarted = false): Promise<void> {
    if (
      this.prepared &&
      !discardUnstarted &&
      !this.extractionSucceeded &&
      !this.recoveryPreserved
    ) {
      return;
    }
    await fs.rm(this.runDirectory, { recursive: true, force: true });
  }

  private async preserveRecoveryImage(changedImagePath: string): Promise<void> {
    if (this.recoveryPreserved) return;
    await fs.mkdir(path.dirname(this.recoveryImagePath), {
      recursive: true,
      mode: 0o700,
    });
    const temporary = `${this.recoveryImagePath}.tmp-${process.pid}`;
    await fs.copyFile(changedImagePath, temporary);
    await fs.chmod(temporary, 0o600);
    await fs.rename(temporary, this.recoveryImagePath);
    this.recoveryPreserved = true;
  }

  private async applyWorkspaceUpdateAtomically(
    guestWorkspace: string,
    guestManifest: MicrovmWorkspaceManifest,
  ): Promise<void> {
    const workspaceParent = path.dirname(this.config.workspacePath);
    const workspaceName = path.basename(this.config.workspacePath);
    const mergeDirectory = path.join(
      workspaceParent,
      `.${workspaceName}.awf-merge-${this.config.runId}`,
    );
    const backupDirectory = path.join(
      workspaceParent,
      `.${workspaceName}.awf-backup-${this.config.runId}`,
    );
    await fs.rm(mergeDirectory, { recursive: true, force: true });
    await fs.rm(backupDirectory, { recursive: true, force: true });
    await fs.mkdir(mergeDirectory, { recursive: true, mode: 0o700 });
    await this.runTool('rsync', [
      '-a',
      '--delete',
      '--safe-links',
      `${guestWorkspace}${path.sep}`,
      `${mergeDirectory}${path.sep}`,
    ]);
    const stagedManifest = await buildMicrovmWorkspaceManifest(mergeDirectory);
    assertExactWorkspaceManifest(guestManifest, stagedManifest, 'staged workspace');
    const latestManifest = await buildMicrovmWorkspaceManifest(this.config.workspacePath);
    assertNoWorkspaceConflicts(this.originalManifest!, guestManifest, latestManifest);

    let backupPending = false;
    try {
      await fs.rename(this.config.workspacePath, backupDirectory);
      backupPending = true;
      await fs.rename(mergeDirectory, this.config.workspacePath);
      backupPending = false;
    } catch (error) {
      if (backupPending) {
        try {
          await fs.rename(backupDirectory, this.config.workspacePath);
          backupPending = false;
        } catch {
          // keep original failure message from the copy-back path
        }
      }
      throw error;
    } finally {
      await fs.rm(mergeDirectory, { recursive: true, force: true });
      if (!backupPending) {
        await fs.rm(backupDirectory, { recursive: true, force: true });
      }
    }
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
