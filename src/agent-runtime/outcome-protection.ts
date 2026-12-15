import * as fs from 'fs';
import * as path from 'path';
import { resolveAgentHome } from '../agent-home';
import { HOME_TOOL_PATHS } from '../config/mount-policy';
import { runtimeUsesComposeAgent } from '../container-runtime';
import { resolveSensitivePaths, type SensitivePathRuntime } from '../sensitive-paths';
import { resolveRunnerVisibleHostPath } from '../services/host-path-prefix';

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

export function isPathWithin(parent: string, child: string): boolean {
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

export function resolveAgentRuntimeDir(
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
