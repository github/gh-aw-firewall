import {
  ENCLAVE_RESOURCE_POLICIES,
  sameEnclaveResourcePolicy as sameResourceProfile,
} from '../enclave/execution-policy';
import type {
  CloudHypervisorPrimaryAgentProfile,
  CloudHypervisorScriptEnclaveProfile,
  CloudHypervisorAgentEnclaveProfile,
} from './workload-profile-types';
import { assertClosedObject, assertSafeIdentity } from './workload-profile-validation-utils';
import { validateAgentEnclaveNetwork, validatePrimaryNetwork } from './workload-profile-validate-network';

export function validatePrimaryAgent(profile: CloudHypervisorPrimaryAgentProfile): void {
  if (
    profile.identity.ownerId !== 'primary-agent' ||
    profile.identity.invocationId !== undefined ||
    profile.network.mode !== 'primary' ||
    profile.rawOutput !== 'capture' ||
    profile.exportPlan !== undefined ||
    (profile.guest?.enclaveResources !== undefined)
  ) {
    throw new Error('Contradictory Cloud Hypervisor primary-agent workload profile');
  }
  validatePrimaryNetwork(profile.network);
}

export function validateScriptEnclave(profile: CloudHypervisorScriptEnclaveProfile): void {
  if (
    !profile.identity.invocationId ||
    profile.network.mode !== 'none' ||
    profile.rawOutput !== (profile.publicFixtureDebug === true ? 'capture' : 'discard') ||
    !sameResourceProfile(profile.resources, ENCLAVE_RESOURCE_POLICIES.script)
  ) {
    throw new Error('Contradictory Cloud Hypervisor script-enclave workload profile');
  }
  assertSafeIdentity(profile.identity.invocationId, 'invocation');
  assertClosedObject(profile.network, ['mode'], 'script-enclave network profile');
}

export function validateAgentEnclave(profile: CloudHypervisorAgentEnclaveProfile): void {
  if (
    !profile.identity.invocationId ||
    profile.network.mode !== 'enclave-agent' ||
    profile.rawOutput !== (profile.publicFixtureDebug === true ? 'capture' : 'discard') ||
    !sameResourceProfile(profile.resources, ENCLAVE_RESOURCE_POLICIES.agent)
  ) {
    throw new Error('Contradictory Cloud Hypervisor agent-enclave workload profile');
  }
  assertSafeIdentity(profile.identity.invocationId, 'invocation');
  validateAgentEnclaveNetwork(profile.network);
}
