import type { CloudHypervisorOptions } from '../types/runtime-options';
import { collectCloudHypervisorDiagnostics, writeGuestOutputAudit } from './diagnostics';
import type { CloudHypervisorRuntimeState } from './manager-state';
import type { CloudHypervisorManagerDependencies, CloudHypervisorRunPaths } from './manager-types';
import type { CloudHypervisorWorkloadProfile } from './workload-profile';

export async function collectManagerDiagnostics(
  directory: string,
  state: CloudHypervisorRuntimeState,
  config: CloudHypervisorOptions,
  dependencies: CloudHypervisorManagerDependencies,
  paths: CloudHypervisorRunPaths,
  workloadProfile: CloudHypervisorWorkloadProfile,
): Promise<void> {
  await collectCloudHypervisorDiagnostics(directory, {
    dependencies,
    paths,
    config,
    stdoutCapture: state.stdoutCapture,
    stderrCapture: state.stderrCapture,
    guestStdoutCapture: state.guestStdoutCapture,
    guestStderrCapture: state.guestStderrCapture,
    captureGuestRawOutput: workloadProfile.rawOutput === 'capture',
    debugSecrets: dependencies.enclaveDebugSecrets,
    ...(dependencies.enclaveDebugArtifactProtectedRoot
      ? { debugArtifactProtectedRoot: dependencies.enclaveDebugArtifactProtectedRoot }
      : {}),
    network: state.network,
    networkPlan: state.networkPlan,
    client: state.client,
    instanceStarted: state.instanceStarted,
    guestConnection: state.guestConnection,
    lastVmInfo: state.lastVmInfo,
    lastVmCounters: state.lastVmCounters,
    fsDevices: state.fsDevices,
    confinementEvidence: state.confinementEvidence,
  });
}

export function publicDiagnosticEvidence(
  state: CloudHypervisorRuntimeState,
): { vmCountersAvailable: boolean } {
  return { vmCountersAvailable: state.lastVmCounters !== undefined };
}

export async function collectManagerGuestOutputAudit(
  directory: string,
  state: CloudHypervisorRuntimeState,
  dependencies: CloudHypervisorManagerDependencies,
  workloadProfile: CloudHypervisorWorkloadProfile,
): Promise<void> {
  if (workloadProfile.rawOutput !== 'capture') {
    throw new Error(`Raw guest output is unavailable for Cloud Hypervisor ${workloadProfile.kind}`);
  }
  if (dependencies.enclaveDebugArtifactProtectedRoot
    && directory !== dependencies.enclaveDebugArtifactDirectory) {
    throw new Error('Public enclave guest output requires its protected host artifact destination');
  }
  await writeGuestOutputAudit(
    directory,
    dependencies,
    state.guestStdoutCapture,
    state.guestStderrCapture,
    dependencies.enclaveDebugSecrets,
    dependencies.enclaveDebugArtifactProtectedRoot,
  );
}

export function createEnclaveDebugCollector(
  state: CloudHypervisorRuntimeState,
  dependencies: Pick<CloudHypervisorManagerDependencies, 'enclaveDebugArtifactDirectory'>,
  workloadProfile: Pick<CloudHypervisorWorkloadProfile, 'kind' | 'rawOutput'>,
  collectDiagnostics: (directory: string) => Promise<void>,
): (() => Promise<void>) | undefined {
  const directory = dependencies.enclaveDebugArtifactDirectory;
  if (workloadProfile.kind === 'primary-agent' || workloadProfile.rawOutput !== 'capture'
    || !directory) return undefined;
  return async () => {
    if (state.enclaveDebugDiagnosticsCollected) return;
    state.enclaveDebugDiagnosticsPromise ??= collectDiagnostics(directory)
      .then(() => { state.enclaveDebugDiagnosticsCollected = true; })
      .catch((error: unknown) => {
        state.enclaveDebugDiagnosticsPromise = undefined;
        throw error;
      });
    await state.enclaveDebugDiagnosticsPromise;
  };
}
