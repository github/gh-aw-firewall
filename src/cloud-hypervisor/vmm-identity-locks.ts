import {
  reclaimStaleDirectoryLock,
  removeOwnedDirectoryLock,
  withDirectoryLock,
} from '../microvm/directory-lock';
import { formatError, parsePositiveInteger } from '../microvm/identity-utils';
import { resolveAndValidateVmmAccount } from '../vmm-account-validation';
import {
  composeDeviceAcl,
  describeDeviceAclShape,
  deviceAclArgument,
  namedUserAclUid,
  parseDeviceAcl,
  sameDeviceAcl,
  type CloudHypervisorDevicePath,
} from './device-acl';
import type {
  CloudHypervisorVmmIdentity,
  CloudHypervisorVmmIdentityDependencies,
  CloudHypervisorVmmIdentityObserver,
  CloudHypervisorVmmIdentityToolPaths,
} from './vmm-identity';

const ACCOUNT_LOCK_DIRECTORY = '/run/awf-cloud-hypervisor/.account-lock';
const DEVICE_ACL_LOCK_DIRECTORY = '/run/awf-cloud-hypervisor/.device-acl-lock';
const ACCOUNT_LOCK_RETRY_MS = 25;
const ACCOUNT_LOCK_TIMEOUT_MS = 10_000;
const DEVICE_ACL_LOCK_TIMEOUT_MS = 60_000;
const VMM_DEVICE_PATHS = ['/dev/kvm', '/dev/net/tun'] as const;

export class CloudHypervisorVmmIdentityLocks {
  private readonly accessedAclPaths = new Set<CloudHypervisorDevicePath>();
  private readonly accessedAclBaselines = new Map<CloudHypervisorDevicePath, string[]>();
  private readonly accessedAclTemporaryUids = new Map<CloudHypervisorDevicePath, number[]>();
  private readonly aclPaths = new Set<string>();
  private readonly aclBaselines = new Map<CloudHypervisorDevicePath, string[]>();
  private readonly aclTemporaryUids = new Map<CloudHypervisorDevicePath, number[]>();

  constructor(
    private readonly tools: CloudHypervisorVmmIdentityToolPaths,
    private readonly dependencies: CloudHypervisorVmmIdentityDependencies,
    private readonly observer?: CloudHypervisorVmmIdentityObserver,
  ) {}

  async grantDeviceAccessLocked(
    identity: CloudHypervisorVmmIdentity,
    includeTun: boolean,
  ): Promise<void> {
    for (const devicePath of includeTun ? VMM_DEVICE_PATHS : VMM_DEVICE_PATHS.slice(0, 1)) {
      const before = await this.dependencies.run(this.tools.getfacl, [
        '--absolute-names', '--numeric', devicePath,
      ]);
      const baseline = parseDeviceAcl(before.stdout);
      const temporaryUids = await resolveTemporaryVmmAclUids(
        baseline,
        this.tools,
        this.dependencies.run,
      );
      await this.observer?.prepareAcl(devicePath, baseline, temporaryUids);
      if (!this.accessedAclBaselines.has(devicePath)) {
        this.accessedAclBaselines.set(devicePath, baseline);
        this.accessedAclTemporaryUids.set(devicePath, temporaryUids);
      }
      await this.dependencies.run(this.tools.setfacl, [
        '--modify', `user:${identity.uid}:rw`, devicePath,
      ]);
      this.aclPaths.add(devicePath);
      this.accessedAclPaths.add(devicePath);
      this.aclBaselines.set(devicePath, baseline);
      this.aclTemporaryUids.set(devicePath, temporaryUids);
      const { stdout } = await this.dependencies.run(this.tools.getfacl, [
        '--absolute-names', '--numeric', devicePath,
      ]);
      if (!stdout.split(/\r?\n/).includes(`user:${identity.uid}:rw-`)) {
        throw new Error(`Cloud Hypervisor VMM ACL validation failed for ${devicePath}`);
      }
    }
  }

