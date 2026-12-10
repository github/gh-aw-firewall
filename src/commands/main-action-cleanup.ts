import { logger } from '../logger';
import type { ExternalAgentRuntimeBackend } from '../external-runtime-backend';
import {
  closeCloudHypervisorEnclaveAdmissions,
  stopCloudHypervisorEnclaveLifecycle,
} from '../enclave/cloud-hypervisor-lifecycle';
import {
  closeDockerEnclaveAdmissions,
  isDockerEnclaveSelected,
} from '../enclave/docker-lifecycle';
import type { WrapperConfig } from '../types';
import { cleanupExternalRuntime } from './cleanup/external-runtime';
import { shutdownEnclaves, disconnectEnclavePeers } from './cleanup/enclave-shutdown';
import { preserveEnclaveAudit, markIncompleteEnclaveAudit } from './cleanup/audit-preservation';
import { teardownInfrastructure } from './cleanup/infrastructure-teardown';

export function buildCleanupFn(
  config: WrapperConfig,
  getContainersStarted: () => boolean,
  getHostIptablesSetup: () => boolean,
  externalRuntimeBackend?: ExternalAgentRuntimeBackend,
  onApiProxyLogsPreserved?: (apiProxyLogsDir: string) => void,
) {
  // The workflow cleans up before verifying routing completion; the fatal
  // path and signal handlers must not tear down a removed work directory again.
  let cleanupRun: Promise<void> | undefined;
  return (signal?: string): Promise<void> => {
    cleanupRun ??= runCleanup(
      config,
      getContainersStarted,
      getHostIptablesSetup,
      externalRuntimeBackend,
      signal,
      onApiProxyLogsPreserved,
    );
    return cleanupRun;
  };
}

async function runCleanup(
  config: WrapperConfig,
  getContainersStarted: () => boolean,
  getHostIptablesSetup: () => boolean,
  externalRuntimeBackend: ExternalAgentRuntimeBackend | undefined,
  signal: string | undefined,
  onApiProxyLogsPreserved?: (apiProxyLogsDir: string) => void,
): Promise<void> {
  const dockerEnclaves = isDockerEnclaveSelected(config);
  if (signal) {
    logger.info(`Received ${signal}, cleaning up...`);
  }
  closeCloudHypervisorEnclaveAdmissions(config);
  closeDockerEnclaveAdmissions(config);

  let externalRuntimeCleanupError: { error: unknown } | undefined;
  if (externalRuntimeBackend) {
    externalRuntimeCleanupError = await cleanupExternalRuntime(config, externalRuntimeBackend);
  }

  // Let the enclave server emit final cleanup telemetry before preserving
  // container artifacts. Stopped containers remain available to docker cp
  // until the subsequent compose down removes them.
  let containersStarted = false;
  const enclaveAudit = { complete: true };
  let auditRecoveryFailure: { error: unknown } | undefined;
  try {
    containersStarted = getContainersStarted();
    await shutdownEnclaves(config, containersStarted, dockerEnclaves, enclaveAudit);
  } finally {
    // VM cancellation/cleanup must complete before disconnecting its peers or
    // tearing down sidecars/networks, even when broker draining fails.
    try {
      await stopCloudHypervisorEnclaveLifecycle(config);
    } finally {
      // Recover broker evidence even when host shutdown must retain resources.
      if (containersStarted) {
        auditRecoveryFailure = preserveEnclaveAudit(config, enclaveAudit);
      }
    }
  }
  if (auditRecoveryFailure) throw auditRecoveryFailure.error;
  if (externalRuntimeCleanupError
    && config.containerRuntime === 'cloud-hypervisor' && config.enclaves?.enabled) {
    throw externalRuntimeCleanupError.error;
  }
  if (containersStarted) {
    await disconnectEnclavePeers(config, enclaveAudit);
    markIncompleteEnclaveAudit(config, enclaveAudit);
  }

  await teardownInfrastructure(
    config,
    containersStarted,
    getHostIptablesSetup,
    !externalRuntimeCleanupError,
    onApiProxyLogsPreserved,
  );
  if (externalRuntimeCleanupError) throw externalRuntimeCleanupError.error;
}
