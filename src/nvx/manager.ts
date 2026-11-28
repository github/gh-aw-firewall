import { promises as fs } from 'fs';
import {
  LinuxNetworkCommands,
  MicrovmNetworkManager,
  reserveMicrovmNetworkPlan,
  type MicrovmControlPeer,
  type MicrovmNetworkLifecycle,
  type MicrovmNetworkPlanOptions,
  type MicrovmNetworkReservation,
} from '../microvm/network';
import {
  DurableNvxCleanupRegistry,
  type NvxCleanupHandle,
  type NvxCleanupRegistry,
} from './cleanup-registry';
import {
  verifyNvxConfinement,
  type NvxConfinementEvidence,
} from './confinement';
import {
  NvxFilesystemBuilder,
  type NvxFilesystemBuilderConfig,
} from './filesystem-builder';
import {
  type NvxOneShotExecutionRequest,
  type NvxOneShotExecutionResult,
} from './one-shot-adapter';
import {
  runNvxPreflight,
  type NvxPreflightHooks,
  type NvxPreflightOptions,
  type NvxPreflightResult,
} from './preflight';
import {
  NvxCgroupManager,
  NvxVmmIdentityManager,
  bindNvxNetworkPlan,
  type NvxPhase3dLaunchPlan,
  type NvxRuntimeToolPaths,
  type NvxVmmIdentity,
} from './runtime-lifecycle';
import { DirectOpenvmmLaunchExecutor } from './launch-executor';
import { prepareNvxRun } from './manager-setup';
import { launchNvxRun } from './manager-launch';

/**
 * Host-side lifecycle of AWF-owned configuration merged into the distro image.
 * Workspace and tool-cache content are live shares and never enter this image.
 */
export interface NvxGuestConfigLifecycle {
  /** Stages the ownership-preserving overlay source and returns its host path. */
  stage(): Promise<string>;
  cleanup(): Promise<void>;
}

export interface NvxLaunchHooks {
  launcherStarted(pid: number): Promise<void>;
  sandboxStarted(pid: number): Promise<void>;
  openvmmReady(pid: number, mountNamespaceInode: string): Promise<void>;
}

export interface NvxLaunchExecutor {
  execute(options: {
    readonly plan: NvxPhase3dLaunchPlan;
    readonly request: NvxOneShotExecutionRequest;
    readonly hooks: NvxLaunchHooks;
  }): Promise<NvxOneShotExecutionResult>;
  terminate?(): Promise<void>;
}

export interface NvxManagerConfig {
  readonly runId: string;
  readonly preflight: NvxPreflightOptions;
  readonly filesystem: Omit<NvxFilesystemBuilderConfig, 'runId' | 'useCanonicalRunDirectory'>;
  readonly execution: Omit<NvxOneShotExecutionRequest, 'nvxRoot' | 'filesystem' | 'network'>;
  readonly network: {
    readonly infrastructureBridge: string;
    readonly enableApiProxy: boolean;
    readonly controlPeers?: readonly MicrovmControlPeer[];
  };
  /** AWF-owned immutable entrypoint and allowed guest-home configuration. */
  readonly guestConfig?: NvxGuestConfigLifecycle;
}

export interface NvxManagerDependencies {
  preflight(
    options: NvxPreflightOptions,
    hooks: NvxPreflightHooks,
  ): Promise<NvxPreflightResult>;
  cleanupRegistry: NvxCleanupRegistry;
  createIdentity(
    runId: string,
    tools: NvxRuntimeToolPaths,
    observer: {
      prepareAccount(name: string): Promise<void>;
      captureIdentity(identity: NvxVmmIdentity): Promise<void>;
      prepareDeviceAcl(identity: import('./cleanup-record').NvxCleanupDeviceAclIdentity): Promise<void>;
      releaseDeviceAcl(identity: import('./cleanup-record').NvxCleanupDeviceAclIdentity): Promise<void>;
    },
  ): NvxVmmIdentityManager;
  createFilesystem(config: NvxFilesystemBuilderConfig): NvxFilesystemBuilder;
  reserveNetwork(
    runId: string,
    options: MicrovmNetworkPlanOptions,
    tools: NvxRuntimeToolPaths,
  ): Promise<MicrovmNetworkReservation>;
  createNetwork(
    plan: NvxPhase3dLaunchPlan['networkPlan'],
    tools: NvxRuntimeToolPaths,
    reservation: MicrovmNetworkReservation,
    observer: { resourceCreated(resource: 'netns' | 'hostVeth' | 'namespaceVeth' | 'tap'): Promise<void> },
  ): MicrovmNetworkLifecycle;
  createCgroup(path: string, limits: NvxPhase3dLaunchPlan['cgroupLimits']): NvxCgroupManager;
  launchExecutor: NvxLaunchExecutor;
  verifyConfinement: typeof verifyNvxConfinement;
  copyFile: typeof fs.copyFile;
  chmod: typeof fs.chmod;
  chown: typeof fs.chown;
  rm: typeof fs.rm;
}

