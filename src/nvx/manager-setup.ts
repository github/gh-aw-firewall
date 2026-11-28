import { constants } from 'fs';
import * as path from 'path';
import type { NvxCleanupHandle } from './cleanup-registry';
import type { NvxFilesystemBundle } from './filesystem-builder';
import type { NvxManagerConfig, NvxManagerDependencies, NvxManagerState } from './manager';
import type { NvxPreflightResult } from './preflight';
import {
  buildNvxPhase3dLaunchPlan,
  type NvxPhase3dLaunchPlan,
  type NvxRuntimeToolPaths,
  type NvxVmmIdentity,
  type NvxVmmIdentityManager,
} from './runtime-lifecycle';

export interface NvxPreparedRun {
  readonly preflight: NvxPreflightResult;
  readonly cleanupHandle: NvxCleanupHandle;
  readonly identityManager: NvxVmmIdentityManager;
  readonly identity: NvxVmmIdentity;
  readonly filesystem: NvxFilesystemBundle;
  readonly plan: NvxPhase3dLaunchPlan;
}

export async function prepareNvxRun(
  config: NvxManagerConfig,
  dependencies: NvxManagerDependencies,
  state: NvxManagerState,
): Promise<NvxPreparedRun> {
  state.preflightResult = await dependencies.preflight(config.preflight, {
    beforeSnapshot: async (tools) => {
      await dependencies.cleanupRegistry.reapPending(toCleanupTools(tools));
      state.cleanupHandle = await dependencies.cleanupRegistry.createPending(config.runId, tools.ip);
    },
    snapshotCreated: async (snapshot) => {
      await requireCleanupHandle(state).captureArtifactSnapshot(snapshot.directory);
    },
  });
  const preflight = state.preflightResult;
  const tools = toRuntimeTools(preflight.tools);
  const cleanupHandle = requireCleanupHandle(state);
  state.identityManager = dependencies.createIdentity(config.runId, tools, {
    prepareAccount: (name) => cleanupHandle.prepareAccount(name),
    captureIdentity: (identity) => cleanupHandle.captureIdentity(identity),
    prepareDeviceAcl: (identity) => cleanupHandle.prepareDeviceAcl(identity),
    releaseDeviceAcl: (identity) => cleanupHandle.releaseDeviceAcl(identity),
  });
  const identityManager = state.identityManager;
  const identity = await identityManager.allocate();
  state.networkReservation = await dependencies.reserveNetwork(config.runId, {
    infrastructureBridge: config.network.infrastructureBridge,
    enableApiProxy: config.network.enableApiProxy,
    tapOwnerUid: identity.uid,
    tapOwnerGid: identity.gid,
    createTap: false,
    controlPeers: config.network.controlPeers,
  }, tools);
  const networkPlan = state.networkReservation.plan;
  await cleanupHandle.captureNetworkPlan(networkPlan);
  state.network = dependencies.createNetwork(networkPlan, tools, state.networkReservation, {
    resourceCreated: (resource) => cleanupHandle.captureNetworkResource(resource),
  });
  await state.network.setup();
  const guestConfigLayerSource = await config.guestConfig?.stage();
  state.filesystemBuilder = dependencies.createFilesystem({
    ...config.filesystem,
    // These are merge sources, not guest layers. The builder emits only
    // distro.erofs, retaining this overlay's workload/root ownership.
    layers: [
      ...config.filesystem.layers,
      ...(guestConfigLayerSource === undefined
        ? []
        : [{
          role: 'custom' as const,
          sourcePath: guestConfigLayerSource,
          preserveOwnership: true,
        }]),
    ],
    runId: config.runId,
    useCanonicalRunDirectory: true,
  });
  const filesystem = await state.filesystemBuilder.prepare();
  const resolverConfigPath = path.join(filesystem.runDirectory, 'resolv.conf');
  await dependencies.copyFile('/etc/resolv.conf', resolverConfigPath, constants.COPYFILE_EXCL);
  await dependencies.chmod(resolverConfigPath, 0o444);
  await dependencies.chown(filesystem.runDirectory, identity.uid, identity.gid);
  await dependencies.chown(resolverConfigPath, identity.uid, identity.gid);
  await dependencies.chown(filesystem.manifestPath, identity.uid, identity.gid);
  for (const layer of filesystem.layers) {
    await dependencies.chown(layer.path, identity.uid, identity.gid);
  }
  await dependencies.chown(filesystem.scratch.path, identity.uid, identity.gid);
  await cleanupHandle.captureRunDirectory();
  const plan = buildNvxPhase3dLaunchPlan({
    runId: config.runId,
    tools,
    identity,
    filesystem,
    execution: config.execution,
    network: config.network,
    networkPlan,
  });
  return { preflight, cleanupHandle, identityManager, identity, filesystem, plan };
}

function requireCleanupHandle(state: NvxManagerState): NvxCleanupHandle {
  if (!state.cleanupHandle) throw new Error('NVX durable cleanup record was not created');
  return state.cleanupHandle;
}

function toRuntimeTools(tools: NvxPreflightResult['tools']): NvxRuntimeToolPaths {
  return {
    bwrap: tools.bwrap,
    flock: tools.flock,
    getfacl: tools.getfacl,
    getent: tools.getent,
    groupdel: tools.groupdel,
    id: tools.id,
    ip: tools.ip,
    iptables: tools.iptables,
    nft: tools.nft,
    setfacl: tools.setfacl,
    setpriv: tools.setpriv,
    sysctl: tools.sysctl,
    useradd: tools.useradd,
    userdel: tools.userdel,
  };
}

function toCleanupTools(tools: NvxPreflightResult['tools']) {
  return {
    getent: tools.getent,
    groupdel: tools.groupdel,
    id: tools.id,
    ip: tools.ip,
    iptables: tools.iptables,
    setfacl: tools.setfacl,
    userdel: tools.userdel,
  };
}
