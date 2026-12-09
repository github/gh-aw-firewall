import * as path from 'path';
import {
  assertAbsolutePath,
  assertNonOverlappingPaths,
  assertRunScopedPath,
} from './confinement-assertions';
import {
  NVX_RUN_DIRECTORY_ROOT,
  NVX_TRUSTED_ARTIFACT_ROOT,
} from './paths';

const ALLOWED_SYSTEM_ROOTS = new Set([
  '/bin',
  '/etc/alternatives',
  '/etc/ssl',
  '/lib',
  '/lib64',
  '/opt',
  '/sbin',
  '/usr',
]);

export interface NvxConfinementShareRoot {
  readonly source: string;
  readonly jailPath: string;
  readonly mode: 'ro' | 'rw';
}

export interface NvxConfinementPathPolicy {
  readonly nvxRoot: string;
  readonly runDirectory: string;
  readonly readOnlyPaths: readonly string[];
  readonly shareRoots: readonly NvxConfinementShareRoot[];
}

export function validateNvxConfinementPaths(options: {
  readonly nvxRoot: string;
  readonly runDirectory: string;
  readonly systemReadOnlyPaths: readonly string[];
  readonly shareRoots?: readonly NvxConfinementShareRoot[];
}): NvxConfinementPathPolicy {
  const nvxRoot = assertRunScopedPath(
    options.nvxRoot,
    NVX_TRUSTED_ARTIFACT_ROOT,
    /^run-[A-Za-z0-9_-]+$/,
    'NVX trusted artifact root',
  );
  const runDirectory = assertRunScopedPath(
    options.runDirectory,
    NVX_RUN_DIRECTORY_ROOT,
    /^[a-f0-9]{32}$/,
    'NVX run directory',
  );
  if (path.basename(nvxRoot) !== `run-${path.basename(runDirectory)}`) {
    throw new Error('NVX trusted artifacts and run directory must share one run ID');
  }
  assertNonOverlappingPaths(nvxRoot, runDirectory);
  if (options.systemReadOnlyPaths.length < 1) {
    throw new Error('NVX filesystem jail requires explicit read-only system roots');
  }
  const readOnlyPaths = [...new Set(options.systemReadOnlyPaths)].sort();
  for (const systemPath of readOnlyPaths) {
    if (!ALLOWED_SYSTEM_ROOTS.has(systemPath)) {
      throw new Error(`NVX filesystem jail rejects system root: ${systemPath}`);
    }
  }

  const shareRoots = [...(options.shareRoots ?? [])];
  const occupiedSources = [nvxRoot, runDirectory];
  const occupiedTargets = [nvxRoot, runDirectory, ...readOnlyPaths];
  for (const share of shareRoots) {
    assertAbsolutePath(share.source, 'NVX share source');
    assertAbsolutePath(share.jailPath, 'NVX share jail path');
    if (!share.jailPath.startsWith('/mnt/awf-nvx-shares/')) {
      throw new Error(`NVX share jail path is outside the canonical root: ${share.jailPath}`);
    }
    for (const existing of occupiedSources) assertNonOverlappingPaths(existing, share.source);
    for (const existing of occupiedTargets) assertNonOverlappingPaths(existing, share.jailPath);
    for (const existing of shareRoots) {
      if (existing === share) break;
      assertNonOverlappingPaths(existing.source, share.source);
      assertNonOverlappingPaths(existing.jailPath, share.jailPath);
    }
    occupiedSources.push(share.source);
    occupiedTargets.push(share.jailPath);
  }

  return { nvxRoot, runDirectory, readOnlyPaths, shareRoots };
}
