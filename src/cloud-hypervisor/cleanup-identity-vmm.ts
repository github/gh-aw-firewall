import type { CleanupRecord } from './cleanup-identity';
import { parseDeviceAcl, type CloudHypervisorDevicePath } from './device-acl';

const ACL_PATHS: ReadonlySet<string> = new Set<CloudHypervisorDevicePath>(['/dev/kvm', '/dev/net/tun']);

function isAclPath(device: string): device is CloudHypervisorDevicePath {
  return ACL_PATHS.has(device);
}

function validAclPaths(paths: CloudHypervisorDevicePath[]): boolean {
  return Array.isArray(paths) &&
    paths.every(isAclPath) &&
    new Set(paths).size === paths.length;
}

function validAclMap(
  entries: unknown,
  paths: CloudHypervisorDevicePath[] | undefined,
  validEntry: (values: unknown[], device: CloudHypervisorDevicePath) => boolean,
): boolean {
  if (entries === undefined) return true;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return false;
  return Object.entries(entries).every(([device, values]) =>
    isAclPath(device) && paths?.includes(device) &&
    Array.isArray(values) && validEntry(values, device));
}

function validBaseline(baseline: unknown[]): boolean {
  try {
    return parseDeviceAcl(baseline.join('\n')).length === baseline.length;
  } catch {
    return false;
  }
}

function positiveId(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validTemporaryUids(uids: unknown[], baseline: string[] | undefined): boolean {
  return uids.every(positiveId) &&
    new Set(uids).size === uids.length &&
    uids.every((uid) => baseline?.includes(`user:${uid}:rw-`));
}

export function validateVmmIdentityRecord(record: CleanupRecord): void {
  const identity = record.vmmIdentity;
  if (!identity) return;
  const { aclPaths, accessedAclPaths, aclBaselines, accessedAclBaselines } = identity;
  if (
    !/^awfvmm-[a-f0-9]{20}$/.test(identity.name) ||
    (identity.state !== 'pending' && identity.state !== 'live') ||
    !validAclPaths(aclPaths) ||
    (accessedAclPaths !== undefined && (
      !validAclPaths(accessedAclPaths) ||
      !aclPaths.every((device) => accessedAclPaths.includes(device))
    )) ||
    !validAclMap(aclBaselines, aclPaths, validBaseline) ||
    !validAclMap(identity.aclTemporaryUids, aclPaths, (uids, device) =>
      validTemporaryUids(uids, aclBaselines?.[device])) ||
    !validAclMap(accessedAclBaselines, accessedAclPaths, validBaseline) ||
    !validAclMap(identity.accessedAclTemporaryUids, accessedAclPaths, (uids, device) => {
      const baseline = accessedAclBaselines?.[device];
      return baseline !== undefined && validTemporaryUids(uids, baseline);
    }) ||
    (identity.state === 'live' && (!positiveId(identity.uid) || !positiveId(identity.gid)))
  ) throw new Error('cleanup VMM identity is malformed');
}
