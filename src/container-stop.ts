import execa from 'execa';
import { logger } from './logger';
import { getAwfDockerBinary, getLocalDockerEnv } from './docker-host';
import { getSafeHostGid, getSafeHostUid } from './host-identity';
import { SQUID_CONTAINER_NAME } from './constants';
import { stopRouterAndSaveLogs } from './routing/router-log-capture';
import {
  TOPOLOGY_NETWORK_NAME,
  disconnectTopologyContainers,
  removeEmptyTopologyNetwork,
} from './topology';

/**
 * Runs `docker compose down -v -t 1` with the standard AWF options.
 */
export async function runComposeDown(
  workDir: string,
  options: { reject?: boolean } = {},
): Promise<void> {
  await execa(getAwfDockerBinary(), ['compose', 'down', '-v', '-t', '1'], {
    cwd: workDir,
    stdout: process.stderr,
    stderr: 'inherit',
    env: getLocalDockerEnv(),
    reject: options.reject ?? true,
  });
}

/**
 * Fixes squid log file ownership and permissions inside the running container.
 *
 * Squid writes logs as its internal proxy user (UID 13). On the host those
 * files are then owned by UID 13, so the runner user (e.g. UID 1001) can
 * neither read them (`EACCES` when inspecting `access.log` for blocked-domain
 * diagnostics) nor chmod them during artifact preservation (`chmod -R a+rX ...
 * Operation not permitted`). This is especially problematic on ARC/DinD
 * topologies where the docker-based rootless repair in
 * `fixArtifactPermissionsForRootless()` also fails because path translation is
 * not applied to the bind-mount or the squid image is unavailable after compose
 * down with `--pull never`.
 *
 * Running `chown`/`chmod` as root inside the still-running container fixes both
 * ownership and permissions on the bind-mounted log volume, ensuring that log
 * inspection, `awf logs summary`, and artifact uploads can read the files.
 *
 * The repair is intentionally NOT recursive: when `--proxy-logs-dir` is set,
 * `/var/log/squid` is the same host directory that also holds the nested
 * `api-proxy-logs/` (and `cli-proxy-logs/`) subdirectories (see
 * `src/log-paths.ts`). A recursive chmod would widen permissions on
 * payload-bearing API-proxy diagnostics (e.g. `token-tracker-audit.jsonl`,
 * created at mode 0600) before `preserveCleanupArtifacts()` gets a chance to
 * apply its own directory-scoped repair. Only the directory itself and its
 * direct log files are touched here.
 *
 * Tolerant: silently continues if the container is not running. Never throws,
 * so the caller's exit code is unaffected by diagnostic log handling.
 */
export async function fixSquidLogPermissions(): Promise<void> {
  const uid = getSafeHostUid();
  const gid = getSafeHostGid();
  try {
    const result = await execa(
      getAwfDockerBinary(),
      [
        'exec',
        '--user',
        'root',
        '-e',
        `TUID=${uid}`,
        '-e',
        `TGID=${gid}`,
        SQUID_CONTAINER_NAME,
        'sh',
        '-c',
        'chown "$TUID:$TGID" /var/log/squid 2>/dev/null; chmod a+rX /var/log/squid 2>/dev/null; ' +
          'find /var/log/squid -maxdepth 1 -type f -exec chown "$TUID:$TGID" {} \\; -exec chmod a+rX {} \\; 2>/dev/null',
      ],
      { env: getLocalDockerEnv(), reject: false },
    );
    if (result.exitCode !== 0) {
      logger.debug(
        `Squid log permission repair exited with code ${result.exitCode}: ${result.stderr || '(no stderr)'}`,
      );
    }
  } catch {
    // Container not running or docker not available — not an error.
    logger.debug('Squid log permission repair skipped (container not available)');
  }
}

interface StopContainersOptions {
  networkIsolation?: boolean;
  topologyAttach?: string[];
  /**
   * Where to save the model router's logs. Set it only when this run's compose
   * file has a router service.
   */
  routerLogsDir?: string;
}

/**
 * Stops and removes Docker Compose services
 */
export async function stopContainers(
  workDir: string,
  keepContainers: boolean,
  { routerLogsDir, networkIsolation, topologyAttach = [] }: StopContainersOptions = {},
): Promise<void> {
  if (keepContainers) {
    logger.info('Keeping containers running (--keep-containers enabled)');
    return;
  }

  logger.info('Stopping containers...');

  // Fix squid log ownership/permissions before compose down so log files are
  // readable after shutdown (e.g. for `awf logs summary` and artifact upload).
  await fixSquidLogPermissions();

  // Compose down would stop the router last and then remove it with its logs.
  if (routerLogsDir) {
    await stopRouterAndSaveLogs(workDir, routerLogsDir);
  }

  if (networkIsolation) {
    await disconnectTopologyContainers(TOPOLOGY_NETWORK_NAME, topologyAttach);
  }

  try {
    await runComposeDown(workDir);
    logger.success('Containers stopped successfully');
  } catch (error) {
    logger.error('Failed to stop containers:', error);
    throw error;
  } finally {
    if (networkIsolation) {
      await removeEmptyTopologyNetwork(TOPOLOGY_NETWORK_NAME);
    }
  }
}
