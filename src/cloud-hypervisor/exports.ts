import { promises as fs } from 'fs';
import * as path from 'path';
import {
  CLOUD_HYPERVISOR_DEFAULT_MOUNT_POLICY,
  CLOUD_HYPERVISOR_MOUNT_POLICIES,
  type CloudHypervisorMountPolicy,
} from '../types/runtime-options';

export type CloudHypervisorExportMode = 'ro' | 'rw';

export interface CloudHypervisorDirectoryExport {
  readonly tag: string;
  readonly source: string;
  readonly target: string;
  readonly mode: CloudHypervisorExportMode;
}

export interface CloudHypervisorExportEnvironment {
  readonly GITHUB_WORKSPACE?: string;
  readonly RUNNER_TOOL_CACHE?: string;
  readonly AGENT_TOOLSDIRECTORY?: string;
  readonly RUNNER_TEMP?: string;
}

const SAFE_TAG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,35}$/;
const MAX_EXPORTS = 4;

/**
 * Local alias used inside this module. `validateCloudHypervisorExports` takes a
 * parameter named `exports`, which shadows the CommonJS module object, so a
 * reference to the exported binding would compile to `exports.<name>` on the
 * parameter and silently resolve to `undefined`.
 */
const WORKSPACE_EXPORT_TAG = 'workspace';

/** Tag of the mandatory workspace export. */
export const CLOUD_HYPERVISOR_WORKSPACE_EXPORT_TAG = WORKSPACE_EXPORT_TAG;

/** Tag of the optional `/tmp/gh-aw` export shared with the host firewall/MCP tooling. */
export const CLOUD_HYPERVISOR_TMP_GH_AW_EXPORT_TAG = 'tmp-gh-aw';

export interface CloudHypervisorExportValidationOptions {
  /**
   * Permits the workspace export to be *published* read-only.
   *
   * The declared export layout resolved by
   * {@link resolveCloudHypervisorExports} always requires a read-write
   * workspace, and that resolution is validated without this option. Only a
   * `filesystem.allowWrite` policy may narrow the published workspace mode, and
   * only when the workspace is additionally staged read-only on the host, which
   * is the actual boundary. Callers must therefore derive this from the
   * presence of a workspace host mount plan, never enable it unconditionally.
   */
  readonly allowReadOnlyWorkspace?: boolean;
  /** Set false for workload profiles that do not expose a primary workspace. */
  readonly requireWorkspace?: boolean;
  /** Internal role-specific export ceiling; primary-agent keeps the four-export limit. */
  readonly maxExports?: number;
}

export function resolveCloudHypervisorToolCacheSource(
  environment: CloudHypervisorExportEnvironment,
  mountPolicy: CloudHypervisorMountPolicy = CLOUD_HYPERVISOR_DEFAULT_MOUNT_POLICY,
): string | undefined {
  if (mountPolicy !== 'workspace-and-tool-cache') return undefined;
  const toolCache = environment.RUNNER_TOOL_CACHE || environment.AGENT_TOOLSDIRECTORY;
  if (!toolCache) {
    throw new Error(
      'Cloud Hypervisor mount policy "workspace-and-tool-cache" requires ' +
      'RUNNER_TOOL_CACHE or AGENT_TOOLSDIRECTORY',
    );
  }
  return toolCache;
}

