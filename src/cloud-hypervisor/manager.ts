import { promises as fs } from 'fs';
import execa from 'execa';
import type { CloudHypervisorOptions } from '../types/runtime-options';
import { getSafeHostGid, getSafeHostUid } from '../host-identity';
import { resolveOperatorIdentity } from '../sudo-identity';
import {
  LinuxNetworkCommands,
  MicrovmNetworkManager,
  reserveMicrovmNetworkPlan,
} from '../microvm/network';
import {
  MicrovmVsockClient,
  type GuestExecutionRequest,
  type GuestExecutionResult,
} from '../microvm/vsock-client';
import {
  MicrovmRootfsPreparer,
} from '../microvm/rootfs';
import { CloudHypervisorApiClient } from './api-client';
import { readBoundedTail } from './diagnostics';
import { CloudHypervisorGuestChannel } from './guest-execution';
import { CloudHypervisorRuntimeState } from './manager-state';
import {
  collectManagerDiagnostics,
  collectManagerGuestOutputAudit,
  createEnclaveDebugCollector,
  publicDiagnosticEvidence,
} from './manager-diagnostics';
import {
  CloudHypervisorCgroup,
} from './launcher';
import {
  CLOUD_HYPERVISOR_GUEST_VSOCK_PORT,
  createCloudHypervisorRunPaths,
  type CloudHypervisorIdentity,
  type CloudHypervisorManagerDependencies,
  type CloudHypervisorManagerGuestConfig,
  type CloudHypervisorManagerNetworkConfig,
  type CloudHypervisorRunPaths,
} from './manager-types';
import { runCloudHypervisorPreflight } from './preflight';
import type {
  CloudHypervisorHostToolPaths,
  CloudHypervisorPreflightResult,
} from './preflight';
import { copySparseFileWithRsync } from './preflight';
import { verifyCloudHypervisorConfinement } from './confinement-verifier';
import { startCloudHypervisor } from './manager-start';
import { stopCloudHypervisor } from './manager-stop';
import { HostPreflightCleanupError, type HostPreflightReporter } from './host-preflight-progress';
import { VirtiofsdManager } from './virtiofsd';
import {
  DurableCloudHypervisorCleanupRegistry,
  type CloudHypervisorCleanupHandle,
} from './cleanup-registry';
import { CloudHypervisorVmmIdentityManager, type CloudHypervisorVmmIdentity } from './vmm-identity';
import { CloudHypervisorEmptyNetworkNamespace } from './network-namespace';
import {
  sealCloudHypervisorWorkloadProfile,
  snapshotCloudHypervisorWorkloadProfile,
  type CloudHypervisorWorkloadProfile,
} from './workload-profile';

export {
  CLOUD_HYPERVISOR_GUEST_VSOCK_PORT,
  createCloudHypervisorRunPaths,
} from './manager-types';
export type {
  CloudHypervisorManagerDependencies,
  CloudHypervisorManagerGuestConfig,
  CloudHypervisorManagerNetworkConfig,
  CloudHypervisorRunPaths,
} from './manager-types';
export type {
  CloudHypervisorWorkloadIdentity,
  CloudHypervisorWorkloadKind,
  CloudHypervisorWorkloadProfile,
} from './workload-profile';
export {
  buildSupervisorBootArgs,
  encodeVirtiofsBootArg,
} from './vm-config-builder';


