import {
  type EnclaveAgentEngine,
  type EnclaveAgentProfile,
} from '../types/enclave-options';
import {
  ENCLAVE_RESOURCE_POLICIES,
  createEnclaveExecutionIdentity,
} from '../enclave/execution-policy';
import type { CloudHypervisorManagerGuestConfig } from './manager-types';
import {
  validateCloudHypervisorEnclaveExportPlan,
  type CloudHypervisorEnclaveExportPlan,
} from './enclave-export-plan';
import type {
  CloudHypervisorPrimaryNetworkProfile,
  CloudHypervisorEnclaveAgentNetworkProfile,
  CloudHypervisorPrimaryAgentProfile,
  CloudHypervisorScriptEnclaveProfile,
  CloudHypervisorAgentEnclaveProfile,
  CloudHypervisorWorkloadProfile,
} from './workload-profile-types';
import { assertClosedObject, assertSafeIdentity } from './workload-profile-validation-utils';
import { validateGuest } from './workload-profile-validate-guest';
import { validatePrimaryAgent, validateScriptEnclave, validateAgentEnclave } from './workload-profile-validate-kind';

export type {
  CloudHypervisorPrimaryNetworkProfile,
  CloudHypervisorNoNetworkProfile,
  CloudHypervisorEnclaveAgentNetworkProfile,
  CloudHypervisorPrimaryAgentProfile,
  CloudHypervisorScriptEnclaveProfile,
  CloudHypervisorAgentEnclaveProfile,
  CloudHypervisorWorkloadProfile,
  CloudHypervisorLaunchableWorkloadProfile,
} from './workload-profile-types';
export type {
  CloudHypervisorWorkloadIdentity,
  CloudHypervisorWorkloadKind,
} from './manager-types';

export const CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES = ENCLAVE_RESOURCE_POLICIES;

export const CLOUD_HYPERVISOR_ENCLAVE_ENTRYPOINTS = Object.freeze({
  script: '/usr/local/bin/run-enclave-script',
  agent: '/usr/local/bin/run-enclave-agent',
} as const);

export function createPrimaryAgentCloudHypervisorProfile(options: {
  readonly network: Omit<CloudHypervisorPrimaryNetworkProfile, 'mode'>;
  readonly guest?: CloudHypervisorManagerGuestConfig;
}): CloudHypervisorPrimaryAgentProfile {
  return sealCloudHypervisorWorkloadProfile({
    kind: 'primary-agent',
    identity: { kind: 'primary-agent', ownerId: 'primary-agent' },
    artifact: 'primary',
    network: { mode: 'primary', ...options.network },
    ...(options.guest ? { guest: options.guest } : {}),
    rawOutput: 'capture',
  }) as CloudHypervisorPrimaryAgentProfile;
}

// Enclave supervisors drop CAP_NET_BIND_SERVICE before opening their listener.
export const CLOUD_HYPERVISOR_ENCLAVE_VSOCK_PORT = 1024;

export function createScriptEnclaveCloudHypervisorProfile(options: {
  readonly publicFixtureDebug?: true;
  readonly enclaveId: string;
  readonly invocationId: string;
  readonly guest: Omit<CloudHypervisorManagerGuestConfig, 'exports' | 'workspaceMount'>;
  readonly exportPlan: CloudHypervisorEnclaveExportPlan;
}): CloudHypervisorScriptEnclaveProfile {
  return sealCloudHypervisorWorkloadProfile({
    kind: 'script-enclave',
    identity: createEnclaveExecutionIdentity('script', options.enclaveId, options.invocationId, 'Cloud Hypervisor'),
    artifact: 'enclave',
    network: { mode: 'none' },
    exportPlan: options.exportPlan,
    resources: CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES.script,
    guest: {
      ...options.guest,
      identity: options.guest.identity ?? {
        uid: CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES.script.uid,
        gid: CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES.script.gid,
      },
      vsockPort: options.guest.vsockPort ?? CLOUD_HYPERVISOR_ENCLAVE_VSOCK_PORT,
      enclaveResources: CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES.script,
      exports: validateCloudHypervisorEnclaveExportPlan(options.exportPlan, 'script', {
        entryId: options.enclaveId,
        invocationId: options.invocationId,
      }),
      workspaceMount: null,
    },
    rawOutput: options.publicFixtureDebug ? 'capture' : 'discard',
    ...(options.publicFixtureDebug ? { publicFixtureDebug: true as const } : {}),
  }) as CloudHypervisorScriptEnclaveProfile;
}