  async restoreDeviceAccessLocked(
    identity: CloudHypervisorVmmIdentity,
    retainedTargets?: ReadonlyMap<CloudHypervisorDevicePath, readonly string[]>,
  ): Promise<Map<CloudHypervisorDevicePath, string[]>> {
    const errors: unknown[] = [];
    const restoredTargets = new Map<CloudHypervisorDevicePath, string[]>();
    for (const devicePath of [...this.aclPaths].reverse()) {
      try {
        const baseline = this.aclBaselines.get(devicePath as CloudHypervisorDevicePath);
        if (!baseline) {
          throw new Error(`Cloud Hypervisor VMM ACL baseline is missing for ${devicePath}`);
        }
        const retainedTarget = retainedTargets?.get(
          devicePath as CloudHypervisorDevicePath,
        );
        let restoredTarget: string[];
        if (retainedTarget) {
          restoredTarget = [...retainedTarget];
        } else {
          const currentResult = await this.dependencies.run(this.tools.getfacl, [
            '--absolute-names', '--numeric', devicePath,
          ]);
          const current = parseDeviceAcl(currentResult.stdout);
          const liveTemporaryUids = await resolveTemporaryVmmAclUids(
            current,
            this.tools,
            this.dependencies.run,
          );
          restoredTarget = composeDeviceAcl(
            baseline,
            current,
            identity.uid,
            this.aclTemporaryUids.get(devicePath as CloudHypervisorDevicePath) ?? [],
            liveTemporaryUids,
            this.accessedAclBaselines.get(devicePath as CloudHypervisorDevicePath) ?? baseline,
            this.accessedAclTemporaryUids.get(devicePath as CloudHypervisorDevicePath) ?? [],
          );
        }
        restoredTargets.set(devicePath as CloudHypervisorDevicePath, restoredTarget);
        await this.dependencies.run(this.tools.setfacl, [
          `--set=${deviceAclArgument(restoredTarget)}`, devicePath,
        ]);
        const { stdout } = await this.dependencies.run(this.tools.getfacl, [
          '--absolute-names', '--numeric', devicePath,
        ]);
        const restored = parseDeviceAcl(stdout);
        if (!sameDeviceAcl(restored, restoredTarget)) {
          throw new Error(
            `Cloud Hypervisor VMM ACL restoration failed for ${devicePath}: ` +
            `before=${describeDeviceAclShape(restoredTarget)} ` +
            `after=${describeDeviceAclShape(restored)}`,
          );
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new Error(
        `Cloud Hypervisor VMM ACL cleanup failed: ${errors.map(formatError).join('; ')}`,
      );
    }
    return restoredTargets;
  }

  async releaseDeviceAclIntentLocked(): Promise<void> {
    for (const devicePath of [...this.aclPaths].reverse()) {
      await this.observer?.releaseAcl(devicePath as CloudHypervisorDevicePath);
      this.aclPaths.delete(devicePath);
      this.aclBaselines.delete(devicePath as CloudHypervisorDevicePath);
      this.aclTemporaryUids.delete(devicePath as CloudHypervisorDevicePath);
    }
  }

  async prepareAccountDeletionAclIntentLocked(
    identity: CloudHypervisorVmmIdentity,
  ): Promise<void> {
    for (const devicePath of this.accessedAclPaths) {
      if (this.aclPaths.has(devicePath)) continue;
      const currentResult = await this.dependencies.run(this.tools.getfacl, [
        '--absolute-names', '--numeric', devicePath,
      ]);
      const baseline = parseDeviceAcl(currentResult.stdout);
      const temporaryUids = await resolveTemporaryVmmAclUids(
        baseline,
        this.tools,
        this.dependencies.run,
      );
      await this.observer?.prepareAcl(devicePath, baseline, temporaryUids);
      if (!this.accessedAclBaselines.has(devicePath)) {
        this.accessedAclBaselines.set(devicePath, baseline);
        this.accessedAclTemporaryUids.set(devicePath, temporaryUids);
      }
      this.aclPaths.add(devicePath);
      this.aclBaselines.set(devicePath, baseline);
      this.aclTemporaryUids.set(devicePath, temporaryUids);
      if (baseline.some((entry) => namedUserAclUid(entry) === identity.uid)) {
        throw new Error(
          `Cloud Hypervisor VMM ACL still grants access to ${identity.uid} on ${devicePath}`,
        );
      }
    }
  }

  async withAccountLock<T>(operation: () => Promise<T>): Promise<T> {
    return this.withLock(ACCOUNT_LOCK_DIRECTORY, ACCOUNT_LOCK_TIMEOUT_MS, operation);
  }

  async withDeviceAclLock<T>(
    operation: () => Promise<T>,
    lockDirectory = DEVICE_ACL_LOCK_DIRECTORY,
  ): Promise<T> {
    return this.withLock(lockDirectory, DEVICE_ACL_LOCK_TIMEOUT_MS, operation);
  }

  private async withLock<T>(
    lockDirectory: string,
    timeoutMs: number,
    operation: () => Promise<T>,
  ): Promise<T> {
    return withDirectoryLock({
      lockDirectory,
      timeoutMs,
      retryMs: ACCOUNT_LOCK_RETRY_MS,
      dependencies: this.dependencies,
      startTimeErrorMessage: 'Cannot determine AWF process start time for VMM identity lock',
      timeoutErrorMessage: 'Timed out waiting for the Cloud Hypervisor VMM identity lock',
      reclaimStaleLock: (directory) => reclaimStaleDirectoryLock(this.dependencies, directory),
      removeOwnedLock: (directory, owner) => removeOwnedDirectoryLock(
        this.dependencies, directory, owner,
        'Cloud Hypervisor VMM account lock ownership changed unexpectedly',
        { timeoutMs, retryMs: ACCOUNT_LOCK_RETRY_MS },
      ),
      operation,
    });
  }
}

export async function resolveTemporaryVmmAclUids(
  entries: readonly string[],
  tools: Pick<CloudHypervisorVmmIdentityToolPaths, 'getent' | 'id'>,
  run: CloudHypervisorVmmIdentityDependencies['run'],
): Promise<number[]> {
  const temporaryUids: number[] = [];
  for (const entry of entries) {
    const uid = namedUserAclUid(entry);
    if (uid === undefined) continue;
    let passwdResult: { stdout: string; stderr: string; exitCode?: number };
    try {
      passwdResult = await run(tools.getent, ['passwd', String(uid)]);
    } catch (error) {
      if ((error as { exitCode?: unknown }).exitCode === 2) continue;
      throw error;
    }
    if (passwdResult.exitCode === 2) continue;
    if (passwdResult.exitCode !== undefined && passwdResult.exitCode !== 0) {
      throw new Error(
        `Could not classify Cloud Hypervisor device ACL uid ${uid}: ` +
        `${passwdResult.stderr.trim()}`,
      );
    }
    const passwd = passwdResult.stdout.trim().split(':');
    const name = passwd[0] ?? '';
    if (!/^awfvmm-[a-f0-9]{20}$/.test(name)) continue;
    if (passwd[2] !== String(uid)) {
      throw new Error(`Cloud Hypervisor device ACL account uid changed: ${name}`);
    }
    const identity = await resolveAndValidateVmmAccount({
      name,
      accountLabel: 'Cloud Hypervisor VMM',
      tools,
      run: async (command, args) => {
        const result = await run(command, args) as {
          stdout: string;
          stderr: string;
          exitCode?: number;
        };
        if (result.exitCode !== undefined && result.exitCode !== 0) {
          throw Object.assign(new Error(result.stderr.trim()), { exitCode: result.exitCode });
        }
        return result;
      },
      parsePositiveInteger,
      assertPasswdState: (fields) => {
        if (!fields[4].startsWith('AWF Cloud Hypervisor')) throw new Error('invalid comment');
      },
    });
    if (identity.uid !== uid) {
      throw new Error(`Cloud Hypervisor device ACL account uid changed: ${name}`);
    }
    temporaryUids.push(uid);
  }
  return temporaryUids;
}
