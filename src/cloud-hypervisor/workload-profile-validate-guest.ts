import * as path from 'path';
import { sameEnclaveResourcePolicy as sameResourceProfile } from '../enclave/execution-policy';
import { validateCloudHypervisorExports } from './exports';
import { validateCloudHypervisorEnclaveExportPlan } from './enclave-export-plan';
import { hasReadOnlyWorkspaceMountPlan } from './filesystem-write-enforcement';
import type { CloudHypervisorWorkloadProfile } from './workload-profile-types';
import { assertClosedObject } from './workload-profile-validation-utils';

export function validateGuest(profile: CloudHypervisorWorkloadProfile): void {
  if (profile.kind === 'primary-agent' && profile.guest === undefined) return;
  if (!profile.guest || typeof profile.guest !== 'object') {
    throw new Error(`Cloud Hypervisor ${profile.kind} guest configuration is required`);
  }
  assertClosedObject(profile.guest, [
    'exports',
    'mountEnforcement',
    'supervisorBinaryPath',
    'supervisorSha256',
    'vsockPort',
    'identity',
    'workspaceMount',
    'enclaveResources',
  ], `${profile.kind} guest configuration`);
  if (profile.kind === 'primary-agent' && profile.guest.enclaveResources !== undefined) {
    throw new Error('Cloud Hypervisor primary-agent cannot declare enclave resource limits');
  }
  if (
    !path.isAbsolute(profile.guest.supervisorBinaryPath) ||
    !/^[a-f0-9]{64}$/.test(profile.guest.supervisorSha256)
  ) {
    throw new Error(`Cloud Hypervisor ${profile.kind} supervisor configuration is incomplete`);
  }
  const workspaceMount = profile.guest.workspaceMount;
  if (profile.kind === 'primary-agent' && workspaceMount !== '/workspace') {
    throw new Error('Cloud Hypervisor primary-agent workspace mount must be /workspace');
  }
  if (
    profile.kind !== 'primary-agent' &&
    (workspaceMount !== null || profile.guest.exports.some((entry) => (
      entry.tag === 'workspace' || entry.target === '/workspace' || entry.target.startsWith('/workspace/')
    )))
  ) {
    throw new Error(`Cloud Hypervisor ${profile.kind} must not declare a primary workspace mount`);
  }
  if (profile.kind !== 'primary-agent') {
    if (!sameResourceProfile(profile.guest.enclaveResources, profile.resources)) {
      throw new Error(`Cloud Hypervisor ${profile.kind} guest resource profile is missing or inconsistent`);
    }
    if (
      profile.guest.identity?.uid !== profile.resources.uid ||
      profile.guest.identity.gid !== profile.resources.gid
    ) {
      throw new Error(`Cloud Hypervisor ${profile.kind} guest identity must match its fixed resource profile`);
    }
    if (profile.guest.mountEnforcement !== undefined) {
      throw new Error(`Cloud Hypervisor ${profile.kind} must use its closed export access modes`);
    }

    if (profile.guest.vsockPort === undefined || profile.guest.vsockPort < 1024) {
      throw new Error(`Cloud Hypervisor ${profile.kind} requires an unprivileged vsock port (1024-65535)`);
    }
    const role = profile.kind === 'script-enclave' ? 'script' : 'agent';
    const plannedExports = validateCloudHypervisorEnclaveExportPlan(profile.exportPlan, role, {
      entryId: profile.identity.ownerId,
      invocationId: profile.identity.invocationId!,
    });
    if (
      profile.guest.exports.length !== plannedExports.length ||
      plannedExports.some((entry) => !profile.guest.exports.some((actual) => (
        actual.tag === entry.tag &&
        actual.source === entry.source &&
        actual.target === entry.target &&
        actual.mode === entry.mode
      )))
    ) {
      throw new Error(`Cloud Hypervisor ${profile.kind} guest exports do not match its trusted export plan`);
    }
  }
  if (
    profile.guest.vsockPort !== undefined &&
    (
      !Number.isInteger(profile.guest.vsockPort) ||
      profile.guest.vsockPort < 1 ||
      profile.guest.vsockPort > 65_535
    )
  ) {
    throw new Error(`Cloud Hypervisor ${profile.kind} vsock port must be in 1-65535`);
  }
  if (profile.guest.identity) {
    assertClosedObject(profile.guest.identity, ['uid', 'gid'], 'guest identity');
    if (
      !Number.isSafeInteger(profile.guest.identity.uid) ||
      profile.guest.identity.uid < 1 ||
      !Number.isSafeInteger(profile.guest.identity.gid) ||
      profile.guest.identity.gid < 1
    ) throw new Error(`Cloud Hypervisor ${profile.kind} guest identity must be non-root`);
  }
  validateCloudHypervisorExports(profile.guest.exports, {
    allowReadOnlyWorkspace: hasReadOnlyWorkspaceMountPlan(profile.guest.mountEnforcement),
    requireWorkspace: workspaceMount !== null,
    ...(profile.kind !== 'primary-agent' ? { maxExports: 6 } : {}),
  });
}