const defaultDependencies: CloudHypervisorManagerDependencies = {
  preflight: runCloudHypervisorPreflight,
  launch: (command, args, options) => execa(command, args, options),
  mkdir: fs.mkdir,
  copyFile: fs.copyFile,
  copySparseFile: copySparseFileWithRsync,
  chmod: fs.chmod,
  chown: fs.chown,
  lstat: fs.lstat,
  realpath: fs.realpath,
  open: fs.open,
  writeFile: fs.writeFile,
  readFileTail: (filePath, maxBytes) => readBoundedTail(filePath, maxBytes),
  access: fs.access,
  rm: fs.rm,
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  createClient: (socketPath, timeoutMs) => new CloudHypervisorApiClient({ socketPath, timeoutMs }),
  reserveNetwork: reserveMicrovmNetworkPlan,
  createNetwork: (plan, tools, reservation, observer) => new MicrovmNetworkManager(
    plan,
    new LinuxNetworkCommands(undefined, tools),
    undefined,
    reservation,
    observer,
  ),
  createEmptyNetworkNamespace: (plan, tools, observer) =>
    new CloudHypervisorEmptyNetworkNamespace(
      plan,
      new LinuxNetworkCommands(undefined, tools),
      observer,
    ),
  cleanupRegistry: new DurableCloudHypervisorCleanupRegistry(),
  createRootfsPreparer: (config, tools, copyRootfs) => new MicrovmRootfsPreparer(config, {
    runTool: async (command, args) => {
      const tool = tools[command as keyof CloudHypervisorHostToolPaths] ?? command;
      const result = await execa(tool, [...args], {
        reject: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120_000,
      });
      if (result.exitCode === 0 || (command === 'e2fsck' && result.exitCode === 1)) return;
      throw new Error(`${tool} exited with code ${result.exitCode}: ${result.stderr.trim()}`);
    },
    copyRootfs,
  }),
  createVirtiofsdManager: (
    binaryPath, runDirectory, shareDirectory, identity, workspaceIdentity, cgroup, tools, cleanupRecord,
  ) => new VirtiofsdManager(
    binaryPath, runDirectory, shareDirectory, identity, workspaceIdentity, cgroup, tools, undefined,
    cleanupRecord,
  ),
  createVsockClient: (socketPath, guestPort, timeoutMs) => new MicrovmVsockClient({
    socketPath,
    guestPort,
    connectTimeoutMs: timeoutMs,
    readTimeoutMs: Math.max(timeoutMs, 30_000),
    writeTimeoutMs: timeoutMs,
  }),
  createCgroup: (cgroupPath, limits) => new CloudHypervisorCgroup(cgroupPath, limits),
  verifyConfinement: verifyCloudHypervisorConfinement,
  createVmmIdentity: (runId, tools, observer) =>
    new CloudHypervisorVmmIdentityManager(runId, tools, undefined, observer),
  resolveIdentity: resolveCloudHypervisorIdentity,
};

export function resolveCloudHypervisorManagerDependencies(
  overrides: Partial<CloudHypervisorManagerDependencies> = {},
): CloudHypervisorManagerDependencies {
  return { ...defaultDependencies, ...overrides };
}

/** @internal Exposed only for focused host-adapter tests. */
export const cloudHypervisorManagerTestHelpers = {
  defaultDependencies,
  resolveCloudHypervisorIdentity,
};

function resolveCloudHypervisorIdentity(): CloudHypervisorIdentity {
  if (!resolveOperatorIdentity()) {
    throw new Error(
      'Cloud Hypervisor requires a non-root target uid/gid; run through sudo from a non-root account',
    );
  }
  const uid = Number(getSafeHostUid());
  const gid = Number(getSafeHostGid());
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || uid < 1 || gid < 1) {
    throw new Error(
      'Cloud Hypervisor requires a non-root target uid/gid; run through sudo from a non-root account',
    );
  }
  return { uid, gid };
}

/**
 * Owns one Cloud Hypervisor process launched via the secure host launcher in
 * `./launcher.ts` (network-namespace join + privilege drop + Landlock) and
 * its partial-start cleanup.
 *
 * This class is an orchestration facade: VM boot configuration lives in
 * `./vm-config-builder.ts`, run-directory staging plus failure diagnostics in
 * `./diagnostics.ts`, and the guest vsock execution surface in
 * `./guest-execution.ts`.
 */
export class CloudHypervisorManager {
  paths: CloudHypervisorRunPaths;
  private readonly state = new CloudHypervisorRuntimeState();
  private readonly workloadProfile: CloudHypervisorWorkloadProfile;

  get guestIp(): string | undefined {
    return this.state.networkPlan?.guestIp;
  }

  get guestGatewayIp(): string | undefined {
    return this.state.networkPlan?.guestGatewayIp;
  }

  get guestPrefixLength(): number | undefined {
    return this.state.networkPlan?.guestPrefixLength;
  }

  get guestInterfaceName(): string | undefined {
    return this.state.networkPlan?.networkInterface.iface_id;
  }

  get networkNamespace(): string | undefined {
    return this.state.networkPlan?.namespaceName;
  }

