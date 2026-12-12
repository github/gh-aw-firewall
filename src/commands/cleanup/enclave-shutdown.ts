import { logger } from '../../logger';
import { stopDockerEnclaveLifecycle } from '../../enclave/docker-lifecycle';
import { stopServerEnclave } from '../../enclave/server-lifecycle';
import { stopEnclaveDynamicDelegation } from '../../enclave/dynamic-delegation';
import { shutdownEnclaveGateway } from '../../enclave/gateway';
import { captureEnclaveStartupDiagnostics } from '../../enclave/startup-diagnostics';
import { disconnectEnclaveGithubGateway } from '../../enclave/github-gateway';
import type { WrapperConfig } from '../../types';
import type { EnclaveAuditState } from './audit-preservation';

export async function shutdownEnclaves(
  config: WrapperConfig,
  containersStarted: boolean,
  dockerEnclaves: boolean,
  audit: EnclaveAuditState,
): Promise<void> {
  // Keep delegated identities and sidecars alive through host cancellation.
  // Failure retains networks, seeds and recovery state, but still saves audit.
  let dockerEnclaveShutdownFailed = false;
  let dockerEnclaveShutdownError: unknown;
  try {
    await stopServerEnclave(config);
    await stopDockerEnclaveLifecycle(config);
  } catch (error) {
    dockerEnclaveShutdownFailed = true;
    dockerEnclaveShutdownError = error;
  }
  if (containersStarted || dockerEnclaves) {
    try {
      // Revoke every outstanding dynamic identity before the broker and the
      // gateway go away, so no delegated bearer can outlive the run.
      await stopEnclaveDynamicDelegation(config);
    } catch (error) {
      audit.complete = false;
      logger.warn(
        'Dynamic enclave delegation shutdown did not complete; mcpg state may be unreconciled.',
        error,
      );
      if (dockerEnclaves && !dockerEnclaveShutdownFailed) throw error;
    }
  }
  if (dockerEnclaveShutdownFailed) throw dockerEnclaveShutdownError;
  if (containersStarted) {
    try {
      await shutdownEnclaveGateway(config);
    } catch {
      audit.complete = false;
      if (config.enclaves?.enabled) {
        await captureEnclaveStartupDiagnostics(config.workDir, config.proxyLogsDir, 'shutdown-failure');
      }
      logger.warn(
        'Enclave gateway did not complete graceful shutdown; preserved enclave audit is marked incomplete.',
      );
    }
  }
}

export async function disconnectEnclavePeers(
  config: WrapperConfig,
  audit: EnclaveAuditState,
): Promise<void> {
  try {
    await disconnectEnclaveGithubGateway(config);
  } catch (error) {
    audit.complete = false;
    logger.warn(
      'Compiler-owned shared MCP gateway could not be disconnected cleanly.',
      error,
    );
  }
}
