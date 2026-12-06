import type { WrapperConfig } from '../../types';
import { takeStaticGithubExecutorCapability } from '../../enclave/static-github-handoff';
import { initializeEnclaveStartupProgress } from '../../enclave/startup-progress';
import { writeStartupFailureDiagnostic } from '../main-action-startup-diagnostics';
import type { MainActionLifecycleState } from './exit-handling';

export function initializeStartupProgress(config: WrapperConfig, state: MainActionLifecycleState): void {
  if (config.enclaves?.enabled) {
    takeStaticGithubExecutorCapability(config, process.env);
  }
  initializeEnclaveStartupProgress(config, () => {
    const outcome = writeStartupFailureDiagnostic(
      config, new Error('Enclave startup in progress'), 'enclave-startup-progress',
      reason => {
        state.startupExitState.firstProgressWriteFailure ??= reason;
        state.startupExitState.lastProgressWriteFailure = reason;
      },
    );
    state.startupExitState.lastProgressWrite = outcome;
    if (outcome !== 'written') {
      state.startupExitState.progressWriteFailures = Math.min(state.startupExitState.progressWriteFailures + 1, 999999);
    }
  });
}
