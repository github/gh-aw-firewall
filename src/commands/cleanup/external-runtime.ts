import { logger } from '../../logger';
import type { ExternalAgentRuntimeBackend } from '../../external-runtime-backend';
import type { WrapperConfig } from '../../types';

export async function cleanupExternalRuntime(
  config: WrapperConfig,
  backend: ExternalAgentRuntimeBackend | undefined,
): Promise<{ error: unknown } | undefined> {
  if (!backend) return;
  try {
    if (config.diagnosticLogs) {
      await backend.collectDiagnostics();
    }
    if (config.keepContainers && backend.preserve) {
      await backend.preserve();
    } else if (!config.keepContainers) {
      await backend.stop();
    }
  } catch (error) {
    logger.warn(
      config.containerRuntime === 'cloud-hypervisor' && config.enclaves?.enabled
        ? 'Unified Cloud Hypervisor cleanup failed; infrastructure and recovery state must be preserved.'
        : 'External runtime cleanup failed; continuing with infrastructure teardown.',
      error,
    );
    return { error };
  }
}
