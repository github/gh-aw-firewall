import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../../logger';
import { WrapperConfig } from '../../types';
import { INIT_SIGNAL_DIR, LEGACY_INIT_SIGNAL_DIR } from '../../constants';
import { applyHostPathPrefixToVolumes, isSharedDockerHostPathPrefix } from '../host-path-prefix';
import { hiddenHostRoots, mountedChrootRoots } from '../agent-path-policy';
import { getRealUserHome } from '../../host-identity';
import { getAgentHostPath } from '../../host-path';
import { parseMount } from './mount-topology';
import {
  extractCommandBinaryName,
  shouldUseDockerHostStaging,
  stageHostFile,
} from './docker-host-staging';

interface WorkspaceMountsParams {
  config: WrapperConfig;
  projectRoot: string;
  effectiveHome: string;
  workspaceDir: string;
  agentLogsPath: string;
  sessionStatePath: string;
  initSignalDir: string;
}

export function buildTemporaryHandoffMounts(dockerHostPathPrefix?: string): string[] {
  // These are runner-side paths, even when /tmp/gh-aw is also the daemon's
  // runner-root prefix. Translate now so the final pass cannot mistake this
  // narrow handoff for an already-staged daemon path.
  return applyHostPathPrefixToVolumes([
    '/tmp/gh-aw:/tmp/gh-aw:rw',
    '/tmp/gh-aw:/host/tmp/gh-aw:rw',
  ], dockerHostPathPrefix, {
    translateAlreadyPrefixedPaths: !isSharedDockerHostPathPrefix(dockerHostPathPrefix),
  });
}

export function buildWorkspaceMounts(params: WorkspaceMountsParams): string[] {
  const { config, projectRoot, effectiveHome, workspaceDir, agentLogsPath, sessionStatePath, initSignalDir } = params;

  const mounts: string[] = [
    ...buildTemporaryHandoffMounts(config.dockerHostPathPrefix),
    `${workspaceDir}:${workspaceDir}:rw`,
    `${agentLogsPath}:${effectiveHome}/.copilot/logs:rw`,
    `${sessionStatePath}:${effectiveHome}/.copilot/session-state:rw`,
    `${initSignalDir}:${INIT_SIGNAL_DIR}:rw`,
    // Agent images released before the signal directory moved to /run wait on
    // the legacy path instead. Exposing the same source there keeps a newer CLI
    // working with an older pinned `--image-tag`. Read-only on purpose: the
    // agent only polls for `ready`, and the init container writes through its
    // own read-write mount at INIT_SIGNAL_DIR.
    `${initSignalDir}:${LEGACY_INIT_SIGNAL_DIR}:ro`,
  ];

  if (config.enableApiProxy) {
    const healthCheckScript = path.resolve(projectRoot, 'containers/agent/api-proxy-health-check.sh');
    try {
      if (fs.statSync(healthCheckScript).isFile()) {
        mounts.push(`${healthCheckScript}:/usr/local/bin/api-proxy-health-check.sh:ro`);
      }
    } catch {
      // Optional mount — skip if the source file is unavailable.
    }
  }

  if (shouldUseDockerHostStaging(config.dockerHostPathPrefix)) {
    const commandExecutable = config.agentCommand.trim().split(/\s+/, 1)[0] || '';
    const binaryName = extractCommandBinaryName(config.agentCommand);
    const binarySourcePath = binaryName ? resolveBinaryPath(binaryName, commandExecutable) : undefined;
    if (binaryName && binarySourcePath) {
      const stagedBinaryPath = stageHostFile(config, binarySourcePath, `bin/${binaryName}`, 0o755);
      if (stagedBinaryPath) {
        mounts.push(`${stagedBinaryPath}:/tmp/awf-runner-bin/${binaryName}:ro`);
      }
    }
  }

  mounts.push(...buildContainerWorkDirMounts({ config, workspaceDir, effectiveHome }));

  return mounts;
}

interface ContainerWorkDirMountsParams {
  config: WrapperConfig;
  workspaceDir: string;
  effectiveHome: string;
}