  get vmmIdentity(): CloudHypervisorVmmIdentity | undefined {
    return this.state.allocatedVmmIdentity;
  }

  constructor(
    private readonly config: CloudHypervisorOptions,
    private readonly workDir: string,
    private readonly dependencies: CloudHypervisorManagerDependencies = defaultDependencies,
    runId?: string,
    profileOrNetworkConfig?: CloudHypervisorWorkloadProfile | CloudHypervisorManagerNetworkConfig,
    legacyGuestConfig?: CloudHypervisorManagerGuestConfig,
    private readonly verifiedArtifacts?: CloudHypervisorPreflightResult,
    private readonly allowTrustedEnclaveExecution = false,
    private readonly launchReport?: HostPreflightReporter,
    private readonly managerStartReport?: HostPreflightReporter,
  ) {
    const profile: CloudHypervisorWorkloadProfile = isWorkloadProfile(profileOrNetworkConfig)
      ? sealCloudHypervisorWorkloadProfile(profileOrNetworkConfig)
      : {
          kind: 'primary-agent',
          identity: { kind: 'primary-agent', ownerId: 'primary-agent' },
          artifact: 'primary',
          network: {
            mode: 'primary',
            ...(profileOrNetworkConfig ?? {
              infrastructureBridge: '',
              enableApiProxy: false,
            }),
          },
          ...(legacyGuestConfig
            ? { guest: { ...legacyGuestConfig, workspaceMount: '/workspace' } }
            : {}),
          rawOutput: 'capture',
        };
    this.workloadProfile = isWorkloadProfile(profileOrNetworkConfig)
      ? profile
      : snapshotCloudHypervisorWorkloadProfile(profile);
    if (profile.kind !== 'primary-agent' && profile.rawOutput === 'capture'
      && (!config.enclaveDebugPublic || !dependencies.enclaveDebugArtifactDirectory
      || !dependencies.enclaveDebugArtifactProtectedRoot
      || !allowTrustedEnclaveExecution)) {
      throw new Error('Raw enclave output requires host-authorized public fixture debug artifacts');
    }
    this.paths = (dependencies.createRunPaths ?? createCloudHypervisorRunPaths)(
      config.cloudHypervisorBinary,
      runId,
      this.workloadProfile.identity,
    );
  }

  adoptPreRegisteredCleanupRecord(cleanupRecord: CloudHypervisorCleanupHandle): void {
    if (this.state.cleanupRecord) {
      throw new Error('Cloud Hypervisor cleanup record is already registered');
    }
    this.state.cleanupRecord = cleanupRecord;
    this.state.artifactSnapshotCaptured = true;
  }

  async start(): Promise<CloudHypervisorApiClient> {
    return startCloudHypervisor({
      config: this.config,
      workDir: this.workDir,
      dependencies: this.dependencies,
      paths: this.paths,
      workloadProfile: this.workloadProfile,
      allowTrustedEnclaveExecution: this.allowTrustedEnclaveExecution,
      verifiedArtifacts: this.verifiedArtifacts,
      launchReport: this.launchReport,
      managerStartReport: this.managerStartReport,
      state: this.state,
      stop: () => this.stop(),
    });
  }

  async startInstance(): Promise<void> {
    const client = this.state.client;
    if (!client) throw new Error('Cloud Hypervisor API is not configured');
    if (this.launchReport) await this.launchReport.check('vm-boot', () => client.vmBoot());
    else await client.vmBoot();
    this.state.instanceStarted = true;
    if (this.workloadProfile.kind === 'server-enclave' || this.workloadProfile.kind === 'browser-enclave') {
      if (!this.state.vmmIdentity) {
        throw new Error(`Cloud Hypervisor ${this.workloadProfile.identity.ownerId} identity is missing`);
      }
      await this.state.vmmIdentity.validateOwnedPaths([this.paths.vsockSocketPath]);
      return;
    }
    const guestConfig = this.workloadProfile.guest;
    if (guestConfig) {
      const identity = this.state.vmmIdentity;
      if (!identity) {
        throw new Error('Cloud Hypervisor VMM identity is not configured');
      }
      const connect = async (): Promise<CloudHypervisorGuestChannel> => {
        await identity.validateOwnedPaths([this.paths.vsockSocketPath]);
        return CloudHypervisorGuestChannel.connect(
          this.dependencies,
          this.paths.vsockSocketPath,
          guestConfig.vsockPort ?? CLOUD_HYPERVISOR_GUEST_VSOCK_PORT,
          this.config.apiTimeoutMs,
          (progress) => { this.state.guestConnection = progress; },
        );
      };
      this.state.guest = this.launchReport
        ? await this.launchReport.check('guest-connect', connect) : await connect();
    }
  }

