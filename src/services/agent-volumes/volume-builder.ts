import { SslConfig } from '../../host-env';
import { logger } from '../../logger';
import { WrapperConfig } from '../../types';
import { applyCredentialMasking } from './credential-masking';
import { parseMount, type LocalSourceResolver } from './mount-topology';
import { buildDockerSocketMount } from './docker-socket';
import { buildEtcMounts } from './etc-mounts';
import { buildHomeMounts } from './home-strategy';
import { generateHostsFileMount } from './hosts-file';
import { buildSslMounts } from './ssl-mounts';
import { buildSystemMounts } from './system-mounts';
import { buildCustomVolumeMounts, buildWorkspaceMounts } from './workspace-mounts';
import { buildSourceProvenance } from './source-provenance';
import type { NestedMountpointOptions } from './nested-mountpoints';
import { finalizeTopology } from './topology-finalize';

export interface AgentVolumesParams {
  config: WrapperConfig;
  internalServiceHosts?: Record<string, string>;
  sslConfig?: SslConfig;
  projectRoot: string;
  effectiveHome: string;
  workspaceDir: string;
  agentLogsPath: string;
  sessionStatePath: string;
  initSignalDir: string;
  pathExists?: (candidate: string) => boolean;
  prepareNestedMountpoints?: (
    volumes: string[],
    uid: number,
    gid: number,
    localSourceResolver: LocalSourceResolver,
    options?: NestedMountpointOptions,
  ) => string[];
  additionalMounts?: string[];
  nestedMountpointOptions?: NestedMountpointOptions;
  filterVolumes?: (volumes: string[]) => string[];
}

function buildBaseMounts(params: AgentVolumesParams): string[] {
  const { config, internalServiceHosts, sslConfig, effectiveHome, workspaceDir, agentLogsPath, sessionStatePath } = params;
  const agentVolumes = [...(params.additionalMounts ?? []), ...buildWorkspaceMounts(params)];

  logger.debug('Using selective path mounts for security');

  const useSysroot = config.runnerTopology === 'arc-dind';
  agentVolumes.push(...buildSystemMounts(workspaceDir, config.chrootBinariesSourcePath, useSysroot));
  agentVolumes.push(...buildHomeMounts({
    config, effectiveHome, agentLogsPath, sessionStatePath, pathExists: params.pathExists,
  }));
  agentVolumes.push(...buildEtcMounts(config, params.pathExists));
  // When sysroot-stage is active, the sysroot volume provides /etc/hosts.
  // The generated chroot hosts file lives on the runner's /tmp which the
  // Docker daemon cannot see on split-fs. DNS pre-resolution is skipped;
  // the agent resolves domains at runtime via the container's DNS config.
  if (!useSysroot) {
    agentVolumes.push(generateHostsFileMount(config, internalServiceHosts));
  }
  agentVolumes.push(...buildDockerSocketMount(config));
  agentVolumes.push(...buildSslMounts(sslConfig));
  return agentVolumes;
}

export function buildAgentVolumes(params: AgentVolumesParams): string[] {
  const { config, agentLogsPath, sessionStatePath, initSignalDir } = params;
  const baseMounts = buildBaseMounts(params);
  const alwaysWritableMounts = new Set(baseMounts.filter((spec) =>
    spec.startsWith(`${agentLogsPath}:`) ||
    spec.startsWith(`${sessionStatePath}:`) ||
    spec.startsWith(`${initSignalDir}:`) ||
    spec === '/dev/null:/host/dev/null:rw'
  ));
  const customMounts = buildCustomVolumeMounts(config.volumeMounts, config.dockerHostPathPrefix);
  // Explicit handoffs may replace an automatic mount (notably /tmp/gh-aw on
  // ARC/DinD). Docker rejects duplicate destinations, so retain the override.
  const customTargets = new Set(customMounts.map((spec) => parseMount(spec)?.target).filter(Boolean));
  const agentVolumes = baseMounts.filter((spec) => !customTargets.has(parseMount(spec)?.target));
  agentVolumes.push(...customMounts);

  logger.debug('Using selective mounting for security (credential files hidden)');

  const provenance = buildSourceProvenance(config, agentVolumes, customMounts);
  const { maskedVolumes, runnerHome } = applyCredentialMasking(params, agentVolumes, provenance.localSourceResolver);
  return finalizeTopology(params, maskedVolumes, alwaysWritableMounts, provenance, runnerHome);
}
