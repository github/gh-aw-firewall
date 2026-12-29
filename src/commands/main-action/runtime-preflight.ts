import type { WrapperConfig } from '../../types';
import { logger } from '../../logger';
import { startContainers } from '../../docker-manager';
import { resolveExternalRuntimeBackend } from '../../external-runtime-backend-resolver';
import { updateEnclaveStartupProgress } from '../../enclave/startup-progress';
import { HostPreflightReporter } from '../../cloud-hypervisor/host-preflight-progress';
import {
  formatCloudHypervisorDockerFallbackWarning,
  isCloudHypervisorUnsupportedHostError,
} from '../../cloud-hypervisor/errors';
import { buildCleanupFn } from '../main-action-cleanup';
import type { MainActionLifecycleState } from './exit-handling';

export function initializeRuntimePreflight(config: WrapperConfig, state: MainActionLifecycleState): void {
  updateEnclaveStartupProgress(config, { stage: 'runtime-preflight' });
  state.externalRuntimeBackend = resolveExternalRuntimeBackend(config, startContainers);
  state.performCleanup = state.runtimeOutcome
    ? buildCleanupFn(
      config,
      () => state.containersStarted,
      () => state.hostIptablesSetup,
      state.externalRuntimeBackend,
      () => state.runtimeOutcome?.endOwnedSession(),
    )
    : buildCleanupFn(
      config,
      () => state.containersStarted,
      () => state.hostIptablesSetup,
      state.externalRuntimeBackend,
    );
}

export async function runRuntimePreflight(config: WrapperConfig, state: MainActionLifecycleState): Promise<void> {
  if (state.externalRuntimeBackend) {
    try {
      if (config.enclaves?.enabled && state.externalRuntimeBackend.runtime === 'cloud-hypervisor') {
        const checks = new HostPreflightReporter('enclave-runtime', (hostPreflight) =>
          updateEnclaveStartupProgress(config, { hostPreflight }));
        await checks.check('primary-runtime', () => state.externalRuntimeBackend!.preflight());
        state.cloudHypervisorPrimaryPreflightPassed = true;
      } else {
        await state.externalRuntimeBackend.preflight();
      }
    } catch (error) {
      if (
        state.externalRuntimeBackend.runtime === 'cloud-hypervisor' &&
        !config.enclaves?.enabled &&
        !config.cloudHypervisor?.selfHosted &&
        !config.cloudHypervisor?.customRootfsPath &&
        isCloudHypervisorUnsupportedHostError(error)
      ) {
        logger.warn(formatCloudHypervisorDockerFallbackWarning(error));
        config.containerRuntime = undefined;
        config.cloudHypervisor = undefined;
        state.externalRuntimeBackend = undefined;
        state.performCleanup = state.runtimeOutcome
          ? buildCleanupFn(
            config,
            () => state.containersStarted,
            () => state.hostIptablesSetup,
            undefined,
            () => state.runtimeOutcome?.endOwnedSession(),
          )
          : buildCleanupFn(
            config,
            () => state.containersStarted,
            () => state.hostIptablesSetup,
          );
      } else {
        throw error;
      }
    }
  }
}
