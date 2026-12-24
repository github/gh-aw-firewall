import {
  ENCLAVE_SERVER_AUDIT_DIR,
  ENCLAVE_SERVER_CAPABILITY_DIR,
  ENCLAVE_SERVER_CAPABILITY_PATH,
  ENCLAVE_SERVER_CONTROL_DIR,
  ENCLAVE_SERVER_DELEGATION_CHANNEL_DIR,
  ENCLAVE_SERVER_DOCKER_SOCKET_PATH,
  ENCLAVE_SERVER_GITHUB_AGENT_ID_PATH,
  ENCLAVE_SERVER_HOST_EXECUTOR_DIR,
  ENCLAVE_SERVER_SEED_MAP_PATH,
  ENCLAVE_SERVER_SEEDS_DIR,
  ENCLAVE_SERVER_WORK_DIR,
  type EnclavePaths,
} from '../enclave/paths';
import type { WrapperConfig } from '../types';
import { isEnclaveAgentGithubToolsEnabled, type EnclavesConfig } from '../types/enclave-options';
import { resolveDockerSocketPath } from './agent-volumes/docker-socket';
import type { resolveEnclaveMcpExecutorTopology } from './enclave-mcp-executor-topology';
import { applyHostPathPrefixToVolumes } from './host-path-prefix';

export function toDaemonVisiblePath(hostPath: string, prefix: string | undefined): string {
  const [translated] = applyHostPathPrefixToVolumes([`${hostPath}:${hostPath}`], prefix);
  return translated.split(':')[0];
}

export function buildEnclaveMcpVolumes(
  config: WrapperConfig,
  enclaves: EnclavesConfig,
  paths: EnclavePaths,
  { localExecutor, hostExecutor }: ReturnType<typeof resolveEnclaveMcpExecutorTopology>,
): string[] {
  const { agent } = enclaves.executors;
  const serverVolumes = [
    ...(localExecutor ? [`${paths.workDir}:${ENCLAVE_SERVER_WORK_DIR}:rw`] : []),
    localExecutor
      ? `${paths.runDir}:${ENCLAVE_SERVER_CAPABILITY_DIR}:ro`
      : `${paths.capabilityPath}:${ENCLAVE_SERVER_CAPABILITY_PATH}:ro`,
    `${paths.controlDir}:${ENCLAVE_SERVER_CONTROL_DIR}:rw`,
    `${paths.auditDir}:${ENCLAVE_SERVER_AUDIT_DIR}:rw`,
  ];
  if (enclaves.server?.enabled) {
    serverVolumes.push(`${paths.hostExecutorDir}:/run/awf-server:ro`);
  }
  if (hostExecutor) {
    serverVolumes.push(`${paths.hostExecutorDir}:${ENCLAVE_SERVER_HOST_EXECUTOR_DIR}:ro`);
  }
  if (localExecutor) {
    serverVolumes.push(`${resolveDockerSocketPath(config)}:${ENCLAVE_SERVER_DOCKER_SOCKET_PATH}:rw`);
  }
  // Dynamic-only entries have no seed catalog or repository mounts.
  if (enclaves.privateRepos.length > 0) {
    serverVolumes.push(`${paths.seedMapPath}:${ENCLAVE_SERVER_SEED_MAP_PATH}:ro`);
    if (localExecutor) serverVolumes.push(`${paths.seedsDir}:${ENCLAVE_SERVER_SEEDS_DIR}:ro`);
  }
  if (agent?.enabled && agent.dynamic !== undefined && agent.runtime === 'gvisor') {
    serverVolumes.push(`${paths.delegationChannelDir}:${ENCLAVE_SERVER_DELEGATION_CHANNEL_DIR}:rw`);
  }
  if (isEnclaveAgentGithubToolsEnabled(agent) && agent?.runtime === 'gvisor') {
    serverVolumes.push(`${paths.githubAgentIdPath}:${ENCLAVE_SERVER_GITHUB_AGENT_ID_PATH}:ro`);
  }
  return applyHostPathPrefixToVolumes(serverVolumes, config.dockerHostPathPrefix);
}
