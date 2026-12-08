import { promises as fs } from 'fs';
import * as path from 'path';
import execa from 'execa';
import {
  CREDENTIAL_ENTRIES,
  HOME_TOOL_PATHS,
} from '../config/mount-policy';
import { MicrovmRootfsPreparer } from './rootfs';
import { assertContained, normalizeRelative } from './workspace-guards';
import {
  buildMicrovmWorkspaceManifest,
  walkMicrovmWorkspaceTree,
  type MicrovmWorkspaceManifest,
} from './workspace-manifest';

const MIB = 1024 * 1024;
export const MICROVM_MIN_WORKSPACE_IMAGE_BYTES = 256 * MIB;
export const MICROVM_DEFAULT_MAX_WORKSPACE_IMAGE_BYTES = 8 * 1024 * MIB;
const WORKSPACE_IMAGE_HEADROOM_BYTES = 128 * MIB;
const WORKSPACE_BLOCK_BYTES = 4096;
const E2FSCK_REPAIR_EXIT_CODE = 1;

export interface MicrovmWorkspaceHostTools {
  readonly mke2fs: string;
  readonly debugfs: string;
  readonly e2fsck: string;
  readonly rsync: string;
}

export interface MicrovmWorkspaceImageConfig {
  readonly runId: string;
  readonly workDir: string;
  readonly workspacePath: string;
  readonly homePath: string;
  readonly baseRootfsPath: string;
  readonly supervisorBinaryPath: string;
  readonly supervisorSha256: string;
  readonly supervisorGuestPath?: string;
  readonly maxImageBytes?: number;
  readonly uid: number;
  readonly gid: number;
}

export interface MicrovmWorkspaceImageDependencies {
  runTool(command: string, args: readonly string[]): Promise<void>;
}

export interface MicrovmWorkspacePreparation {
  readonly workspaceImagePath: string;
  readonly rootfsImagePath: string;
  readonly imageBytes: number;
  readonly originalManifest: MicrovmWorkspaceManifest;
}

export const defaultMicrovmWorkspaceImageDependencies: MicrovmWorkspaceImageDependencies = {
  runTool: async (command, args) => {
    const result = await execa(command, [...args], {
      reject: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    });
    if (result.exitCode === 0) return;
    if (
      (command === 'e2fsck' || command.endsWith('/e2fsck')) &&
      result.exitCode === E2FSCK_REPAIR_EXIT_CODE
    ) return;
    throw new Error(
      `${command} exited with code ${result.exitCode}: ` +
      `${result.stderr.trim() || result.stdout.trim()}`,
    );
  },
};

export function calculateMicrovmWorkspaceImageBytes(
  contentBytes: number,
  maximumBytes = MICROVM_DEFAULT_MAX_WORKSPACE_IMAGE_BYTES,
): number {
  if (!Number.isSafeInteger(contentBytes) || contentBytes < 0) {
    throw new Error(`Invalid microVM workspace content size: ${contentBytes}`);
  }
  if (
    !Number.isSafeInteger(maximumBytes) ||
    maximumBytes < MICROVM_MIN_WORKSPACE_IMAGE_BYTES
  ) {
    throw new Error(
      `microVM workspace image cap must be at least ` +
      `${MICROVM_MIN_WORKSPACE_IMAGE_BYTES} bytes`,
    );
  }
  const withHeadroom = Math.ceil(contentBytes * 1.25) +
    WORKSPACE_IMAGE_HEADROOM_BYTES;
  const requested = Math.max(MICROVM_MIN_WORKSPACE_IMAGE_BYTES, withHeadroom);
  const aligned = Math.ceil(requested / WORKSPACE_BLOCK_BYTES) *
    WORKSPACE_BLOCK_BYTES;
  if (aligned > maximumBytes) {
    throw new Error(
      `microVM workspace requires ${aligned} bytes, exceeding cap ${maximumBytes}`,
    );
  }
  return aligned;
}

