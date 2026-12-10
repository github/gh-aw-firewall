import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveAgentHome } from './agent-home';
import { HOME_TOOL_PATHS } from './config/mount-policy';
import { runtimeUsesComposeAgent } from './container-runtime';
import { logger } from './logger';
import { openArtifactDirectory, resolveArtifactOwner } from './resolved-config-artifact';
import { resolveSensitivePaths, type SensitivePathRuntime } from './sensitive-paths';
import { resolveRunnerVisibleHostPath } from './services/host-path-prefix';

const AGENT_RUNTIME_START_FILE = 'host-started-at-ms';
const AGENT_RUNTIME_OUTCOME_FILE = 'host-outcome.json';
const AGENT_RUNTIME_INVOCATION_ENV = 'AWF_AGENT_RUNTIME_INVOCATION_ID';

export type AgentRuntimeOutcome = 'exited' | 'timed_out' | 'cancelled';

export interface AgentRuntimeOutcomeRecord {
  schemaVersion: 1;
  invocationId: string;
  outcome: AgentRuntimeOutcome;
  exitCode: number;
  agentTimeoutMinutes?: number;
  recordedAt: string;
}

export interface AgentRuntimeOutcomeWriteOptions {
  workDir: string;
  proxyLogsDir?: string;
  dockerHostPathPrefix?: string;
  invocationId: string;
  outcome: AgentRuntimeOutcome;
  exitCode: number;
  agentTimeoutMinutes?: number;
}

export interface AgentRuntimeOutcomeFinalizer {
  readonly invocationId: string;
  clearPrior(): void;
  beginOwnedSession(): void;
  endOwnedSession(): void;
  finalize(outcome: AgentRuntimeOutcome, exitCode: number): boolean;
}

export interface AgentRuntimeOutcomeConfig {
  workDir: string;
  proxyLogsDir?: string;
  agentTimeout?: number;
  dockerHostPathPrefix?: string;
  containerRuntime?: string;
  enableDind?: boolean;
  containerWorkDir?: string;
  sessionStateDir?: string;
  volumeMounts?: string[];
  homeDir?: string;
  chrootHomeDir?: string;
}

function isPathWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function pathsOverlap(left: string, right: string): boolean {
  return isPathWithin(left, right) || isPathWithin(right, left);
}

function resolvePathThroughExistingAncestor(candidate: string): string {
  const missing: string[] = [];
  let current = path.resolve(candidate);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  try {
    const resolvedAncestor = fs.realpathSync.native(current);
    return path.resolve(resolvedAncestor, ...missing);
  } catch {
    return path.resolve(candidate);
  }
}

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

function resolveAgentRuntimeDir(
  workDir: string,
  proxyLogsDir?: string,
  dockerHostPathPrefix?: string,
): string {
  const logsDir = path.join(proxyLogsDir || workDir, 'api-proxy-logs');
  return path.join(resolveRunnerVisibleHostPath(logsDir, dockerHostPathPrefix), 'agent-runtime');
}

function toSensitivePathRuntime(containerRuntime: string | undefined): SensitivePathRuntime | undefined {
  if (runtimeUsesComposeAgent(containerRuntime)) {
    return 'docker';
  }
  if (containerRuntime === 'cloud-hypervisor' || containerRuntime === 'nvx') {
    return containerRuntime;
  }
  return undefined;
}

function parseCustomMount(volume: string): { source: string; target?: string; readOnly: boolean } | undefined {
  const parts = volume.split(':');
  const source = parts[0];
  if (!source || !path.isAbsolute(source)) return undefined;
  const target = parts[1] && path.isAbsolute(parts[1]) ? parts[1] : undefined;
  const options = parts[2]?.split(',') ?? [];
  return { source, target, readOnly: options.includes('ro') };
}

function candidatePaths(rawPath: string, dockerHostPathPrefix?: string): string[] {
  const raw = path.resolve(rawPath);
  const translated = path.resolve(resolveRunnerVisibleHostPath(rawPath, dockerHostPathPrefix));
  return [...new Set([
    raw,
    resolvePathThroughExistingAncestor(raw),
    translated,
    resolvePathThroughExistingAncestor(translated),
  ])];
}