export function createDefaultNvxManagerDependencies(): NvxManagerDependencies {
  return {
    preflight: (options, hooks) => runNvxPreflight(options, undefined, hooks),
    cleanupRegistry: new DurableNvxCleanupRegistry(),
    createIdentity: (runId, tools, observer) =>
      new NvxVmmIdentityManager(runId, tools, undefined, observer),
    createFilesystem: (config) => new NvxFilesystemBuilder(config),
    reserveNetwork: (runId, options, tools) => reserveMicrovmNetworkPlan(
      runId,
      options,
      tools,
      (plan) => bindNvxNetworkPlan(runId, plan),
    ),
    createNetwork: (plan, tools, reservation, observer) => new MicrovmNetworkManager(
      plan,
      new LinuxNetworkCommands(undefined, tools),
      undefined,
      reservation,
      observer,
    ),
    createCgroup: (cgroupPath, limits) => new NvxCgroupManager(cgroupPath, limits),
    launchExecutor: new DirectOpenvmmLaunchExecutor(),
    verifyConfinement: verifyNvxConfinement,
    copyFile: fs.copyFile,
    chmod: fs.chmod,
    chown: fs.chown,
    rm: fs.rm,
  };
}

/** Resources are recorded before setup awaits so partial failures remain cleanable. */
export interface NvxManagerState {
  cleanupHandle?: NvxCleanupHandle;
  preflightResult?: NvxPreflightResult;
  identityManager?: NvxVmmIdentityManager;
  filesystemBuilder?: NvxFilesystemBuilder;
  networkReservation?: MicrovmNetworkReservation;
  network?: MicrovmNetworkLifecycle;
  cgroup?: NvxCgroupManager;
  confinementEvidence?: NvxConfinementEvidence;
}

export class NvxManager {
  private readonly state: NvxManagerState = {};

  constructor(
    private readonly config: NvxManagerConfig,
    private readonly dependencies: NvxManagerDependencies =
      createDefaultNvxManagerDependencies(),
  ) {}

  async execute(): Promise<NvxOneShotExecutionResult> {
    if (this.config.preflight.runId !== this.config.runId) {
      throw new Error('NVX manager and preflight must use the same run ID');
    }
    let executionResult: NvxOneShotExecutionResult | undefined;
    let executionError: unknown;
    try {
      const prepared = await prepareNvxRun(this.config, this.dependencies, this.state);
      executionResult = await launchNvxRun(
        this.config.execution, this.dependencies, this.state, prepared,
      );
    } catch (error) {
      executionError = error;
    }
    let cleanupError: unknown;
    try {
      await this.cleanup();
    } catch (error) {
      cleanupError = error;
    }
    if (executionError && cleanupError) {
      throw new Error(
        `NVX execution failed: ${formatError(executionError)}; cleanup also failed: ` +
        formatError(cleanupError),
      );
    }
    if (executionError) throw executionError;
    if (cleanupError) throw cleanupError;
    if (!executionResult) {
      throw new Error('NVX execution completed without a result');
    }
    return executionResult;
  }

  async cleanup(): Promise<void> {
    const state = this.state;
    const errors: unknown[] = [];
    const attempt = async (operation: (() => Promise<unknown>) | undefined): Promise<void> => {
      if (!operation) return;
      try { await operation(); } catch (error) { errors.push(error); }
    };
    await attempt(this.dependencies.launchExecutor.terminate?.bind(this.dependencies.launchExecutor));
    await attempt(this.config.guestConfig
      ? () => this.config.guestConfig!.cleanup()
      : undefined);
    await attempt(state.cgroup ? () => state.cgroup!.cleanup() : undefined);
    await attempt(state.filesystemBuilder ? () => state.filesystemBuilder!.cleanup() : undefined);
    await attempt(state.network ? () => state.network!.cleanup() : undefined);
    if (!state.network) {
      await attempt(state.networkReservation
        ? () => state.networkReservation!.release()
        : undefined);
    }
    await attempt(state.identityManager ? () => state.identityManager!.cleanup() : undefined);
    await attempt(state.preflightResult
      ? () => this.dependencies.rm(state.preflightResult!.snapshot.directory, {
          recursive: true,
          force: true,
        })
      : undefined);
    if (errors.length === 0) await state.cleanupHandle?.complete();
    if (errors.length > 0) {
      throw new Error(`NVX cleanup failed: ${errors.map(formatError).join('; ')}`);
    }
  }

  getConfinementEvidence(): NvxConfinementEvidence | undefined {
    return this.state.confinementEvidence;
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