export async function prepareMicrovmWorkspaceImage(
  config: MicrovmWorkspaceImageConfig,
  runDirectory: string,
  stagingDirectory: string,
  workspaceImagePath: string,
  dependencies: MicrovmWorkspaceImageDependencies,
  tools?: MicrovmWorkspaceHostTools,
): Promise<Pick<MicrovmWorkspacePreparation, 'imageBytes' | 'originalManifest'>> {
  const runTool = (
    command: 'mke2fs' | 'debugfs' | 'e2fsck' | 'rsync',
    args: readonly string[],
  ): Promise<void> => dependencies.runTool(tools?.[command] ?? command, args);
  await fs.mkdir(path.join(stagingDirectory, 'workspace'), {
    recursive: true,
    mode: 0o700,
  });
  await fs.mkdir(path.join(stagingDirectory, 'workspace', '.awf-home'), {
    recursive: true,
    mode: 0o700,
  });
  await applySafeOwnership(
    path.join(stagingDirectory, 'workspace'),
    config.uid,
    config.gid,
  );
  await applySafeOwnership(
    path.join(stagingDirectory, 'workspace', '.awf-home'),
    config.uid,
    config.gid,
  );
  try {
    await fs.lstat(path.join(config.workspacePath, '.awf-home'));
    throw new Error(
      'Workspace contains reserved microVM guest home path: .awf-home',
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await copySafeTree(
    config.workspacePath,
    path.join(stagingDirectory, 'workspace'),
    config.workspacePath,
    config.uid,
    config.gid,
  );
  await copyAllowedHomeState(config, stagingDirectory);
  const originalManifest = await buildMicrovmWorkspaceManifest(config.workspacePath);

  const imageRoot = path.join(stagingDirectory, 'workspace');
  const stagingUsage = await calculateTreeUsage(imageRoot);
  const imageBytes = calculateMicrovmWorkspaceImageBytes(
    stagingUsage.bytes + stagingUsage.entries * WORKSPACE_BLOCK_BYTES,
    config.maxImageBytes,
  );
  const inodeCount = Math.max(8192, Math.ceil(stagingUsage.entries * 1.25) + 1024);
  const workspaceImage = await fs.open(workspaceImagePath, 'wx', 0o600);
  try {
    await workspaceImage.truncate(imageBytes);
  } finally {
    await workspaceImage.close();
  }
  await runTool('mke2fs', [
    '-t', 'ext4',
    '-F',
    '-q',
    '-b', String(WORKSPACE_BLOCK_BYTES),
    '-N', String(inodeCount),
    '-d', imageRoot,
    // mke2fs -d populates file/subdirectory contents and their metadata, but
    // not the filesystem root inode. Its ownership defaults to the user
    // running mke2fs (root here), which prevents the non-root guest identity
    // from writing directly into the workspace mount root. Match the root
    // inode ownership to the guest identity so the mount remains writable.
    '-E', `root_owner=${config.uid}:${config.gid}`,
    workspaceImagePath,
    String(imageBytes / WORKSPACE_BLOCK_BYTES),
  ]);

  const preparer = new MicrovmRootfsPreparer({
    runDirectory,
    baseRootfsPath: config.baseRootfsPath,
    supervisorBinaryPath: config.supervisorBinaryPath,
    supervisorSha256: config.supervisorSha256,
    supervisorGuestPath: config.supervisorGuestPath,
  }, {
    runTool: (command, args) => dependencies.runTool(
      tools?.[command as keyof MicrovmWorkspaceHostTools] ?? command,
      args,
    ),
    copyRootfs: fs.copyFile,
  });
  await preparer.prepare();
  return { imageBytes, originalManifest };
}

async function copyAllowedHomeState(
  config: MicrovmWorkspaceImageConfig,
  stagingDirectory: string,
): Promise<void> {
  const excluded = CREDENTIAL_ENTRIES.map((entry) => normalizeRelative(entry.path));
  const homeDestinationRoot = path.join(stagingDirectory, 'workspace', '.awf-home');
  await fs.mkdir(homeDestinationRoot, { recursive: true, mode: 0o700 });
  await applySafeOwnership(homeDestinationRoot, config.uid, config.gid);

  for (const toolPath of HOME_TOOL_PATHS) {
    const source = path.join(config.homePath, toolPath);
    let stat;
    try {
      stat = await fs.lstat(source);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`Allowed home state must be a real directory: ${source}`);
    }
    let destination = homeDestinationRoot;
    for (const segment of toolPath.split('/')) {
      destination = path.join(destination, segment);
      await fs.mkdir(destination, { recursive: true, mode: 0o700 });
      await applySafeOwnership(destination, config.uid, config.gid);
    }
    await copySafeTree(
      source,
      destination,
      config.homePath,
      config.uid,
      config.gid,
      (relativeHomePath) => excluded.some((credentialPath) => (
        relativeHomePath === credentialPath ||
        relativeHomePath.startsWith(`${credentialPath}/`)
      )),
    );
  }
}

async function copySafeTree(
  source: string,
  destination: string,
  safetyRoot: string,
  uid: number,
  gid: number,
  exclude: (relativeToSafetyRoot: string) => boolean = () => false,
): Promise<void> {
  await walkMicrovmWorkspaceTree(source, safetyRoot, async (absolutePath, relativePath, stat) => {
    if (relativePath === '') return;
    if (exclude(relativePath)) return 'skip';
    const relativeToSource = path.relative(source, absolutePath);
    const target = path.join(destination, relativeToSource);
    assertContained(destination, target, 'workspace staging destination');
    if (stat.isDirectory()) {
      await fs.mkdir(target, { recursive: true, mode: stat.mode & 0o7777 });
      await fs.chmod(target, stat.mode & 0o7777);
      await applySafeOwnership(target, uid, gid);
    } else if (stat.isFile()) {
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.copyFile(absolutePath, target);
      await fs.chmod(target, stat.mode & 0o7777);
      await applySafeOwnership(target, uid, gid);
      await fs.utimes(target, stat.atime, stat.mtime);
    } else if (stat.isSymbolicLink()) {
      const linkTarget = await fs.readlink(absolutePath);
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.symlink(linkTarget, target);
      await applySafeOwnership(target, uid, gid, true);
    }
  });
}

async function calculateTreeUsage(root: string): Promise<{ bytes: number; entries: number }> {
  let bytes = 0;
  let entries = 0;
  await walkMicrovmWorkspaceTree(root, root, async (_absolutePath, relativePath, stat) => {
    if (!relativePath) return;
    entries += 1;
    if (stat.isFile()) bytes += stat.size;
  });
  return { bytes, entries };
}

async function applySafeOwnership(
  target: string,
  uid: number,
  gid: number,
  symbolicLink = false,
): Promise<void> {
  if (
    !Number.isInteger(uid) ||
    uid <= 0 ||
    !Number.isInteger(gid) ||
    gid <= 0 ||
    uid > 0xffff_ffff ||
    gid > 0xffff_ffff
  ) {
    throw new Error(`Invalid microVM workspace identity: ${uid}:${gid}`);
  }
  const currentUid = process.getuid?.();
  const currentGid = process.getgid?.();
  if (currentUid !== 0 && (currentUid !== uid || currentGid !== gid)) {
    throw new Error(
      `Cannot map microVM workspace ownership to ${uid}:${gid} as ` +
      `${String(currentUid)}:${String(currentGid)}`,
    );
  }
  if (symbolicLink) await fs.lchown(target, uid, gid);
  else await fs.chown(target, uid, gid);
}
