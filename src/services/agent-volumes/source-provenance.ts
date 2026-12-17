import type { WrapperConfig } from '../../types';
import { applyHostPathPrefixToVolumes, isSharedDockerHostPathPrefix } from '../host-path-prefix';
import { createLocalSourceResolver, parseMount, type LocalSourceResolver } from './mount-topology';
import { buildCustomVolumeMounts, buildTemporaryHandoffMounts } from './workspace-mounts';

export interface SourceProvenance {
  localSourceRoots: ReadonlyMap<string, string>;
  localSourceResolver: LocalSourceResolver;
}

function translatedSource(spec: string, prefix?: string): string | undefined {
  return parseMount(applyHostPathPrefixToVolumes([spec], prefix)[0])?.source;
}

export function buildSourceProvenance(
  config: WrapperConfig, volumes: string[], customMounts: string[],
): SourceProvenance {
  const prefix = config.dockerHostPathPrefix;
  const localCustomMounts = buildCustomVolumeMounts(config.volumeMounts, undefined, { quiet: true });
  const sharedPrefix = isSharedDockerHostPathPrefix(prefix);
  const localSourceRoots = new Map<string, string>();
  for (const spec of buildTemporaryHandoffMounts(prefix)) {
    localSourceRoots.set(spec, '/tmp/gh-aw');
  }
  const localSpecs = (sharedPrefix ? customMounts : localCustomMounts).values();
  for (const spec of customMounts) {
    const localSpec = localSpecs.next().value;
    localSourceRoots.set(spec, localSpec?.split(':')[0] ?? '');
  }
  if (sharedPrefix) {
    // Shared /tmp sources name the same bytes on both sides. A translated
    // /runner/path is therefore visible locally at /tmp/runner/path, not /runner/path.
    for (const spec of volumes) {
      const source = translatedSource(spec, prefix);
      if (source !== undefined) localSourceRoots.set(spec, source);
    }
  }
  // Write policy keys by full spec; masking and topology resolve by source.
  const runnerSourceRoots = new Map<string, string>();
  for (const [spec, localRoot] of localSourceRoots) {
    runnerSourceRoots.set(spec.split(':')[0] ?? '', localRoot);
  }
  return { localSourceRoots, localSourceResolver: createLocalSourceResolver(runnerSourceRoots, prefix) };
}

export function createTopologySourceResolver(
  policyVolumes: string[], localSourceResolver: LocalSourceResolver, prefix?: string,
): LocalSourceResolver {
  const roots = new Map<string, string>();
  for (const spec of policyVolumes) {
    const mount = parseMount(spec);
    const source = translatedSource(spec, prefix);
    if (mount && source !== undefined) roots.set(source, localSourceResolver(mount.source) ?? '');
  }
  return createLocalSourceResolver(roots, prefix);
}
