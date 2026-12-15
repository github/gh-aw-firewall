import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  type AgentRuntimeOutcomeConfig,
  isAgentRuntimeOutcomeProtected,
  resolveAgentRuntimeDir,
} from './agent-runtime/outcome-protection';
import {
  clearAgentRuntimeOutcomeDiscovery,
  publishAgentRuntimeInvocationId,
  withPinnedAgentRuntimeDir,
  writePinnedAgentRuntimeFile,
} from './agent-runtime/pinned-files';
import { logger } from './logger';

export { type AgentRuntimeOutcomeConfig, isAgentRuntimeOutcomeProtected, clearAgentRuntimeOutcomeDiscovery };
export { ensureAgentRuntimeStartMarker } from './agent-runtime/pinned-files';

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
  beginOwnedSession(): void;
  endOwnedSession(): void;
  finalize(outcome: AgentRuntimeOutcome, exitCode: number): boolean;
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

  const clearDiscoveryOnFailedCancellation = (outcome: AgentRuntimeOutcome): void => {
    if (outcome === 'cancelled' && publishedInvocationId) {
      clearAgentRuntimeOutcomeDiscovery();
      publishedInvocationId = false;
    }
  };

  const writeFinal = (outcome: AgentRuntimeOutcome, exitCode: number): boolean => {
    if (!ensureProtected()) {
      clearDiscoveryOnFailedCancellation(outcome);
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
      clearDiscoveryOnFailedCancellation(outcome);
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
        clearDiscoveryOnFailedCancellation(outcome);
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