export function createAgentEnclaveCloudHypervisorProfile(options: {
  readonly publicFixtureDebug?: true;
  readonly enclaveId: string;
  readonly invocationId: string;
  readonly guest: Omit<CloudHypervisorManagerGuestConfig, 'exports' | 'workspaceMount'>;
  readonly exportPlan: CloudHypervisorEnclaveExportPlan;
  readonly apiProxy: {
    readonly ip: string;
    readonly engine: EnclaveAgentEngine;
    readonly profile: EnclaveAgentProfile;
  };
  readonly githubDataPlane?: CloudHypervisorEnclaveAgentNetworkProfile['githubDataPlane'];
}): CloudHypervisorAgentEnclaveProfile {
  return sealCloudHypervisorWorkloadProfile({
    kind: 'agent-enclave',
    identity: createEnclaveExecutionIdentity('agent', options.enclaveId, options.invocationId, 'Cloud Hypervisor'),
    artifact: 'enclave',
    network: {
      mode: 'enclave-agent',
      apiProxy: options.apiProxy,
      ...(options.githubDataPlane ? { githubDataPlane: options.githubDataPlane } : {}),
    },
    exportPlan: options.exportPlan,
    resources: CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES.agent,
    guest: {
      ...options.guest,
      identity: options.guest.identity ?? {
        uid: CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES.agent.uid,
        gid: CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES.agent.gid,
      },
      vsockPort: options.guest.vsockPort ?? CLOUD_HYPERVISOR_ENCLAVE_VSOCK_PORT,
      enclaveResources: CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES.agent,
      exports: validateCloudHypervisorEnclaveExportPlan(options.exportPlan, 'agent', {
        entryId: options.enclaveId,
        invocationId: options.invocationId,
      }),
      workspaceMount: null,
    },
    rawOutput: options.publicFixtureDebug ? 'capture' : 'discard',
    ...(options.publicFixtureDebug ? { publicFixtureDebug: true as const } : {}),
  }) as CloudHypervisorAgentEnclaveProfile;
}

export function validateCloudHypervisorWorkloadProfile(
  profile: CloudHypervisorWorkloadProfile,
): CloudHypervisorWorkloadProfile {
  if (!profile || typeof profile !== 'object') {
    throw new Error('Cloud Hypervisor workload profile is required');
  }
  if (profile.kind === 'server-enclave' || profile.kind === 'browser-enclave') {
    const expectedOwner = profile.kind === 'server-enclave' ? 'server' : 'browser';
    assertClosedObject(profile, ['kind', 'identity', 'artifact', 'network', 'rawOutput', 'cpuQuotaMilli'], `${expectedOwner} profile`);
    assertClosedObject(profile.identity, ['kind', 'ownerId', 'invocationId'], `${expectedOwner} identity`);
    assertClosedObject(profile.network, ['mode'], `${expectedOwner} network`);
    assertSafeIdentity(profile.identity.invocationId, 'invocation');
    if (profile.identity.kind !== profile.kind || profile.identity.ownerId !== expectedOwner
      || profile.artifact !== 'primary' || profile.network.mode !== 'none'
      || profile.rawOutput !== 'discard' || !Number.isSafeInteger(profile.cpuQuotaMilli)
      || profile.cpuQuotaMilli < 1) {
      throw new Error(`Invalid Cloud Hypervisor ${expectedOwner} profile`);
    }
    return profile;
  }
  if (
    profile.kind !== profile.identity?.kind ||
    profile.artifact !== (profile.kind === 'primary-agent' ? 'primary' : 'enclave')
  ) {
    throw new Error('Cloud Hypervisor workload profile identity and artifact must match its kind');
  }
  const allowedProfileKeys = [
    'kind',
    'identity',
    'artifact',
    'network',
    'guest',
    'exportPlan',
    'rawOutput',
  ];
  if (profile.kind !== 'primary-agent') {
    allowedProfileKeys.push('resources', 'publicFixtureDebug');
    if (profile.publicFixtureDebug !== undefined && profile.publicFixtureDebug !== true) {
      throw new Error('Invalid Cloud Hypervisor public fixture debug authorization');
    }
  }
  assertClosedObject(profile, allowedProfileKeys, 'workload profile');
  assertClosedObject(profile.identity, ['kind', 'ownerId', 'invocationId'], 'workload identity');
  assertSafeIdentity(profile.identity.ownerId, 'owner');

  switch (profile.kind) {
    case 'primary-agent':
      validatePrimaryAgent(profile);
      break;
    case 'script-enclave':
      validateScriptEnclave(profile);
      break;
    case 'agent-enclave':
      validateAgentEnclave(profile);
      break;
    default:
      throw new Error(`Unsupported Cloud Hypervisor workload profile: ${String(profile)}`);
  }
  validateGuest(profile);
  return profile;
}

export function sealCloudHypervisorWorkloadProfile(
  profile: CloudHypervisorWorkloadProfile,
): CloudHypervisorWorkloadProfile {
  const snapshot = snapshotCloudHypervisorWorkloadProfile(profile);
  validateCloudHypervisorWorkloadProfile(snapshot);
  return snapshot;
}

export function snapshotCloudHypervisorWorkloadProfile(
  profile: CloudHypervisorWorkloadProfile,
): CloudHypervisorWorkloadProfile {
  return deepFreeze(structuredClone(profile));
}

export function assertCloudHypervisorWorkloadLaunchable(
  profile: CloudHypervisorWorkloadProfile,
  allowTrustedEnclaveExecution = false,
): void {
  validateCloudHypervisorWorkloadProfile(profile);
  if (profile.kind !== 'primary-agent' && !allowTrustedEnclaveExecution) {
    throw new Error(
      `Cloud Hypervisor ${profile.kind} execution is not implemented; refusing to fall back to another runtime`,
    );
  }
  if (profile.kind === 'primary-agent' && allowTrustedEnclaveExecution) {
    throw new Error('Trusted enclave execution authorization cannot launch a primary-agent profile');
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
