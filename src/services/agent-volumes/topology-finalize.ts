import { getSafeHostGid, getSafeHostUid } from '../../host-env';
import { applyHostPathPrefixToVolumes } from '../host-path-prefix';
import { pruneUnmountableCredentialOverlays } from './credential-hiding';
import { applyFilesystemWritePolicy, resolveComposeFilesystemAllowWrite } from './filesystem-write-policy';
import { hostExecutableRoots, protectHostExecutables } from './host-executables';
import { ensureNestedMountpoints } from './nested-mountpoints';
import { createTopologySourceResolver, type SourceProvenance } from './source-provenance';
import type { AgentVolumesParams } from './volume-builder';

export function finalizeTopology(
  params: AgentVolumesParams,
  maskedVolumes: string[],
  alwaysWritableMounts: ReadonlySet<string>,
  provenance: SourceProvenance,
  runnerHome: string,
): string[] {
  const { config, effectiveHome, projectRoot, filterVolumes } = params;
  const prefix = config.dockerHostPathPrefix;
  const policyVolumes = applyFilesystemWritePolicy(
    maskedVolumes,
    resolveComposeFilesystemAllowWrite(config),
    alwaysWritableMounts,
    provenance.localSourceRoots,
  );
  // Filters operate on daemon paths; otherwise defer translation until after preparation.
  const topologyVolumes = filterVolumes
    ? filterVolumes(applyHostPathPrefixToVolumes(policyVolumes, prefix))
    : policyVolumes;
  const topologySourceResolver = filterVolumes
    ? createTopologySourceResolver(policyVolumes, provenance.localSourceResolver, prefix)
    : provenance.localSourceResolver;
  const protectedVolumes = protectHostExecutables(
    topologyVolumes,
    hostExecutableRoots([effectiveHome, runnerHome], projectRoot),
    topologySourceResolver,
    // Reservations such as .docker would make a previously valid --home fail
    // credential validation on subsequent runs. Keep those binds fail-closed.
    config.homeDir === undefined ? [] : [effectiveHome],
  );
  const prunedVolumes = pruneUnmountableCredentialOverlays(protectedVolumes, topologySourceResolver);

  // A read-only bind cannot host a mountpoint runc still has to create, so any
  // internal mount nested inside one must exist up front. Derived from the final
  // topology, so mounts added later are covered without another targeted fix.
  (params.prepareNestedMountpoints ?? ensureNestedMountpoints)(
    prunedVolumes,
    parseInt(getSafeHostUid(), 10),
    parseInt(getSafeHostGid(), 10),
    topologySourceResolver,
    params.nestedMountpointOptions,
  );

  return filterVolumes ? prunedVolumes : applyHostPathPrefixToVolumes(prunedVolumes, prefix);
}
