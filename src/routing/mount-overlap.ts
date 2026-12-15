import * as fs from 'fs';
import * as path from 'path';
import type { WrapperConfig } from '../types';
import { resolveAgentHome } from '../agent-home';
import { runtimeUsesComposeAgent } from '../container-runtime';
import { applyHostPathPrefixToVolumes } from '../services/host-path-prefix';
import { buildSystemMounts } from '../services/agent-volumes/system-mounts';
import { buildContainerWorkDirMounts } from '../services/agent-volumes/workspace-mounts';
import { etcAllowlist, HOME_TOOL_SUBDIRS } from '../config/mount-policy';
import { resolveCloudHypervisorToolCacheSource } from '../cloud-hypervisor/exports';
import { resolveRunnerToolCachePath } from '../runner-tool-cache';
import { parseSocketMountInfo, type MountIdentity } from '../private-host-socket-mount-info';

function parseMountSource(volume: string): string | undefined {
  const source = volume.split(':', 1)[0];
  return source && path.isAbsolute(source) ? source : undefined;
}

export function normalizeForOverlap(candidate: string): string {
  const missing: string[] = [];
  let current = path.resolve(candidate);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  const resolved = fs.realpathSync.native(current);
  return path.resolve(resolved, ...missing);
}

export function pathsOverlap(left: string, right: string): boolean {
  // Only a leading `..` component leaves the base; a name such as `..logs` stays inside it.
  const inside = (relative: string) => relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative);
  return inside(path.relative(left, right)) || inside(path.relative(right, left));
}

function mountCoordinates(candidate: string, mounts: readonly MountIdentity[]): { device: string; root: string }[] {
  const covering = mounts.filter(mount => pathsOverlapAncestor(mount.mountPoint, candidate));
  const longest = Math.max(...covering.map(mount => mount.mountPoint.length));
  if (covering.length === 0) throw new Error('Model routing cannot inspect host mount table');
  return [
    ...covering.filter(mount => mount.mountPoint.length === longest).map(mount => ({
      device: mount.device,
      root: path.join(mount.root, path.relative(mount.mountPoint, candidate)),
    })),
    ...mounts.filter(mount => pathsOverlapAncestor(candidate, mount.mountPoint)).map(mount => ({
      device: mount.device,
      root: mount.root,
    })),
  ];
}

function pathsOverlapAncestor(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function routingOverlapChecker(): (left: string, right: string) => boolean {
  let mounts: MountIdentity[];
  try {
    mounts = parseSocketMountInfo(fs.readFileSync('/proc/self/mountinfo', 'utf8'));
  } catch {
    throw new Error('Model routing cannot inspect host mount table');
  }
  return (left, right) => {
    if (pathsOverlap(left, right)) return true;
    const leftCoordinates = mountCoordinates(left, mounts);
    const rightCoordinates = mountCoordinates(right, mounts);
    return leftCoordinates.some(a => rightCoordinates.some(b =>
      a.device === b.device && pathsOverlap(a.root, b.root)));
  };
}

function overlapsAgentVisiblePath(
  config: WrapperConfig,
  root: string,
  overlaps: (left: string, right: string) => boolean,
): boolean {
  const resolvedRoot = normalizeForOverlap(root);
  const translatedRootMount = applyHostPathPrefixToVolumes(
    [`${root}:/awf-routing-private:ro`],
    config.dockerHostPathPrefix,
  )[0];
  const daemonRoot = normalizeForOverlap(parseMountSource(translatedRootMount) ?? root);
  const home = resolveAgentHome(config);
  const workspaceDir = process.env.GITHUB_WORKSPACE || process.cwd();
  const composeAgent = runtimeUsesComposeAgent(config.containerRuntime);
  let toolCache: string | undefined;
  if (composeAgent) {
    // The tool cache can also be copied into the chroot home instead of bind-mounted on NFS.
    toolCache = resolveRunnerToolCachePath(config, home);
  } else if (config.containerRuntime === 'cloud-hypervisor') {
    toolCache = resolveCloudHypervisorToolCacheSource(process.env, config.cloudHypervisor?.mountPolicy);
  }
  const composeMounts = composeAgent ? [
    ...buildSystemMounts(workspaceDir, config.chrootBinariesSourcePath),
    ...buildContainerWorkDirMounts({ config, workspaceDir, effectiveHome: home }),
  ] : [];
  const visibleSources = [
    config.workDir,
    `${config.workDir}-chroot-home`,
    workspaceDir,
    '/tmp',
    // Mounted into every agent: the home tool directories, gh-aw's runner temp tree,
    // and (for compose runtimes) read-only system directories and /etc allowlist entries.
    ...HOME_TOOL_SUBDIRS.map((subdir) => path.join(home, subdir)),
    ...(composeAgent ? etcAllowlist() : []),
    ...(toolCache ? [toolCache] : []),
    ...(process.env.RUNNER_TEMP ? [path.join(process.env.RUNNER_TEMP, 'gh-aw')] : []),
    ...(config.sessionStateDir ? [config.sessionStateDir] : []),
    ...[...composeMounts, ...(config.volumeMounts ?? [])]
      .map(parseMountSource).filter((value): value is string => value !== undefined),
  ];

  for (const visible of visibleSources) {
    const resolvedVisible = normalizeForOverlap(visible);
    const translatedVisibleMount = applyHostPathPrefixToVolumes(
      [`${visible}:/awf-visible:ro`],
      config.dockerHostPathPrefix,
    )[0];
    const daemonVisible = normalizeForOverlap(parseMountSource(translatedVisibleMount) ?? visible);
    if (overlaps(resolvedRoot, resolvedVisible) || overlaps(daemonRoot, daemonVisible)) return true;
  }
  return false;
}

export function assertRoutingPathsPrivate(config: WrapperConfig, root: string): void {
  try {
    if (fs.lstatSync(root).isSymbolicLink()) {
      throw new Error('Model routing private state must not be a symlink');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const overlaps = routingOverlapChecker();
  if (overlapsAgentVisiblePath(config, root, overlaps)) {
    throw new Error('Model routing private state overlaps an agent-visible path');
  }
  const adaptiveSummaryFile = config.modelRouting?.adaptiveSummaryFile;
  if (adaptiveSummaryFile !== undefined && overlapsAgentVisiblePath(config, adaptiveSummaryFile, overlaps)) {
    throw new Error('apiProxy.routing.adaptiveSummaryFile must not be in an agent-visible path');
  }
  const subagentsFile = config.modelRouting?.subagentsFile;
  if (subagentsFile !== undefined && overlapsAgentVisiblePath(config, subagentsFile, overlaps)) {
    throw new Error('apiProxy.routing.subagentsFile must not be in an agent-visible path');
  }
}

/**
 * Rejects a Cloud Hypervisor guest export that would make the private routing
 * conversation or result files visible to the guest. Runs against the resolved
 * export sources before any microVM is created.
 */
export function assertRoutingStateNotExportedToGuest(
  config: WrapperConfig,
  directoryExports: readonly { readonly tag: string; readonly source: string }[],
): void {
  const state = config.modelRoutingBootstrap;
  if (!state) return;
  const overlaps = routingOverlapChecker();
  const resolvedRoot = normalizeForOverlap(state.root);
  for (const entry of directoryExports) {
    if (overlaps(resolvedRoot, normalizeForOverlap(entry.source))) {
      throw new Error(`Model routing private state overlaps guest export "${entry.tag}"`);
    }
  }
}
