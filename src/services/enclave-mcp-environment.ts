import {
  ENCLAVE_SERVER_CAPABILITY_PATH,
  readEnclaveRunId,
  type EnclavePaths,
} from '../enclave/paths';
import { resolvePrimaryRuntimeBackend } from '../enclave/runtime-preflight';
import type { WrapperConfig } from '../types';
import type { EnclavesConfig } from '../types/enclave-options';

export function buildEnclaveMcpEnvironment(
  config: WrapperConfig,
  enclaves: EnclavesConfig,
  paths: EnclavePaths,
  hostWorkDir: string,
  executorEnvironment: Record<string, string>,
): Record<string, string> {
  const { script, agent } = enclaves.executors;
  const { server } = enclaves;
  const environment: Record<string, string> = {
    AWF_ENCLAVE_PRIMARY_BACKEND: resolvePrimaryRuntimeBackend(config.containerRuntime),
    AWF_ENCLAVE_CAPABILITY_PATH: ENCLAVE_SERVER_CAPABILITY_PATH,
    AWF_ENCLAVE_LISTEN_HOST: '0.0.0.0',
    AWF_ENCLAVE_SCRIPT_ENABLED: String(script?.enabled === true),
    AWF_ENCLAVE_AGENT_ENABLED: String(agent?.enabled === true),
    AWF_ENCLAVE_SEED_MAP_ENABLED: String(enclaves.privateRepos.length > 0),
    AWF_ENCLAVE_RUN_ID: readEnclaveRunId(paths) ?? '',
    ...(config.maxNumToolCalls !== undefined && {
      AWF_ENCLAVE_MAX_TOOL_CALLS: String(config.maxNumToolCalls),
    }),
    ...executorEnvironment,
  };
  if (server?.enabled) {
    environment.AWF_ENCLAVE_SERVER_SOCKET = '/run/awf-server/http.sock';
    environment.AWF_ENCLAVE_SERVER_RUNTIME = server.runtime;
    if (server.browser?.enabled) {
      environment.AWF_ENCLAVE_BROWSER_SOCKET = '/run/awf-server/browser.sock';
    }
  }
  if (script?.enabled && script.runtime === 'gvisor') {
    environment.AWF_ENCLAVE_HOST_WORK_DIR = hostWorkDir;
  }
  if (!agent?.enabled || agent.runtime !== 'gvisor') {
    delete environment.AWF_ENCLAVE_AGENT_HOST_WORK_DIR;
    delete environment.AWF_ENCLAVE_AGENT_HOST_SEEDS_DIR;
    delete environment.AWF_ENCLAVE_AGENT_DYNAMIC_CHANNEL_DIR;
    delete environment.AWF_ENCLAVE_AGENT_GITHUB_AGENT_ID_PATH;
  }
  return environment;
}
