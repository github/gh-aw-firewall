import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { openArtifactDirectory, resolveArtifactOwner } from '../resolved-config-artifact';
import { isPathWithin } from '../path-containment';
import { resolveAgentRuntimeDir } from './outcome-protection';

const AGENT_RUNTIME_START_FILE = 'host-started-at-ms';
const AGENT_RUNTIME_INVOCATION_ENV = 'AWF_AGENT_RUNTIME_INVOCATION_ID';

function isSecureOwnerOnlyDirectory(dirPath: string): boolean {
  const stats = fs.statSync(dirPath);
  if (!stats.isDirectory()) return false;
  const effectiveUid = process.geteuid?.();
  if (effectiveUid !== undefined && stats.uid !== effectiveUid) return false;
  return (stats.mode & 0o022) === 0;
}

function nearestExistingAncestor(targetPath: string): string {
  let current = path.resolve(targetPath);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

/**
 * Traverses every path component from `/` with `O_NOFOLLOW` so a symlinked
 * ancestor (such as `api-proxy-logs`) can never redirect operations into
 * another directory tree.
 */
function openOrCreatePinnedDirectory(directory: string, createIfMissing: boolean): number {
  if (!createIfMissing) {
    return openArtifactDirectory(directory);
  }
  if (process.platform !== 'linux') {
    throw new Error('Safe agent runtime publication requires Linux procfs');
  }
  if (!path.isAbsolute(directory) || directory === '/' ||
    directory.split('/').slice(1).some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Agent runtime directory requires a clean absolute path');
  }
  let fd = fs.openSync('/', fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    for (const part of directory.slice(1).split('/')) {
      const segmentPath = `/proc/self/fd/${fd}/${part}`;
      let next: number;
      try {
        next = fs.openSync(
          segmentPath,
          fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        fs.mkdirSync(segmentPath, { mode: 0o700 });
        next = fs.openSync(
          segmentPath,
          fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
        );
      }
      fs.closeSync(fd);
      fd = next;
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function withPinnedAgentRuntimeDir(
  markerDir: string,
  createIfMissing: boolean,
  operation: (pinnedDirPath: string) => void,
): boolean {
  let directoryDescriptor: number | undefined;
  let tightened = false;
  try {
    const tempRoot = path.resolve(os.tmpdir());
    const resolvedMarkerDir = path.resolve(markerDir);
    if (isPathWithin(tempRoot, resolvedMarkerDir)) {
      const existingAncestor = nearestExistingAncestor(resolvedMarkerDir);
      if (!isSecureOwnerOnlyDirectory(existingAncestor)) return false;
    }
    directoryDescriptor = openOrCreatePinnedDirectory(resolvedMarkerDir, createIfMissing);
    const effectiveUid = process.geteuid?.();
    if (effectiveUid !== undefined && fs.fstatSync(directoryDescriptor).uid !== effectiveUid) {
      return false;
    }
    fs.fchmodSync(directoryDescriptor, 0o700);
    tightened = true;
    // Pin the directory across all file operations even if its parent is writable.
    operation(path.join('/proc/self/fd', String(directoryDescriptor)));
    fs.fchmodSync(directoryDescriptor, 0o755);
    tightened = false;
    return true;
  } catch {
    return false;
  } finally {
    if (directoryDescriptor !== undefined) {
      if (tightened) {
        try {
          fs.fchmodSync(directoryDescriptor, 0o755);
        } catch {
          // Best-effort restore so an earlier start marker remains readable.
        }
      }
      fs.closeSync(directoryDescriptor);
    }
  }
}

export function writePinnedAgentRuntimeFile(markerDir: string, fileName: string, contents: string): boolean {
  return withPinnedAgentRuntimeDir(markerDir, true, (pinnedDirPath) => {
    const pinnedFilePath = path.join(pinnedDirPath, fileName);
    // Replace any stale file or symlink without following it or trusting its value.
    try {
      fs.unlinkSync(pinnedFilePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const fileDescriptor = fs.openSync(
      pinnedFilePath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fs.writeSync(fileDescriptor, contents);
      fs.fchmodSync(fileDescriptor, 0o444);
    } finally {
      fs.closeSync(fileDescriptor);
    }
  });
}

function appendAgentRuntimeGithubEnv(record: string): boolean {
  const file = process.env.GITHUB_ENV;
  if (!file) return true;
  if (!path.isAbsolute(file) || /[\r\n]/.test(file)) return false;
  let ownerUid: number;
  try {
    ownerUid = resolveArtifactOwner().uid;
  } catch {
    return false;
  }
  let directory: number | undefined;
  let fd: number | undefined;
  try {
    directory = openArtifactDirectory(path.dirname(file));
    const directoryStat = fs.fstatSync(directory);
    if (directoryStat.uid !== ownerUid && directoryStat.uid !== 0) return false;
    fd = fs.openSync(
      `/proc/self/fd/${directory}/${path.basename(file)}`,
      fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.uid !== ownerUid && stat.uid !== 0)) return false;
    fs.writeFileSync(fd, record);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (directory !== undefined) fs.closeSync(directory);
  }
}

export function clearAgentRuntimeOutcomeDiscovery(): boolean {
  delete process.env[AGENT_RUNTIME_INVOCATION_ENV];
  return appendAgentRuntimeGithubEnv(`${AGENT_RUNTIME_INVOCATION_ENV}=\n`);
}

export function publishAgentRuntimeInvocationId(invocationId: string): boolean {
  if (/[\r\n]/.test(invocationId)) return false;
  return appendAgentRuntimeGithubEnv(`${AGENT_RUNTIME_INVOCATION_ENV}=${invocationId}\n`);
}

export function ensureAgentRuntimeStartMarker(
  workDir: string,
  proxyLogsDir: string | undefined,
  startedAtMs: number,
  dockerHostPathPrefix?: string,
): number | undefined {
  const markerDir = resolveAgentRuntimeDir(workDir, proxyLogsDir, dockerHostPathPrefix);
  return writePinnedAgentRuntimeFile(markerDir, AGENT_RUNTIME_START_FILE, `${startedAtMs}\n`)
    ? startedAtMs
    : undefined;
}
