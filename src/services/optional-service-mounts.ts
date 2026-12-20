import * as path from 'path';
import { WrapperConfig } from '../types';
import { logger } from '../logger';
import { applyHostPathPrefixToVolumes, normalizeDockerHostPathPrefix, prefixHostPath } from './host-path-prefix';
import { buildCustomVolumeMounts } from './agent-volumes/workspace-mounts';
import { resolveComposeFilesystemAllowWrite } from './agent-volumes/filesystem-write-policy';

export function filterAgentVolumesForSysroot(
  agentVolumes: string[],
  config: WrapperConfig,
  effectiveHome: string,
): string[] {
  const sysrootShadowedTargets = new Set([
    '/host/usr',
    '/host/bin',
    '/host/sbin',
    '/host/lib',
    '/host/lib64',
    '/host/opt',
  ]);
  // `agentVolumes` has already had `--docker-host-path-prefix` applied (it's
  // the last step of `buildAgentVolumes`), so a bare `workDir`/`effectiveHome`
  // no longer matches its own derived mount sources once that prefix is set.
  // Prefix them the same way before comparing, or every match below silently
  // stops firing on split-fs (ARC/DinD) runs — see gh-aw-firewall#7994.
  const normalizedDockerHostPathPrefix = config.dockerHostPathPrefix
    ? normalizeDockerHostPathPrefix(config.dockerHostPathPrefix)
    : '';
  const prefixedHostPath = (hostPath: string): string =>
    normalizedDockerHostPathPrefix ? prefixHostPath(hostPath, normalizedDockerHostPathPrefix) : hostPath;
  const normalizedWorkDirPrefix = prefixedHostPath(config.workDir).replace(/\/+$/, '');
  const prefixedEffectiveHome = prefixedHostPath(effectiveHome);
  const hostHomeMountPrefix = `/host${effectiveHome}`;
  const toolCacheSource = config.runnerToolCachePath
    ? prefixedHostPath(config.runnerToolCachePath).replace(/\/+$/, '') || '/'
    : undefined;
  const toolCacheTarget = config.runnerToolCachePath
    ? `/host${path.resolve(config.runnerToolCachePath).replace(/\/+$/, '')}`
    : undefined;
  // Source:target pairs of explicitly supplied `--mount` specs.  Their sources
  // are chosen by the caller (the gh-aw compiler or the user), who asserts the
  // Docker daemon can resolve them, so they must survive the sysroot filter even
  // when they target the chroot home root.  Matching on both source and target
  // keeps AWF's own mounts to the same target subject to the filter.
  const explicitMountSpecs = collectCustomMountSpecs(config);
  const isProtectedCustomDescendant = (source: string, target: string, mode: string): boolean =>
    mode === 'ro' && [...explicitMountSpecs].some(spec => {
      const [parentSource, parentTarget] = spec.split(':');
      return source.startsWith(`${parentSource}/`) &&
        target === `${parentTarget}${source.slice(parentSource.length)}`;
    });

  const filtered = agentVolumes.filter(volume => {
    const parts = volume.split(':');
    if (parts.length < 2) return true; // Keep malformed entries unchanged
    const source = parts[0];
    const target = parts[1];
    const mode = parts[2] ?? '';

    // Drop sysroot-shadowed targets (system binaries provided by volume)
    if (sysrootShadowedTargets.has(target)) return false;

    // Drop mounts sourced from AWF workDir (runner's unshared /tmp/awf-*).
    // Matches: the workDir itself, paths under it (`workDir/…`), and the known
    // sibling pattern `workDir-…` (e.g. `${workDir}-chroot-home`).  Using three
    // explicit conditions avoids dropping unrelated bind mounts when workDir is
    // configured to a short or non-unique prefix.
    if (
      source === normalizedWorkDirPrefix ||
      source.startsWith(normalizedWorkDirPrefix + '/') ||
      source.startsWith(normalizedWorkDirPrefix + '-')
    ) {
      return false;
    }
    // Drop home dot-directory mounts (e.g. .cache, .config) — sysroot provides them.
    // Keep workspace/work paths (e.g. _work/_temp/gh-aw) since those are user-supplied
    // custom mounts or tool-cache mounts that the sysroot doesn't provide.
    // Keep explicitly supplied `--mount` specs: the caller vouches for their
    // daemon visibility, and a writable `/host$HOME` is required for the
    // credential-hiding overlays and the agent entrypoint to work.
    if (
      source.startsWith(prefixedEffectiveHome) &&
      target.startsWith(hostHomeMountPrefix) &&
      !explicitMountSpecs.has(mountSpecKey(source, target)) &&
      !(source.replace(/\/+$/, '') === toolCacheSource && target.replace(/\/+$/, '') === toolCacheTarget &&
        mode.split(',').includes('ro')) &&
      !isProtectedCustomDescendant(source, target, parts[2])
    ) {
      const normalizedSource = source.replace(/\/+$/, '') || '/';
      const relPath = normalizedSource.slice(prefixedEffectiveHome.length);
      if (relPath.startsWith('/.') || relPath === '') return false;
    }

    return true;
  });

  return dropUnbackedHostHomeOverlays(
    filtered,
    hostHomeMountPrefix,
    // Mirrors the gate in buildAgentVolumes: a microVM runtime's policy is
    // enforced against its own exports, never against compose bind mounts.
    resolveComposeFilesystemAllowWrite(config) !== undefined,
  );
}