export async function resolveCloudHypervisorExports(
  environment: CloudHypervisorExportEnvironment = process.env,
  cwd = process.cwd(),
  mountPolicy: CloudHypervisorMountPolicy = CLOUD_HYPERVISOR_DEFAULT_MOUNT_POLICY,
  sharedTmpGhAwSource = '/tmp/gh-aw',
): Promise<CloudHypervisorDirectoryExport[]> {
  if (!CLOUD_HYPERVISOR_MOUNT_POLICIES.includes(mountPolicy)) {
    throw new Error(`Unsupported Cloud Hypervisor mount policy: ${String(mountPolicy)}`);
  }
  const workspace = environment.GITHUB_WORKSPACE || cwd;
  const candidates: Array<CloudHypervisorDirectoryExport & { required: boolean }> = [
    { tag: 'workspace', source: workspace, target: '/workspace', mode: 'rw', required: true },
  ];
  const toolCache = resolveCloudHypervisorToolCacheSource(environment, mountPolicy);
  if (toolCache) {
    candidates.push({
      tag: 'runner-tool-cache',
      source: toolCache,
      target: toolCache,
      mode: 'ro',
      required: true,
    });
  }
  if (environment.RUNNER_TEMP) {
    candidates.push({
      tag: 'runner-temp-gh-aw',
      source: path.join(environment.RUNNER_TEMP, 'gh-aw'),
      target: path.join(environment.RUNNER_TEMP, 'gh-aw'),
      mode: 'ro',
      required: false,
    });
  }
  candidates.push({
    // Local literal, not the CLOUD_HYPERVISOR_TMP_GH_AW_EXPORT_TAG constant:
    // this function declares a local `exports` binding later, which shadows
    // the CommonJS module object, so referencing an exported const here would
    // compile to `exports.<name>` and throw a TDZ error (see the comment on
    // WORKSPACE_EXPORT_TAG above for the same reason `'workspace'` is inlined).
    tag: 'tmp-gh-aw',
    source: sharedTmpGhAwSource,
    target: '/tmp/gh-aw',
    mode: 'rw',
    required: false,
  });

  const exports: CloudHypervisorDirectoryExport[] = [];
  const seenExports = new Map<string, number>();
  for (const candidate of candidates) {
    let resolved: string;
    try {
      resolved = await fs.realpath(candidate.source);
      const stat = await fs.stat(resolved);
      if (!stat.isDirectory()) throw new Error('not a directory');
    } catch (error) {
      if (!candidate.required && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new Error(
        `${candidate.tag === WORKSPACE_EXPORT_TAG
          ? 'Cloud Hypervisor workspace'
          : `Cloud Hypervisor export "${candidate.tag}"`} ` +
        `must be an existing real directory: ${candidate.source}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const key = `${resolved}\0${candidate.target}`;
    const duplicateIndex = seenExports.get(key);
    const resolvedExport = {
      tag: candidate.tag,
      source: resolved,
      target: candidate.target,
      mode: candidate.mode,
    };
    if (duplicateIndex !== undefined) {
      if (candidate.mode === 'rw') exports[duplicateIndex] = resolvedExport;
      continue;
    }
    seenExports.set(key, exports.length);
    exports.push(resolvedExport);
  }
  const validated = validateCloudHypervisorExports(exports);
  const runnerToolCache = validated.find((entry) => entry.tag === 'runner-tool-cache');
  if (runnerToolCache) {
    const writableAlias = validated.find((entry) => (
      entry.mode === 'rw' &&
      (
        entry.source === runnerToolCache.source ||
        containsPath(entry.source, runnerToolCache.source) ||
        containsPath(runnerToolCache.source, entry.source)
      )
    ));
    if (writableAlias) {
      throw new Error(
        `Cloud Hypervisor runner tool cache source overlaps writable export "${writableAlias.tag}": ` +
        `${runnerToolCache.source}`,
      );
    }
  }
  return validated;
}

export function validateCloudHypervisorExports(
  exports: readonly CloudHypervisorDirectoryExport[],
  options: CloudHypervisorExportValidationOptions = {},
): CloudHypervisorDirectoryExport[] {
  const maxExports = options.maxExports ?? MAX_EXPORTS;
  if (!Number.isInteger(maxExports) || maxExports < 1 || exports.length === 0 || exports.length > maxExports) {
    throw new Error(`Cloud Hypervisor requires 1-${maxExports} directory exports`);
  }
  const tags = new Set<string>();
  const targets = new Set<string>();
  let workspace = false;
  const validated = exports.map((entry) => {
    if (!SAFE_TAG.test(entry.tag)) {
      throw new Error(`Unsafe Cloud Hypervisor export tag: ${entry.tag}`);
    }
    if (tags.has(entry.tag)) throw new Error(`Duplicate Cloud Hypervisor export tag: ${entry.tag}`);
    tags.add(entry.tag);
    assertCleanAbsoluteDirectoryPath(entry.source, `export "${entry.tag}" source`);
    assertCleanAbsoluteDirectoryPath(entry.target, `export "${entry.tag}" target`);
    if (isUnsafeGuestTarget(entry.target)) {
      throw new Error(`Unsafe Cloud Hypervisor export target: ${entry.target}`);
    }
    if (entry.mode !== 'ro' && entry.mode !== 'rw') {
      throw new Error(`Invalid Cloud Hypervisor export mode for "${entry.tag}": ${entry.mode}`);
    }
    if (targets.has(entry.target)) {
      throw new Error(`Duplicate Cloud Hypervisor export target: ${entry.target}`);
    }
    for (const target of targets) {
      if (containsPath(target, entry.target) || containsPath(entry.target, target)) {
        throw new Error(`Overlapping Cloud Hypervisor export targets: ${target} and ${entry.target}`);
      }
    }
    targets.add(entry.target);
    if (entry.tag === WORKSPACE_EXPORT_TAG) {
      workspace =
        entry.target === '/workspace' &&
        (entry.mode === 'rw' || options.allowReadOnlyWorkspace === true);
    }
    return { ...entry };
  });
  if (!workspace && options.requireWorkspace !== false) {
    throw new Error(
      options.allowReadOnlyWorkspace === true
        ? 'Cloud Hypervisor requires tag "workspace" at /workspace'
        : 'Cloud Hypervisor requires read-write tag "workspace" at /workspace',
    );
  }
  return validated;
}

function assertCleanAbsoluteDirectoryPath(value: string, label: string): void {
  if (
    !path.isAbsolute(value) ||
    path.normalize(value) !== value ||
    value === '/' ||
    value.includes('\0') ||
    Buffer.byteLength(value) > 4096
  ) {
    throw new Error(`Cloud Hypervisor ${label} must be an absolute clean non-root path: ${value}`);
  }
}

function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function isUnsafeGuestTarget(target: string): boolean {
  return ['/boot', '/dev', '/etc', '/proc', '/run', '/sys', '/usr']
    .some((protectedPath) => target === protectedPath || containsPath(protectedPath, target));
}