function isAtOrBelow(candidate: string, root: string): boolean {
  if (root === '/') {
    return true;
  }
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Mounts the configured `--container-workdir` when no other mount already
 * exposes it inside the chroot.
 *
 * The entrypoint falls back to `/` when the requested working directory is
 * missing, which leaves agents (notably the codex engine) repeatedly trying to
 * `cd` into a workspace path that does not exist and re-discovering their
 * context until they abort. Mounting the directory — or warning explicitly when
 * that is not possible — keeps the in-container CWD equal to the host path the
 * engine was told to use. See github/gh-aw-firewall#8015.
 */
export function buildContainerWorkDirMounts(params: ContainerWorkDirMountsParams): string[] {
  const { config, effectiveHome } = params;
  const configuredWorkDir = config.containerWorkDir;
  if (!configuredWorkDir || !path.isAbsolute(configuredWorkDir)) {
    return [];
  }

  const workDir = path.posix.normalize(configuredWorkDir).replace(/\/+$/, '') || '/';
  // These private container directories already exist; never replace /tmp
  // with the host's directory just to select it as the working directory.
  if (workDir === '/' || workDir === '/tmp' || workDir === effectiveHome) {
    return [];
  }
  // `/tmp` itself is provided by the private tmpfs. For a requested child
  // directory, mount only that existing host path over the tmpfs.
  if (workDir === '/tmp') {
    return [];
  }

  // Credential paths are checked first: a hidden path must never be mounted
  // just because a broader tool-directory mount appears to cover it.
  const hiddenRoots = hiddenHostRoots(effectiveHome, getRealUserHome());
  const isHidden = (candidate: string) => hiddenRoots.some((root) =>
    isAtOrBelow(candidate, root) || isAtOrBelow(root, candidate));
  let hidden = isHidden(workDir);
  if (!hidden) {
    try {
      hidden = isHidden(fs.realpathSync(workDir));
    } catch {
      // Missing or inaccessible working directories are handled below.
    }
  }
  if (hidden) {
    logger.warn(
      `Container working directory ${workDir} is inside a host path that AWF deliberately hides from ` +
      'the sandbox; it will not be mounted and the agent will start in / instead'
    );
    return [];
  }

  const hostBackedRoots = mountedChrootRoots(config, params.workspaceDir, effectiveHome)
    .filter((root) => root !== '/tmp');
  if (hostBackedRoots.some((root) => isAtOrBelow(workDir, root))) {
    return [];
  }

  if (!isExistingDirectory(workDir)) {
    logger.warn(
      `Container working directory ${workDir} does not exist on the host and is not covered by any ` +
      'mount; the agent will start in / instead'
    );
    return [];
  }

  logger.debug(`Mounting container working directory ${workDir} (not covered by another mount)`);
  return [`${workDir}:${workDir}:rw`, `${workDir}:/host${workDir}:rw`];
}

function isExistingDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function resolveBinaryPath(binaryName: string, commandExecutable: string): string | undefined {
  if (!binaryName) {
    return undefined;
  }

  if (commandExecutable.includes('/') || commandExecutable.includes('\\')) {
    const candidate = path.resolve(commandExecutable);
    return isExecutableFile(candidate) ? candidate : undefined;
  }

  const pathEntries = (getAgentHostPath() || '').split(path.delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    const candidate = path.join(entry, binaryName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) {
      return false;
    }
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function buildCustomVolumeMounts(
  volumeMounts?: string[],
  dockerHostPathPrefix?: string,
  options: { quiet?: boolean } = {},
): string[] {
  if (!volumeMounts || volumeMounts.length === 0) {
    return [];
  }

  // `quiet` is used by callers that only re-derive the transformed specs for
  // comparison (e.g. the sysroot volume filter) and must not log them twice.
  const debug = (message: string) => {
    if (!options.quiet) logger.debug(message);
  };

  debug(`Adding ${volumeMounts.length} custom volume mount(s)`);

  for (const mount of volumeMounts) {
    const source = mount.split(':', 1)[0];
    if (source && path.resolve(source) === '/tmp') {
      throw new Error('Refusing to expose the host /tmp through a custom volume mount');
    }
  }

  // Custom mount sources always use the runner's filesystem view. Translate
  // sources already under daemon-only prefixes (such as /tmp/gh-aw), but keep
  // paths under the shared /tmp prefix unchanged.
  const translatedMounts = applyHostPathPrefixToVolumes(
    volumeMounts,
    dockerHostPathPrefix,
    { translateAlreadyPrefixedPaths: !isSharedDockerHostPathPrefix(dockerHostPathPrefix) },
  );

  // Last target wins in both daemon and runner-local lists. Keep targetless entries by index.
  const byTarget = new Map<string | number, string>();
  translatedMounts.forEach((mount, index) => {
    const parts = mount.split(':');
    if (parts.length >= 2) {
      const hostPath = parts[0];
      const containerPath = parts[1];
      const mode = parts[2] || '';
      // Targets that already carry the chroot prefix (some callers emit both an
      // un-prefixed and a `/host`-prefixed mount) must not be prefixed again,
      // otherwise they land at `/host/host/…` and mount nothing meaningful.
      const chrootContainerPath =
        containerPath === '/host' || containerPath.startsWith('/host/')
          ? containerPath
          : `/host${containerPath}`;
      const transformedMount = mode
        ? `${hostPath}:${chrootContainerPath}:${mode}`
        : `${hostPath}:${chrootContainerPath}`;
      debug(`Adding custom volume mount: ${volumeMounts[index]} -> ${transformedMount} (chroot-adjusted)`);
      byTarget.set(parseMount(transformedMount)?.target ?? index, transformedMount);
    } else {
      byTarget.set(index, mount);
    }
  });
  return [...byTarget.values()];
}
