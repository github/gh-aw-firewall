import type { EnclaveAgentEngine, EnclaveAgentProfile } from '../types/enclave-options';
import type { MicrovmControlPeer } from '../microvm/network';
import type {
  CloudHypervisorManagerGuestConfig,
  CloudHypervisorEnclaveResourceProfile,
  CloudHypervisorWorkloadIdentity,
} from './manager-types';
import type { CloudHypervisorEnclaveExportPlan } from './enclave-export-plan';

export interface CloudHypervisorPrimaryNetworkProfile {
  readonly mode: 'primary';
  readonly infrastructureBridge: string;
  readonly enableApiProxy: boolean;
  readonly apiProxyIp?: string;
  readonly controlPeer?: MicrovmControlPeer;
  readonly controlPeers?: readonly MicrovmControlPeer[];
  readonly hostAliases?: Readonly<Record<string, string>>;
}

export interface CloudHypervisorNoNetworkProfile {
  readonly mode: 'none';
}

export interface CloudHypervisorEnclaveAgentNetworkProfile {
  readonly mode: 'enclave-agent';
  readonly apiProxy: {
    readonly ip: string;
    readonly engine: EnclaveAgentEngine;
    readonly profile: EnclaveAgentProfile;
  };
  readonly githubDataPlane?: {
    readonly ip: string;
    readonly port: number;
  };
}

interface CloudHypervisorWorkloadProfileBase {
  readonly identity: CloudHypervisorWorkloadIdentity;
  readonly rawOutput: 'capture' | 'discard';
}

export interface CloudHypervisorPrimaryAgentProfile extends CloudHypervisorWorkloadProfileBase {
  readonly kind: 'primary-agent';
  readonly identity: CloudHypervisorWorkloadIdentity & {
    readonly kind: 'primary-agent';
    readonly invocationId?: never;
  };
  readonly artifact: 'primary';
  readonly network: CloudHypervisorPrimaryNetworkProfile;
  readonly exportPlan?: never;
  readonly guest?: CloudHypervisorManagerGuestConfig;
  readonly rawOutput: 'capture';
}

export interface CloudHypervisorScriptEnclaveProfile extends CloudHypervisorWorkloadProfileBase {
  readonly kind: 'script-enclave';
  readonly identity: CloudHypervisorWorkloadIdentity & {
    readonly kind: 'script-enclave';
    readonly invocationId: string;
  };
  readonly artifact: 'enclave';
  readonly network: CloudHypervisorNoNetworkProfile;
  readonly exportPlan: CloudHypervisorEnclaveExportPlan;
  readonly guest: CloudHypervisorManagerGuestConfig;
  readonly resources: CloudHypervisorEnclaveResourceProfile;
  readonly rawOutput: 'capture' | 'discard';
  readonly publicFixtureDebug?: true;
}

export interface CloudHypervisorAgentEnclaveProfile extends CloudHypervisorWorkloadProfileBase {
  readonly kind: 'agent-enclave';
  readonly identity: CloudHypervisorWorkloadIdentity & {
    readonly kind: 'agent-enclave';
    readonly invocationId: string;
  };
  readonly artifact: 'enclave';
  readonly network: CloudHypervisorEnclaveAgentNetworkProfile;
  readonly exportPlan: CloudHypervisorEnclaveExportPlan;
  readonly guest: CloudHypervisorManagerGuestConfig;
  readonly resources: CloudHypervisorEnclaveResourceProfile;
  readonly rawOutput: 'capture' | 'discard';
  readonly publicFixtureDebug?: true;
}

export interface CloudHypervisorServerProfile extends CloudHypervisorWorkloadProfileBase {
  readonly kind: 'server-enclave';
  readonly identity: { kind: 'server-enclave'; ownerId: 'server'; invocationId: string };
  readonly artifact: 'primary';
  readonly network: CloudHypervisorNoNetworkProfile;
  readonly guest?: never;
  readonly exportPlan?: never;
  readonly rawOutput: 'discard';
  readonly cpuQuotaMilli: number;
}

export interface CloudHypervisorBrowserProfile extends CloudHypervisorWorkloadProfileBase {
  readonly kind: 'browser-enclave';
  readonly identity: { kind: 'browser-enclave'; ownerId: 'browser'; invocationId: string };
  readonly artifact: 'primary';
  readonly network: CloudHypervisorNoNetworkProfile;
  readonly guest?: never;
  readonly exportPlan?: never;
  readonly rawOutput: 'discard';
  readonly cpuQuotaMilli: number;
}

export type CloudHypervisorWorkloadProfile =
  | CloudHypervisorServerProfile
  | CloudHypervisorBrowserProfile
  | CloudHypervisorPrimaryAgentProfile
  | CloudHypervisorScriptEnclaveProfile
  | CloudHypervisorAgentEnclaveProfile;

export type CloudHypervisorLaunchableWorkloadProfile =
  | CloudHypervisorPrimaryAgentProfile
  | CloudHypervisorScriptEnclaveProfile;
