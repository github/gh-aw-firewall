import * as fs from 'fs';
import { logger } from '../logger';
import { getSafeHostUid, getSafeHostGid } from '../host-env';
import { LogPaths } from '../log-paths';
import { ensureDirectory } from '../fs-utils';

function ensureHostOwnedDirectory(dir: string): void {
  // Chown to host user so Copilot CLI can write logs (AWF runs as root, agent runs as host user)
  ensureDirectory(dir, {
    onAfterEnsure: () => {
      try {
        fs.chownSync(dir, parseInt(getSafeHostUid(), 10), parseInt(getSafeHostGid(), 10));
      } catch { /* ignore chown failures in non-root context */ }
    },
  });
}

export function prepareHostOwnedDirectories(logPaths: LogPaths): void {
  ensureHostOwnedDirectory(logPaths.agentLogs);
  logger.debug(`Agent logs directory created at: ${logPaths.agentLogs}`);

  // Create agent session-state directory for persistence (events.jsonl, session data)
  // If sessionStateDir is specified, write directly there (timeout-safe, predictable path)
  // Otherwise, use workDir/agent-session-state (will be moved to /tmp after cleanup)
  ensureHostOwnedDirectory(logPaths.sessionState);
  logger.debug(`Agent session-state directory created at: ${logPaths.sessionState}`);
}
