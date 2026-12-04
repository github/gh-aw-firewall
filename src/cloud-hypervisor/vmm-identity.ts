import { createDefaultIdentityDependencies } from '../identity-dependencies';
import {
  isLockOwner,
  isSameLockOwner,
} from '../microvm/directory-lock';
import {
  formatError,
  parsePositiveInteger,
  parseProcessStatStartTime,
  readProcessStartTime,
} from '../microvm/identity-utils';
import type { CloudHypervisorDevicePath } from './device-acl';
import { CloudHypervisorVmmIdentityAccount, createAccountName } from './vmm-identity-account';
import { CloudHypervisorVmmIdentityLocks } from './vmm-identity-locks';

export { createAccountName } from './vmm-identity-account';
export { resolveTemporaryVmmAclUids } from './vmm-identity-locks';

export interface CloudHypervisorVmmIdentity {
  readonly name: string;
  readonly uid: number;
  readonly gid: number;
}

export interface CloudHypervisorVmmIdentityToolPaths {
  readonly getfacl: string;
  readonly groupdel: string;
  readonly getent: string;
  readonly id: string;
  readonly ip: string;
  readonly setfacl: string;
  readonly useradd: string;
  readonly userdel: string;
}

export interface CloudHypervisorVmmIdentityObserver {
  prepareAccount(name: string): Promise<void>;
  captureIdentity(identity: CloudHypervisorVmmIdentity): Promise<void>;
  prepareAcl(
    path: CloudHypervisorDevicePath,
    baseline: readonly string[],
    temporaryUids: readonly number[],
  ): Promise<void>;
  releaseAcl(path: CloudHypervisorDevicePath): Promise<void>;
}

export interface CloudHypervisorVmmIdentityDependencies {
  mkdir(directory: string, options?: { recursive?: boolean; mode?: number }): Promise<unknown>;
  writeFile(filePath: string, contents: string, options?: { flag?: string; mode?: number }): Promise<void>;
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  rm(filePath: string, options: { recursive: true; force: true }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rmdir(directory: string): Promise<void>;
  lstat(filePath: string): Promise<{
    uid: number;
    gid: number;
    dev?: number | bigint;
    ino?: number | bigint;
    mtimeMs?: number;
  }>;
  run(command: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }>;
  sleep(milliseconds: number): Promise<void>;
  pid: number;
  processStartTime(pid: number): Promise<string | undefined>;
}

const defaultDependencies: CloudHypervisorVmmIdentityDependencies =
  createDefaultIdentityDependencies(readProcessStartTime);

export class CloudHypervisorVmmIdentityManager {
  private identity: CloudHypervisorVmmIdentity | undefined;
  private provisionalAccountName: string | undefined;
  private readonly account: CloudHypervisorVmmIdentityAccount;
  private readonly locks: CloudHypervisorVmmIdentityLocks;

  constructor(
    private readonly runId: string,
    private readonly tools: CloudHypervisorVmmIdentityToolPaths,
    private readonly dependencies: CloudHypervisorVmmIdentityDependencies = defaultDependencies,
    private readonly observer?: CloudHypervisorVmmIdentityObserver,
  ) {
    this.account = new CloudHypervisorVmmIdentityAccount(tools, dependencies);
    this.locks = new CloudHypervisorVmmIdentityLocks(tools, dependencies, observer);
  }

  async allocate(): Promise<CloudHypervisorVmmIdentity> {
    if (this.identity) return this.identity;
    return this.locks.withAccountLock(async () => {
      if (this.identity) return this.identity;
      if (this.provisionalAccountName) {
        throw new Error(
          `Cloud Hypervisor VMM account cleanup is still pending: ${this.provisionalAccountName}`,
        );
      }
      const name = createAccountName();
      if (await this.account.accountExists(name)) {
        throw new Error(`Cloud Hypervisor VMM account already exists: ${name}`);
      }
      try {
        await this.observer?.prepareAccount(name);
        await this.dependencies.run(this.tools.useradd, [
          '--system',
          '--user-group',
          '--no-create-home',
          '--home-dir', '/nonexistent',
          '--shell', '/usr/sbin/nologin',
          '--comment', `AWF Cloud Hypervisor ${this.runId}`,
          name,
        ]);
        this.provisionalAccountName = name;
        const identity = await this.account.resolveAndValidateAccount(name);
        await this.observer?.captureIdentity(identity);
        this.identity = identity;
        this.provisionalAccountName = undefined;
        return identity;
      } catch (error) {
        if (await this.account.accountExists(name)) {
          this.provisionalAccountName = name;
        }
        if (this.provisionalAccountName) {
          try {
            await this.account.removeAccountState(name);
            this.provisionalAccountName = undefined;
          } catch (rollbackError) {
            throw new Error(
              `Cloud Hypervisor VMM account allocation failed: ${formatError(error)}; ` +
              `rollback also failed: ${formatError(rollbackError)}`,
            );
          }
        }
        throw error;
      }
    });
  }

  async withDeviceAccess<T>(operation: () => Promise<T>, includeTun = true): Promise<T> {
    const identity = this.requireIdentity();
    return this.withDeviceAclLock(async () => {
      if (this.identity !== identity) {
        throw new Error('Cloud Hypervisor VMM identity changed before device ACL grant');
      }
      let result: T | undefined;
      let operationError: unknown;
      try {
        await this.locks.grantDeviceAccessLocked(identity, includeTun);
        result = await operation();
      } catch (error) {
        operationError = error;
      }
      try {
        await this.locks.restoreDeviceAccessLocked(identity);
      } catch (revokeError) {
        if (operationError) {
          throw new Error(
            `Cloud Hypervisor device operation failed: ${formatError(operationError)}; ` +
            `ACL revocation also failed: ${formatError(revokeError)}`,
          );
        }
        throw revokeError;
      }
      try {
        await this.locks.releaseDeviceAclIntentLocked();
      } catch (releaseError) {
        if (operationError) {
          throw new Error(
            `Cloud Hypervisor device operation failed: ${formatError(operationError)}; ` +
            `ACL cleanup completion also failed: ${formatError(releaseError)}`,
          );
        }
        throw releaseError;
      }
      if (operationError) throw operationError;
      return result as T;
    });
  }