function customMountExposesTarget(
  volume: string,
  targetCandidates: readonly string[],
  maskedRoots: readonly string[],
  dockerHostPathPrefix?: string,
): boolean {
  const parsed = parseCustomMount(volume);
  if (!parsed || parsed.readOnly) return false;
  const sourceCandidates = candidatePaths(parsed.source, dockerHostPathPrefix);
  const overlaps = sourceCandidates.some((src) => targetCandidates.some((tgt) => pathsOverlap(src, tgt)));
  if (!overlaps) return false;
  if (!parsed.target) return true;
  // A custom bind exposes an unmasked alias unless its container target maps
  // back onto the same canonical path that is covered by a sensitive-path mask.
  const canonicalTarget = parsed.target.startsWith('/host/')
    ? parsed.target.slice('/host'.length)
    : parsed.target;
  const canonicalSource = path.resolve(parsed.source);
  if (path.resolve(canonicalTarget) !== canonicalSource) {
    return true;
  }
  return !maskedRoots.some((masked) => isPathWithin(path.resolve(masked), targetCandidates[0]));
}

/**
 * Returns true only when the resolved `api-proxy-logs` destination is isolated
 * from agent writes under the active runtime's mount and masking policy.
 */
export function isAgentRuntimeOutcomeProtected(
  config: AgentRuntimeOutcomeConfig,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): boolean {
  if (config.enableDind) return false;
  const sensitiveRuntime = toSensitivePathRuntime(config.containerRuntime);
  if (!sensitiveRuntime) return false;

  const rawApiProxyLogsDir = path.join(config.proxyLogsDir || config.workDir, 'api-proxy-logs');
  const targetCandidates = candidatePaths(rawApiProxyLogsDir, config.dockerHostPathPrefix);
  const maskedRoots = resolveSensitivePaths(sensitiveRuntime, { workDir: config.workDir })
    .map((entry) => entry.path);

  // Reject any writable custom mount that exposes the destination through an unmasked alias.
  for (const volume of config.volumeMounts ?? []) {
    if (customMountExposesTarget(volume, targetCandidates, maskedRoots, config.dockerHostPathPrefix)) {
      return false;
    }
  }

  const runnerVisibleApiProxyLogsDir = path.dirname(
    resolveAgentRuntimeDir(config.workDir, config.proxyLogsDir, config.dockerHostPathPrefix),
  );
  const literalTarget = path.resolve(runnerVisibleApiProxyLogsDir);
  const resolvedTarget = resolvePathThroughExistingAncestor(runnerVisibleApiProxyLogsDir);
  for (const maskedRoot of maskedRoots) {
    const literalMasked = path.resolve(maskedRoot);
    const resolvedMasked = resolvePathThroughExistingAncestor(maskedRoot);
    if (isPathWithin(literalMasked, literalTarget) && isPathWithin(resolvedMasked, resolvedTarget)) {
      return true;
    }
  }

  const workspace = env.GITHUB_WORKSPACE || cwd;
  const home = resolveAgentHome(config as Parameters<typeof resolveAgentHome>[0]);
  const exposedRoots: string[] = [
    workspace,
    '/tmp/gh-aw',
    ...HOME_TOOL_PATHS.map((toolPath) => path.join(home, toolPath)),
  ];
  if (config.containerWorkDir && path.isAbsolute(config.containerWorkDir)) {
    exposedRoots.push(config.containerWorkDir);
  }
  if (config.sessionStateDir && path.isAbsolute(config.sessionStateDir)) {
    exposedRoots.push(config.sessionStateDir);
  }

  for (const exposed of exposedRoots) {
    const exposedCandidates = candidatePaths(exposed, config.dockerHostPathPrefix);
    if (exposedCandidates.some((src) => targetCandidates.some((tgt) => pathsOverlap(src, tgt)))) {
      return false;
    }
  }

  return true;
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

function withPinnedAgentRuntimeDir(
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

function writePinnedAgentRuntimeFile(markerDir: string, fileName: string, contents: string): boolean {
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

function publishAgentRuntimeInvocationId(invocationId: string): boolean {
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

export function clearAgentRuntimeOutcome(
  workDir: string,
  proxyLogsDir?: string,
  dockerHostPathPrefix?: string,
): boolean {
  const markerDir = resolveAgentRuntimeDir(workDir, proxyLogsDir, dockerHostPathPrefix);
  if (!fs.existsSync(markerDir)) {
    return true;
  }
  return withPinnedAgentRuntimeDir(markerDir, false, (pinnedDirPath) => {
    const pinnedOutcomePath = path.join(pinnedDirPath, AGENT_RUNTIME_OUTCOME_FILE);
    try {
      fs.unlinkSync(pinnedOutcomePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  });
}

export function writeAgentRuntimeOutcome(
  options: AgentRuntimeOutcomeWriteOptions,
): AgentRuntimeOutcomeRecord | undefined {
  const record: AgentRuntimeOutcomeRecord = {
    schemaVersion: 1,
    invocationId: options.invocationId,
    outcome: options.outcome,
    exitCode: options.exitCode,
    ...(options.agentTimeoutMinutes !== undefined
      ? { agentTimeoutMinutes: options.agentTimeoutMinutes }
      : {}),
    recordedAt: new Date().toISOString(),
  };
  const markerDir = resolveAgentRuntimeDir(
    options.workDir,
    options.proxyLogsDir,
    options.dockerHostPathPrefix,
  );
  return writePinnedAgentRuntimeFile(
    markerDir,
    AGENT_RUNTIME_OUTCOME_FILE,
    `${JSON.stringify(record)}\n`,
  )
    ? record
    : undefined;
}

export function createAgentRuntimeOutcomeFinalizer(
  config: AgentRuntimeOutcomeConfig,
  invocationId: string = randomUUID(),
  options: { requireOwnership?: boolean } = {},
): AgentRuntimeOutcomeFinalizer {
  const requireOwnership = options.requireOwnership === true;
  let finalizedOutcome: AgentRuntimeOutcome | undefined;
  let owned = !requireOwnership;
  let closed = false;
  let pendingCancellationExitCode: number | undefined;
  let warnedUnprotected = false;
  let publishedInvocationId = false;

  const ensureProtected = (): boolean => {
    try {
      if (isAgentRuntimeOutcomeProtected(config)) return true;
    } catch (error) {
      if (!warnedUnprotected) {
        warnedUnprotected = true;
        logger.warn('Could not verify host runtime outcome isolation; skipping record:', error);
      }
      return false;
    }
    if (!warnedUnprotected) {
      warnedUnprotected = true;
      logger.warn(
        'Skipping host runtime outcome record: destination is not isolated from the agent runtime',
      );
    }
    return false;
  };

  const writeFinal = (outcome: AgentRuntimeOutcome, exitCode: number): boolean => {
    if (!ensureProtected()) {
      if (outcome === 'cancelled' && publishedInvocationId) {
        clearAgentRuntimeOutcomeDiscovery();
        publishedInvocationId = false;
      }
      return false;
    }
    const record = writeAgentRuntimeOutcome({
      workDir: config.workDir,
      proxyLogsDir: config.proxyLogsDir,
      dockerHostPathPrefix: config.dockerHostPathPrefix,
      invocationId,
      outcome,
      exitCode,
      agentTimeoutMinutes: config.agentTimeout,
    });
    if (record === undefined) {
      logger.warn(`Could not persist host runtime outcome (${outcome}, exitCode=${exitCode})`);
      if (outcome === 'cancelled' && publishedInvocationId) {
        clearAgentRuntimeOutcomeDiscovery();
        publishedInvocationId = false;
      }
      return false;
    }
    if (!publishedInvocationId) {
      publishedInvocationId = true;
      if (!publishAgentRuntimeInvocationId(invocationId)) {
        logger.warn('Could not publish AWF_AGENT_RUNTIME_INVOCATION_ID in GITHUB_ENV');
      }
    }
    return true;
  };

  const clearPrior = (): void => {
    if (!ensureProtected()) return;
    if (!clearAgentRuntimeOutcome(config.workDir, config.proxyLogsDir, config.dockerHostPathPrefix)) {
      logger.warn('Could not clear prior host runtime outcome record');
    }
  };

  return {
    invocationId,
    clearPrior,
    beginOwnedSession(): void {
      if (closed) return;
      owned = true;
      clearPrior();
      if (pendingCancellationExitCode !== undefined) {
        const exitCode = pendingCancellationExitCode;
        pendingCancellationExitCode = undefined;
        writeFinal('cancelled', exitCode);
      }
    },
    endOwnedSession(): void {
      owned = false;
      closed = true;
    },
    finalize(outcome: AgentRuntimeOutcome, exitCode: number): boolean {
      if (finalizedOutcome === 'cancelled') return false;
      if (finalizedOutcome !== undefined && outcome !== 'cancelled') return false;
      finalizedOutcome = outcome;
      if (closed) {
        if (outcome === 'cancelled' && publishedInvocationId) {
          clearAgentRuntimeOutcomeDiscovery();
          publishedInvocationId = false;
        }
        return false;
      }
      if (!owned) {
        if (outcome === 'cancelled') {
          pendingCancellationExitCode = exitCode;
        }
        return false;
      }
      return writeFinal(outcome, exitCode);
    },
  };
}
