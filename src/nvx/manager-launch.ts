import type { NvxManagerConfig, NvxManagerDependencies, NvxManagerState } from './manager';
import type { NvxPreparedRun } from './manager-setup';
import type { NvxOneShotExecutionRequest, NvxOneShotExecutionResult } from './one-shot-adapter';

export async function launchNvxRun(
  execution: NvxManagerConfig['execution'],
  dependencies: NvxManagerDependencies,
  state: NvxManagerState,
  prepared: NvxPreparedRun,
): Promise<NvxOneShotExecutionResult> {
  const { preflight, cleanupHandle, identityManager, identity, plan } = prepared;
  state.cgroup = dependencies.createCgroup(plan.layout.cgroupPath, plan.cgroupLimits);
  const cgroup = state.cgroup;
  await cgroup.setup();
  await cleanupHandle.captureCgroup();

  let launcherPid: number | undefined;
  let sandboxPid: number | undefined;
  let openvmmPid: number | undefined;
  const result = await identityManager.withDeviceAccess(() =>
    dependencies.launchExecutor.execute({
      plan,
      request: createExecutionRequest(execution, prepared),
      hooks: {
        launcherStarted: async (pid) => {
          launcherPid = pid;
          await cleanupHandle.captureProcess('launcher', pid);
        },
        sandboxStarted: async (pid) => {
          if (launcherPid === undefined) {
            throw new Error('NVX sandbox started before its launcher was recorded');
          }
          sandboxPid = pid;
          await cgroup.assignProcessTree([launcherPid, pid]);
        },
        openvmmReady: async (pid, mountNamespaceInode) => {
          if (launcherPid === undefined || sandboxPid === undefined) {
            throw new Error('NVX OpenVMM became ready before its launch processes were recorded');
          }
          openvmmPid = pid;
          await cgroup.assignProcessTree([launcherPid, sandboxPid, pid]);
          await cleanupHandle.captureProcess('openvmm', pid);
          await cleanupHandle.captureMountNamespace(mountNamespaceInode);
          state.confinementEvidence = await dependencies.verifyConfinement({
            openvmmPid: pid,
            expectedOpenvmmExecutable: preflight.snapshot.openvmm,
            expectedCgroupPids: [launcherPid, sandboxPid, pid],
            identity,
            launchPolicy: plan.launchCommand.confinementPolicy,
            networkNamespace: plan.networkPlan.namespaceName,
            expectedMountNamespaceInode: mountNamespaceInode,
            cgroupPath: plan.layout.cgroupPath,
            cgroupLimits: plan.cgroupLimits,
          });
        },
      },
    }),
  );
  if (
    launcherPid === undefined ||
    openvmmPid === undefined ||
    state.confinementEvidence === undefined
  ) {
    throw new Error(
      'NVX launch executor returned before completing the required ' +
      'launcher, OpenVMM readiness, and confinement hooks',
    );
  }
  return result;
}

function createExecutionRequest(
  execution: NvxManagerConfig['execution'],
  { preflight, filesystem, plan }: NvxPreparedRun,
): NvxOneShotExecutionRequest {
  return {
    ...execution,
    nvxRoot: preflight.snapshot.directory,
    filesystem,
    network: {
      guestAddress: `${plan.networkPlan.guestIp}/${plan.networkPlan.guestPrefixLength}`,
      egressAllow: plan.networkPlan.allowedEndpoints.map(
        ({ ip, port }) => `${ip}/32:tcp:${port}`,
      ),
    },
  };
}
