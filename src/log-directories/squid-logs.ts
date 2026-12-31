import * as fs from 'fs';
import { logger } from '../logger';
import { LogPaths } from '../log-paths';
import { ensureDirectory } from '../fs-utils';

export function prepareSquidLogs(logPaths: LogPaths): void {
  // Create squid logs directory for persistence
  // If proxyLogsDir is specified, write directly there (timeout-safe)
  // Otherwise, use workDir/squid-logs (will be moved to /tmp after cleanup)
  //
  // TRIPLE-LAYER DEFENSE for squid log permissions:
  // Layer 1 (here): best-effort chown to UID 13:13 on the host filesystem during workdir setup.
  //   On non-ARC deployments this is typically sufficient.
  //   On ARC/DinD this may be a no-op (daemon has a different filesystem view).
  // Layer 2 (squid-service.ts entrypoint): chown preflight inside the container.
  //   Repairs ownership when Docker daemon auto-creates the bind-mount source
  //   as root:root on split filesystems. Required for ARC/DinD.
  // Layer 3 (container-stop.ts): chown to the runner UID + chmod -R a+rX inside
  //   the still-running container, before reading access.log for post-run
  //   diagnostics and before compose down.
  //   Ensures the runner user can read log files (written by UID 13) both while
  //   the container runs and after it is removed, for blocked-domain
  //   diagnostics, `awf logs summary` and artifact uploads.
  //
  // Each layer compensates for the others' failure modes. Do not remove any
  // layer without understanding all deployment topologies (shared FS, DinD,
  // rootless Docker, NFS root-squash).
  const SQUID_PROXY_UID = 13;
  const SQUID_PROXY_GID = 13;
  ensureDirectory(logPaths.squidLogs, {
    mode: 0o755,
    onAfterEnsure: () => {
      try {
        fs.chownSync(logPaths.squidLogs, SQUID_PROXY_UID, SQUID_PROXY_GID);
      } catch {
        // Fallback to world-writable if chown fails (e.g., non-root context,
        // pre-existing dir owned by another user, NFS root-squash)
        try {
          fs.chmodSync(logPaths.squidLogs, 0o777);
        } catch { /* best-effort — container entrypoint preflight will retry */ }
      }
    },
  });
  logger.debug(`Squid logs directory created at: ${logPaths.squidLogs}`);
}
