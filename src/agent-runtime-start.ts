import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { logger } from './logger';
import { resolveRunnerVisibleHostPath } from './services/host-path-prefix';

const AGENT_RUNTIME_START_FILE = 'host-started-at-ms';
const AGENT_RUNTIME_OUTCOME_FILE = 'host-outcome.json';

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
  finalize(outcome: AgentRuntimeOutcome, exitCode: number): boolean;
}

function isPathWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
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

function resolveAgentRuntimeDir(workDir: string, proxyLogsDir?: string, dockerHostPathPrefix?: string): string {
  const logsDir = path.join(proxyLogsDir || workDir, 'api-proxy-logs');
  return path.join(resolveRunnerVisibleHostPath(logsDir, dockerHostPathPrefix), 'agent-runtime');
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
    if (createIfMissing) {
      fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
    }
    directoryDescriptor = fs.openSync(
      markerDir,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
      0o700,
    );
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
  config: {
    workDir: string;
    proxyLogsDir?: string;
    agentTimeout?: number;
    dockerHostPathPrefix?: string;
  },
  invocationId: string = randomUUID(),
): AgentRuntimeOutcomeFinalizer {
  let finalizedOutcome: AgentRuntimeOutcome | undefined;

  return {
    invocationId,
    clearPrior(): void {
      if (!clearAgentRuntimeOutcome(config.workDir, config.proxyLogsDir, config.dockerHostPathPrefix)) {
        logger.warn('Could not clear prior host runtime outcome record');
      }
    },
    finalize(outcome: AgentRuntimeOutcome, exitCode: number): boolean {
      if (finalizedOutcome === 'cancelled') return false;
      if (finalizedOutcome !== undefined && outcome !== 'cancelled') return false;
      finalizedOutcome = outcome;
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
        return false;
      }
      return true;
    },
  };
}