/**
 * Collects `source:target` keys for the bind mounts produced from explicitly
 * supplied `--mount` specs, transformed exactly as `buildAgentVolumes` does
 * (`buildCustomVolumeMounts` prefixes targets with `/host`, then the host path
 * prefix is applied).  Keying on both ends means AWF's own mounts to the same
 * target are still subject to the sysroot filter.
 */
function collectCustomMountSpecs(config: WrapperConfig): Set<string> {
  const specs = new Set<string>();
  const transformed = applyHostPathPrefixToVolumes(
    buildCustomVolumeMounts(config.volumeMounts, config.dockerHostPathPrefix, { quiet: true }),
    config.dockerHostPathPrefix,
  );

  for (const mount of transformed) {
    const parts = mount.split(':');
    if (parts.length < 2) continue;
    if (!parts[0] || !parts[1]) continue;
    specs.add(mountSpecKey(parts[0], parts[1]));
  }
  return specs;
}

function mountSpecKey(source: string, target: string): string {
  const normalize = (value: string) => value.replace(/\/+$/, '') || '/';
  return `${normalize(source)}:${normalize(target)}`;
}

/**
 * Removes `/dev/null` credential overlays when no host-home mount backs them.
 * Read-only home shares retain masks for visible credentials; missing mask
 * targets are handled by the topology pruning pass. The equivalent overlays
 * at the un-prefixed `$HOME` path (on the container's own rootfs) are kept.
 */
function dropUnbackedHostHomeOverlays(
  volumes: string[],
  hostHomeMountPrefix: string,
  enforceWritePolicy: boolean,
): string[] {
  const containsPath = (parent: string, candidate: string): boolean =>
    parent === '/' || candidate === parent || candidate.startsWith(`${parent}/`);
  const hasHostHomeExposure = volumes.some(volume => {
    const parts = volume.split(':');
    const target = (parts[1] || '').replace(/\/+$/, '') || '/';
    return parts[0] !== '/dev/null' &&
      (containsPath(target, hostHomeMountPrefix) || containsPath(hostHomeMountPrefix, target));
  });
  const hasWritableHostHome = volumes.some(volume => {
    const parts = volume.split(':');
    if (parts.length < 2) return false;
    if (parts[0] === '/dev/null') return false;
    const target = (parts[1] || '').replace(/\/+$/, '') || '/';
    const mode = parts[2] || 'rw';
    return containsPath(target, hostHomeMountPrefix) && mode !== 'ro';
  });

  if (hasWritableHostHome) return volumes;

  const overlayPrefix = `${hostHomeMountPrefix}/`;
  const kept = volumes.filter(volume => {
    const parts = volume.split(':');
    if (parts.length < 2) return true;
    if (parts[0] !== '/dev/null' || !(parts[1] || '').startsWith(overlayPrefix)) return true;
    // Executable protection can make a home share read-only. Credentials that
    // remain visible through it still need masks, unlike unbacked placeholders.
    return volumes.some(candidate => {
      const [source, target] = candidate.split(':');
      return source !== '/dev/null' && target &&
        containsPath(target.replace(/\/+$/, '') || '/', parts[1].replace(/\/+$/, '') || '/');
    });
  });

  const dropped = volumes.length - kept.length;
  if (dropped > 0) {
    if (enforceWritePolicy && hasHostHomeExposure) {
      throw new Error(
        `filesystem.allowWrite cannot safely protect ${hostHomeMountPrefix} on an ARC/DinD sysroot ` +
        'because doing so would disable credential-hiding overlays; allow the home mount or remove it',
      );
    }
    logger.warn(
      `No writable ${hostHomeMountPrefix} mount survived the sysroot filter; skipping ${dropped} ` +
      'credential-hiding overlay(s) under that path (the container could not start otherwise). ' +
      'Credential files under the chroot home are NOT masked for this run — pass a writable ' +
      `--mount <host-home>:${hostHomeMountPrefix.replace(/^\/host/, '')}:rw to restore masking.`,
    );
  }

  return kept;
}

export function finalizeSysrootVolumes(
  agentVolumes: string[],
  sysrootActive: boolean,
): Record<string, any> | undefined {
  if (!sysrootActive) return undefined;
  agentVolumes.push('sysroot:/host:rw');
  return { sysroot: {} };
}
