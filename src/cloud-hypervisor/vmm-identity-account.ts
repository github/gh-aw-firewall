import { randomBytes } from 'crypto';
import { parsePositiveInteger } from '../microvm/identity-utils';
import { resolveAndValidateVmmAccount } from '../vmm-account-validation';
import type {
  CloudHypervisorVmmIdentity,
  CloudHypervisorVmmIdentityDependencies,
  CloudHypervisorVmmIdentityToolPaths,
} from './vmm-identity';

const ACCOUNT_PREFIX = 'awfvmm-';

export class CloudHypervisorVmmIdentityAccount {
  constructor(
    private readonly tools: CloudHypervisorVmmIdentityToolPaths,
    private readonly dependencies: CloudHypervisorVmmIdentityDependencies,
  ) {}

  async removeAccountState(name: string): Promise<void> {
    if (await this.accountExists(name)) {
      await this.dependencies.run(this.tools.userdel, [name]);
    }
    if (await this.groupExists(name)) {
      await this.dependencies.run(this.tools.groupdel, [name]);
    }
  }

  async removeValidatedAccountState(
    identity: CloudHypervisorVmmIdentity,
  ): Promise<void> {
    await this.dependencies.run(this.tools.userdel, [identity.name]);
    if (await this.accountExists(identity.name)) {
      throw new Error(
        `Cloud Hypervisor VMM account deletion could not be verified: ${identity.name}`,
      );
    }
    if (!await this.groupExists(identity.name)) return;
    const { stdout } = await this.dependencies.run(this.tools.getent, ['group', identity.name]);
    const fields = stdout.trim().split(':');
    if (
      fields.length !== 4 ||
      fields[0] !== identity.name ||
      fields[2] !== String(identity.gid) ||
      fields[3] !== ''
    ) {
      throw new Error(`Cloud Hypervisor VMM group identity changed: ${identity.name}`);
    }
    await this.dependencies.run(this.tools.groupdel, [identity.name]);
    if (await this.groupExists(identity.name)) {
      throw new Error(
        `Cloud Hypervisor VMM group deletion could not be verified: ${identity.name}`,
      );
    }
  }

  private async groupExists(name: string): Promise<boolean> {
    try {
      await this.dependencies.run(this.tools.getent, ['group', name]);
      return true;
    } catch (error) {
      if ((error as { exitCode?: unknown }).exitCode === 2) return false;
      throw error;
    }
  }

  async resolveAndValidateAccount(name: string): Promise<CloudHypervisorVmmIdentity> {
    return resolveAndValidateVmmAccount({
      name,
      accountLabel: 'Cloud Hypervisor VMM',
      tools: this.tools,
      run: this.dependencies.run,
      parsePositiveInteger,
    });
  }

  async accountExists(name: string): Promise<boolean> {
    try {
      await this.dependencies.run(this.tools.id, ['-u', name]);
      return true;
    } catch (error) {
      if ((error as { exitCode?: unknown }).exitCode === 1) return false;
      throw error;
    }
  }
}

export function createAccountName(): string {
  return `${ACCOUNT_PREFIX}${randomBytes(10).toString('hex')}`;
}
