import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { logger } from '../logger';
import { openArtifactDirectory, resolveArtifactOwner } from '../resolved-config-artifact';
import { preservedArtifactDirectory } from '../log-paths';
import { roots, snapshotEvidenceBaseline, type Config, type EvidenceBaseline } from './evidence-reader';

export interface Collection {
  id: string;
  baseline: EvidenceBaseline;
  lock: string;
  lockFd?: number;
  lockDirectory?: number;
  artifact?: { dev: number; ino: number; name: string };
  unsafe: boolean;
}
const collections = new WeakMap<object, Collection>();

export function getSessionArtifactCollection(config: Config): Collection | undefined {
  return collections.get(config);
}

/** Snapshot append-only input before any sidecar starts; a shared directory has one collector. */
export function beginSessionArtifact(config: Config): boolean {
  const existing = collections.get(config);
  if (existing) return existing.lockFd !== undefined;
  const { logRoot } = roots(config);
  const state: Collection = { id: randomUUID(), baseline: new Map(), lock: '', unsafe: true };
  collections.set(config, state);
  let unsafe = !clearSessionArtifactDiscovery();
  try {
    const dir = openArtifactDirectory(logRoot);
    try {
      state.lock = `/proc/self/fd/${dir}/.awf-session-collection.lock`;
      state.lockFd = fs.openSync(state.lock, 'wx+', 0o600);
      fs.writeFileSync(state.lockFd, state.id);
      state.lockDirectory = dir;
    } finally {
      if (state.lockDirectory === undefined) fs.closeSync(dir);
    }
  } catch {
    try {
      const dir = openArtifactDirectory(logRoot);
      try {
        const fd = fs.openSync(`/proc/self/fd/${dir}/.awf-session-collection.lock`,
          fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          const stat = fs.fstatSync(fd);
          if (stat.isFile() && stat.nlink === 1) {
            const contents = Buffer.alloc(37);
            const length = fs.readSync(fd, contents, 0, contents.length, 0);
            if (length === 36 &&
                /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(contents.subarray(0, length).toString())) {
              fs.writeFileSync(fd, '\nconflict');
            }
          }
        } finally { fs.closeSync(fd); }
      } finally { fs.closeSync(dir); }
    } catch { /* The other collector also checks its lock before publishing. */ }
    state.lock = '';
    return false;
  }

  snapshotEvidenceBaseline(config, state.baseline, () => { unsafe = true; });
  state.unsafe = unsafe;
  return true;
}

export function clearSessionArtifactDiscovery(): boolean {
  delete process.env.AWF_SESSION_ARTIFACT;
  return appendGithubEnv('AWF_SESSION_ARTIFACT=\n');
}

export function appendGithubEnv(record: string): boolean {
  const file = process.env.GITHUB_ENV;
  if (!file) return true;
  if (!path.isAbsolute(file) || /[\r\n]/.test(file)) return false;
  const uid = process.geteuid?.();
  if (uid === undefined) return false;
  let ownerUid = uid;
  try {
    ownerUid = resolveArtifactOwner().uid;
  } catch {
    return false;
  }
  const allowedUid = (candidate: number): boolean =>
    candidate === uid || candidate === ownerUid || candidate === 0;
  let directory: number | undefined;
  let fd: number | undefined;
  try {
    directory = openArtifactDirectory(path.dirname(file));
    const directoryStat = fs.fstatSync(directory);
    if (!allowedUid(directoryStat.uid)) return false;
    fd = fs.openSync(`/proc/self/fd/${directory}/${path.basename(file)}`,
      fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !allowedUid(stat.uid)) return false;
    fs.writeFileSync(fd, record);
    return true;
  } catch { return false; }
  finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (directory !== undefined) fs.closeSync(directory);
  }
}

export function verifyCollectionLock(state: Collection | undefined, fail: () => void): void {
  if (state?.lockFd !== undefined) {
    try {
      const bytes = Buffer.alloc(Buffer.byteLength(state.id) + 1);
      if (fs.readSync(state.lockFd, bytes, 0, bytes.length, 0) !== bytes.length - 1 ||
          bytes.subarray(0, -1).toString() !== state.id) fail();
      const lock = fs.lstatSync(state.lock);
      const held = fs.fstatSync(state.lockFd);
      if (lock.dev !== held.dev || lock.ino !== held.ino || lock.nlink !== 1) fail();
    } catch { fail(); }
  }
}

export function publishSessionArtifactPath(config: Config): void {
  const artifact = collections.get(config)?.artifact;
  if (!artifact) return;
  const { logRoot } = roots(config);
  const directoryPath = config.proxyLogsDir || config.keepContainers
    ? logRoot : preservedArtifactDirectory(config.workDir, 'squid-logs');
  const published = path.join(directoryPath, artifact.name);
  let directory: number | undefined;
  let fd: number | undefined;
  try {
    if (/[\r\n]/.test(published)) throw new Error('Invalid artifact path');
    directory = openArtifactDirectory(directoryPath);
    fd = fs.openSync(`/proc/self/fd/${directory}/${artifact.name}`,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== artifact.dev || stat.ino !== artifact.ino) {
      throw new Error('Preserved artifact unavailable');
    }
    if (!appendGithubEnv(`AWF_SESSION_ARTIFACT=${published}\n`)) throw new Error('Discovery unavailable');
    logger.info(`Native AWF session artifact: ${published}`);
  } catch {
    logger.warn('Could not publish native AWF session artifact discovery; use legacy logs instead.');
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* Best effort during teardown. */ }
    if (directory !== undefined) try { fs.closeSync(directory); } catch { /* Best effort during teardown. */ }
  }
}

export function releaseSessionArtifact(config: Config): void {
  const state = collections.get(config);
  if (state?.lock) {
    try {
      const stat = fs.lstatSync(state.lock);
      const held = state.lockFd === undefined ? undefined : fs.fstatSync(state.lockFd);
      if (held && stat.dev === held.dev && stat.ino === held.ino) fs.unlinkSync(state.lock);
    } catch { /* Best effort; a stale lock fails closed. */ }
    state.lock = '';
  }
  if (state?.lockFd !== undefined) {
    try { fs.closeSync(state.lockFd); } catch { /* Best effort during teardown. */ }
    state.lockFd = undefined;
  }
  if (state?.lockDirectory !== undefined) {
    try { fs.closeSync(state.lockDirectory); } catch { /* Best effort during teardown. */ }
    state.lockDirectory = undefined;
  }
}

export function hasSessionArtifactCollection(config: Config): boolean {
  return collections.has(config);
}