  async execute(
    request: GuestExecutionRequest,
  ): Promise<GuestExecutionResult> {
    if (!this.state.guest) {
      throw new Error('Cloud Hypervisor guest supervisor is not ready');
    }
    const forwardedRequest = { ...request };
    delete forwardedRequest.rawStdout;
    delete forwardedRequest.rawStderr;
    delete forwardedRequest.auditOutput;
    return this.state.guest.execute({
      ...forwardedRequest,
      ...(this.workloadProfile.rawOutput === 'capture' && request.auditOutput !== false
        ? {
            rawStdout: this.state.guestStdoutAudit,
            rawStderr: this.state.guestStderrAudit,
          }
        : {}),
    });
  }

  cancel(reason = 'host cancellation', requestId?: string): Promise<void> {
    if (!this.state.guest) {
      return Promise.reject(new Error('Cloud Hypervisor guest supervisor is not ready'));
    }
    return this.state.guest.cancel(reason, requestId);
  }

  writeStdin(data: Buffer, requestId?: string): Promise<void> {
    if (!this.state.guest) {
      return Promise.reject(new Error('Cloud Hypervisor guest supervisor is not ready'));
    }
    return this.state.guest.writeStdin(data, requestId);
  }

  endStdin(requestId?: string): Promise<void> {
    if (!this.state.guest) {
      return Promise.reject(new Error('Cloud Hypervisor guest supervisor is not ready'));
    }
    return this.state.guest.endStdin(requestId);
  }

  resize(columns: number, rows: number, requestId?: string): Promise<void> {
    if (!this.state.guest) {
      return Promise.reject(new Error('Cloud Hypervisor guest supervisor is not ready'));
    }
    return this.state.guest.resize(columns, rows, requestId);
  }

  async stop(options: { preserve?: boolean; beforeCleanup?: () => Promise<void> } = {}): Promise<void> {
    const collectDebug = createEnclaveDebugCollector(
      this.state, this.dependencies, this.workloadProfile, (directory) => this.collectDiagnostics(directory),
    );
    try {
      await stopCloudHypervisor({
        dependencies: this.dependencies,
        paths: this.paths,
        state: this.state,
        deferCleanupRecordCompletion: Boolean(
          this.verifiedArtifacts?.artifactSnapshotDirectory,
        ),
        preserve: options.preserve,
        preserveSourcesOnBeforeCleanupFailure: Boolean(collectDebug),
        beforeCleanup: collectDebug ? async () => {
          await collectDebug();
          await options.beforeCleanup?.();
        } : options.beforeCleanup,
      });
    } catch (error) {
      // A failed termination can stop cleanup before its evidence hook.
      try {
        await collectDebug?.();
      } catch (evidenceError) {
        throw new HostPreflightCleanupError(error, evidenceError);
      }
      throw error;
    }
  }

  async completeCleanupRecord(): Promise<void> {
    if (!this.state.cleanupRecordReady) return;
    await this.state.cleanupRecord?.complete();
    this.state.cleanupRecord = undefined;
    this.state.cleanupRecordReady = false;
  }

  async collectDiagnostics(directory: string): Promise<void> {
    await collectManagerDiagnostics(
      directory, this.state, this.config, this.dependencies, this.paths, this.workloadProfile,
    );
  }

  publicDiagnosticEvidence(): { vmCountersAvailable: boolean } {
    return publicDiagnosticEvidence(this.state);
  }

  async collectGuestOutputAudit(directory: string): Promise<void> {
    await collectManagerGuestOutputAudit(directory, this.state, this.dependencies, this.workloadProfile);
  }
}

function isWorkloadProfile(
  value: CloudHypervisorWorkloadProfile | CloudHypervisorManagerNetworkConfig | undefined,
): value is CloudHypervisorWorkloadProfile {
  return value !== undefined && 'kind' in value;
}