  async validateOwnedPaths(paths: readonly string[]): Promise<void> {
    const identity = this.requireIdentity();
    for (const ownedPath of paths) {
      const stats = await this.dependencies.lstat(ownedPath);
      if (stats.uid !== identity.uid || stats.gid !== identity.gid) {
        throw new Error(
          `Cloud Hypervisor VMM path ownership mismatch for ${ownedPath}: ` +
          `expected ${identity.uid}:${identity.gid}, got ${stats.uid}:${stats.gid}`,
        );
      }
    }
  }

  async validateTapOwnership(ipPath: string, namespaceName: string, tapName: string): Promise<void> {
    const identity = this.requireIdentity();
    const { stdout } = await this.dependencies.run(ipPath, [
      'netns', 'exec', namespaceName,
      ipPath, '-details', 'tuntap', 'show', 'dev', tapName,
    ]);
    const tapLine = stdout.split(/\r?\n/).find((line) => line.startsWith(`${tapName}:`));
    if (!tapLine) {
      throw new Error(`Cloud Hypervisor TAP ${namespaceName}/${tapName} was not found`);
    }
    const fields = tapLine.trim().split(/\s+/);
    const userIndex = fields.indexOf('user');
    const groupIndex = fields.indexOf('group');
    if (
      userIndex < 0 ||
      fields[userIndex + 1] !== String(identity.uid) ||
      groupIndex < 0 ||
      fields[groupIndex + 1] !== String(identity.gid)
    ) {
      throw new Error(
        `Cloud Hypervisor TAP ownership mismatch for ${namespaceName}/${tapName}`,
      );
    }
  }

  async cleanup(): Promise<void> {
    const identity = this.identity;
    const provisionalAccountName = this.provisionalAccountName;
    if (!identity && !provisionalAccountName) return;
    await this.locks.withAccountLock(async () => {
      if (identity && this.identity !== identity) return;
      if (!identity && provisionalAccountName) {
        if (this.provisionalAccountName !== provisionalAccountName) return;
        await this.account.removeAccountState(provisionalAccountName);
        this.provisionalAccountName = undefined;
        return;
      }
      if (!identity) return;
      await this.withDeviceAclLock(async () => {
        const current = await this.account.resolveAndValidateAccount(identity.name);
        if (current.uid !== identity.uid || current.gid !== identity.gid) {
          throw new Error(
            `Refusing to remove reused Cloud Hypervisor VMM account ${identity.name}`,
          );
        }
        await this.locks.prepareAccountDeletionAclIntentLocked(identity);
        const restoredTargets = await this.locks.restoreDeviceAccessLocked(identity);
        let deletionError: unknown;
        try {
          await this.account.removeValidatedAccountState(identity);
        } catch (error) {
          deletionError = error;
        }
        let finalRestoreError: unknown;
        try {
          await this.locks.restoreDeviceAccessLocked(identity, restoredTargets);
        } catch (error) {
          finalRestoreError = error;
        }
        if (deletionError && finalRestoreError) {
          throw new Error(
            `Cloud Hypervisor VMM identity cleanup failed: ${formatError(deletionError)}; ` +
            `final ACL restoration also failed: ${formatError(finalRestoreError)}`,
          );
        }
        if (deletionError) throw deletionError;
        if (finalRestoreError) throw finalRestoreError;
        await this.locks.releaseDeviceAclIntentLocked();
      });
      this.identity = undefined;
    });
  }

  private requireIdentity(): CloudHypervisorVmmIdentity {
    if (!this.identity) throw new Error('Cloud Hypervisor VMM identity has not been allocated');
    return this.identity;
  }

  async withDeviceAclLock<T>(
    operation: () => Promise<T>,
    lockDirectory?: string,
  ): Promise<T> {
    return this.locks.withDeviceAclLock(operation, lockDirectory);
  }
}

export function withCloudHypervisorDeviceAclLock<T>(
  tools: CloudHypervisorVmmIdentityToolPaths,
  operation: () => Promise<T>,
  dependencies: Partial<CloudHypervisorVmmIdentityDependencies> = {},
  lockDirectory?: string,
): Promise<T> {
  const resolvedDependencies = { ...defaultDependencies, ...dependencies };
  if (!dependencies.processStartTime && dependencies.readFile) {
    resolvedDependencies.processStartTime = (pid) =>
      readProcessStartTime(pid, resolvedDependencies.readFile);
  }
  const manager = new CloudHypervisorVmmIdentityManager(
    'device-acl-recovery',
    tools,
    resolvedDependencies,
  );
  return manager.withDeviceAclLock(operation, lockDirectory);
}

/** @internal Exposed only for focused lock-owner tests. */
export const cloudHypervisorVmmIdentityTestHelpers = {
  defaultRun: defaultDependencies.run,
  defaultSleep: defaultDependencies.sleep,
  formatError,
  isLockOwner,
  isSameLockOwner,
  parseProcessStatStartTime,
  parsePositiveInteger,
  readProcessStartTime,
};
