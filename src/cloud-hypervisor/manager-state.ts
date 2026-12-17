import type { ExecaChildProcess } from 'execa';
import type { MicrovmNetworkLifecycle, MicrovmNetworkPlan } from '../microvm/network';
import type { MicrovmRootfsPreparer } from '../microvm/rootfs';
import type { CloudHypervisorApiClient, CloudHypervisorVmCounters, CloudHypervisorVmInfo } from './api-client';
import type { CloudHypervisorCleanupHandle } from './cleanup-registry';
import type { CloudHypervisorConfinementEvidence } from './confinement-verifier';
import { BoundedOutputCapture } from './diagnostics';
import type { CloudHypervisorGuestChannel, GuestConnectionDiagnostics } from './guest-execution';
import type { CloudHypervisorCgroup } from './launcher';
import { CLOUD_HYPERVISOR_CAPTURE_LIMIT_BYTES } from './manager-types';
import type { CloudHypervisorNetworkLifecycle } from './network-namespace';
import type { VirtiofsdDevice, VirtiofsdManager } from './virtiofsd';
import type { CloudHypervisorVmmIdentity, CloudHypervisorVmmIdentityManager } from './vmm-identity';

export class CloudHypervisorRuntimeState {
  process?: ExecaChildProcess<string>;
  client?: CloudHypervisorApiClient;
  network?: MicrovmNetworkLifecycle | CloudHypervisorNetworkLifecycle;
  networkPlan?: MicrovmNetworkPlan;
  rootfsPreparer?: MicrovmRootfsPreparer;
  virtiofsd?: VirtiofsdManager;
  fsDevices: VirtiofsdDevice[] = [];
  guest?: CloudHypervisorGuestChannel;
  guestConnection?: GuestConnectionDiagnostics;
  cgroup?: CloudHypervisorCgroup;
  cleanupRecord?: CloudHypervisorCleanupHandle;
  cleanupRecordReady = false;
  artifactSnapshotCaptured = false;
  vmmIdentity?: CloudHypervisorVmmIdentityManager;
  allocatedVmmIdentity?: CloudHypervisorVmmIdentity;
  confinementEvidence?: CloudHypervisorConfinementEvidence;
  instanceStarted = false;
  // Capture before shutdown, while the API socket can still answer.
  lastVmInfo?: CloudHypervisorVmInfo;
  lastVmCounters?: CloudHypervisorVmCounters;
  readonly stdoutCapture = new BoundedOutputCapture(CLOUD_HYPERVISOR_CAPTURE_LIMIT_BYTES);
  readonly stderrCapture = new BoundedOutputCapture(CLOUD_HYPERVISOR_CAPTURE_LIMIT_BYTES);
  readonly guestStdoutCapture = new BoundedOutputCapture(CLOUD_HYPERVISOR_CAPTURE_LIMIT_BYTES);
  readonly guestStderrCapture = new BoundedOutputCapture(CLOUD_HYPERVISOR_CAPTURE_LIMIT_BYTES);
  readonly guestStdoutAudit = this.guestStdoutCapture.writable();
  readonly guestStderrAudit = this.guestStderrCapture.writable();
  enclaveDebugDiagnosticsCollected = false;
  enclaveDebugDiagnosticsPromise?: Promise<void>;
}
