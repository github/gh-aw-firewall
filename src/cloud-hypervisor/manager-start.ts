import * as path from 'path';
import type { CloudHypervisorOptions } from '../types/runtime-options';
import type { CloudHypervisorApiClient } from './api-client';
import {
  preserveVirtiofsdStartupEvidence,
} from './diagnostics';
import type { CloudHypervisorRuntimeState } from './manager-state';
import {
  formatError,
  type CloudHypervisorManagerDependencies,
  type CloudHypervisorIdentity,
  type CloudHypervisorRunPaths,
} from './manager-types';
import type { CloudHypervisorCleanupHandle } from './cleanup-registry';
import type {
  CloudHypervisorVmmIdentity,
  CloudHypervisorVmmIdentityManager,
} from './vmm-identity';
import type { CloudHypervisorPreflightResult } from './preflight';
import {
  assertCloudHypervisorWorkloadLaunchable,
  type CloudHypervisorWorkloadProfile,
} from './workload-profile';
import type { HostPreflightCheck, HostPreflightReporter } from './host-preflight-progress';
import {
  resolveCloudHypervisorStartNetworkConfig,
  setupCloudHypervisorStartNetwork,
} from './manager-start-network';
import { stageCloudHypervisorStart } from './manager-start-stage';
import { launchCloudHypervisorStart } from './manager-start-launch';

export type CloudHypervisorStartCheck = <T>(
  id: HostPreflightCheck,
  operation: () => Promise<T> | T,
) => Promise<T> | T;

export interface CloudHypervisorStartResources {
  artifacts: CloudHypervisorPreflightResult;
  cleanupRecord: CloudHypervisorCleanupHandle;
  vmmIdentityManager: CloudHypervisorVmmIdentityManager;
  identity: CloudHypervisorVmmIdentity;
  guestIdentity: CloudHypervisorIdentity;
}

export interface CloudHypervisorStartContext {
  config: CloudHypervisorOptions;
  workDir: string;
  dependencies: CloudHypervisorManagerDependencies;
  paths: CloudHypervisorRunPaths;
  workloadProfile: CloudHypervisorWorkloadProfile;
  /** True only for the internal host-executor backend; user runtime selection never sets this. */
  allowTrustedEnclaveExecution?: boolean;
  verifiedArtifacts?: CloudHypervisorPreflightResult;
  launchReport?: HostPreflightReporter;
  managerStartReport?: HostPreflightReporter;
  state: CloudHypervisorRuntimeState;
  stop(): Promise<void>;
}

export async function startCloudHypervisor(
  context: CloudHypervisorStartContext,
): Promise<CloudHypervisorApiClient> {
  const {
    config, workDir, dependencies, paths, workloadProfile, verifiedArtifacts,
    state, managerStartReport,
    allowTrustedEnclaveExecution,
  } = context;
  assertCloudHypervisorWorkloadLaunchable(workloadProfile, allowTrustedEnclaveExecution);
  const guestConfig = workloadProfile.guest;
  const check: CloudHypervisorStartCheck = (id, operation) =>
    context.launchReport ? context.launchReport.check(id, operation) : operation();

  let startupError: unknown;
  try {
    const artifacts = verifiedArtifacts
      ?? await check('artifact-preflight', () => dependencies.preflight(config));
    const networkConfig = await resolveCloudHypervisorStartNetworkConfig(context, artifacts);
    const vmmTools = {
      getfacl: artifacts.tools.getfacl,
      getent: artifacts.tools.getent,
      groupdel: artifacts.tools.groupdel,
      id: artifacts.tools.id,
      ip: artifacts.tools.ip,
      setfacl: artifacts.tools.setfacl,
      useradd: artifacts.tools.useradd,
      userdel: artifacts.tools.userdel,
    };
    await check('recovery', () => dependencies.cleanupRegistry.reapPending(
      artifacts.tools.ip,
      artifacts.tools.umount,
      vmmTools,
    ));
    const guestIdentity = guestConfig?.identity ?? dependencies.resolveIdentity();
    const cleanupRecord = state.cleanupRecord ?? await dependencies.cleanupRegistry.createPending(
      paths, artifacts.cloudHypervisorBinary, artifacts.tools.ip,
    );
    state.cleanupRecord = cleanupRecord;
    if (!state.artifactSnapshotCaptured) {
      await cleanupRecord.captureArtifactSnapshot(artifacts.artifactSnapshotDirectory);
      state.artifactSnapshotCaptured = true;
    }
    const vmmIdentityManager = dependencies.createVmmIdentity(paths.runId, vmmTools, {
      prepareAccount: (name) => cleanupRecord.prepareVmmAccount(name),
      captureIdentity: (identity) => cleanupRecord.captureVmmIdentity(identity),
      prepareAcl: (aclPath, baseline, temporaryUids) =>
        cleanupRecord.prepareVmmAcl(aclPath, baseline, temporaryUids),
      releaseAcl: (aclPath) => cleanupRecord.releaseVmmAcl(aclPath),
    });
    state.vmmIdentity = vmmIdentityManager;
    const identity = await check('identity', () => vmmIdentityManager.allocate());
    state.allocatedVmmIdentity = identity;
    const resources: CloudHypervisorStartResources = {
      artifacts, cleanupRecord, vmmIdentityManager, identity, guestIdentity,
    };
    const network = await setupCloudHypervisorStartNetwork(context, resources, networkConfig, check);
    const cgroup = await stageCloudHypervisorStart(context, resources, network, check);
    return await launchCloudHypervisorStart(context, resources, network, cgroup, check);
  } catch (error) {
    startupError = error;
  }

  managerStartReport?.fail('manager-start', startupError);

  const startupEvidenceDirectory = path.join(
    workDir,
    'diagnostics',
    'cloud-hypervisor',
    `startup-${paths.runId}`,
  );
  try {
    await preserveVirtiofsdStartupEvidence(
      dependencies,
      state.fsDevices,
      startupEvidenceDirectory,
    );
  } catch (evidenceError) {
    startupError = new Error(
      `${formatError(startupError)}; preserving virtiofsd confinement evidence failed: ` +
      formatError(evidenceError),
    );
  }
  try {
    if (context.launchReport) {
      await context.launchReport.fork('host-invocation-cleanup').check('manager-stop', () => context.stop());
    } else {
      await context.stop();
    }
  } catch (cleanupError) {
    throw new Error(
      `Cloud Hypervisor startup failed: ${formatError(startupError)}; ` +
      `partial-start cleanup also failed: ${formatError(cleanupError)}`,
    );
  }
  throw startupError;
}
