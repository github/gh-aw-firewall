import * as fs from 'fs';
import { logger } from '../logger';
import { LogPaths } from '../log-paths';
import { ensureDirectory } from '../fs-utils';
import { resolveRunnerVisibleHostPath } from '../services/host-path-prefix';

function ensureProxyLogDirectory(dir: string): void {
  ensureDirectory(dir, {
    mode: 0o777,
    // Override umask only for newly created directories.
    onCreate: () => fs.chmodSync(dir, 0o777),
  });
}

export function prepareProxyLogs(logPaths: LogPaths, dockerHostPathPrefix?: string): void {
  // Create api-proxy logs directory for persistence
  // If proxyLogsDir is specified, write inside it as a subdirectory (timeout-safe,
  // and included in the firewall-audit-logs artifact upload automatically)
  // Otherwise, write to workDir/api-proxy-logs (will be moved to /tmp after cleanup)
  // API proxy runs with the host UID/GID (non-root).
  ensureProxyLogDirectory(logPaths.apiProxyLogs);
  logger.debug(`API proxy logs directory created at: ${logPaths.apiProxyLogs}`);

  // A shared `/tmp` --docker-host-path-prefix rewrites a log directory outside
  // /tmp (e.g. under ${RUNNER_TEMP}) to `/tmp<dir>`, which is where the daemon
  // writes token-usage.jsonl and where the runner must read it. Pre-create that
  // directory too, otherwise the daemon auto-creates it root-owned and the
  // non-root api-proxy cannot write any token usage at all.
  const runnerVisibleApiProxyLogs = resolveRunnerVisibleHostPath(logPaths.apiProxyLogs, dockerHostPathPrefix);
  if (runnerVisibleApiProxyLogs !== logPaths.apiProxyLogs) {
    ensureProxyLogDirectory(runnerVisibleApiProxyLogs);
    logger.warn(
      `--docker-host-path-prefix ${dockerHostPathPrefix} translates the API proxy log directory; ` +
        `token-usage.jsonl will be written to ${runnerVisibleApiProxyLogs} (not ${logPaths.apiProxyLogs}). ` +
        'Place --proxy-logs-dir under the shared prefix to keep the path unchanged.',
    );
  }

  const runnerVisibleCliProxyLogs = resolveRunnerVisibleHostPath(logPaths.cliProxyLogs, dockerHostPathPrefix);
  if (runnerVisibleCliProxyLogs !== logPaths.cliProxyLogs) {
    ensureProxyLogDirectory(runnerVisibleCliProxyLogs);
  }

  // Create CLI proxy logs directory for persistence
  // CLI proxy runs with the host UID/GID (non-root).
  ensureProxyLogDirectory(logPaths.cliProxyLogs);
  logger.debug(`CLI proxy logs directory created at: ${logPaths.cliProxyLogs}`);
}
