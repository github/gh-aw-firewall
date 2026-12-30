import { promises as fs, type PathLike } from 'fs';
import * as path from 'path';
import { DurableCloudHypervisorCleanupRegistry } from './cleanup-registry';
import { type CleanupRegistryTestHarness, useCleanupRegistryTestHarness } from './cleanup-registry.test-utils';
import { createCloudHypervisorEmptyNetworkNamespacePlan } from './network-namespace';

describe('DurableCloudHypervisorCleanupRegistry orchestration', () => {
  let harness: CleanupRegistryTestHarness;
  useCleanupRegistryTestHarness(value => { harness = value; });

  describe('resource recovery', () => {
    async function createNamespaceRecord() {
      const paths = harness.runPaths('script-namespace-recovery');
      paths.workloadIdentity = {
        kind: 'script-enclave', ownerId: 'script', invocationId: 'invocation',
      };
      const plan = createCloudHypervisorEmptyNetworkNamespacePlan(paths.runId);
      const netnsIdentityFile = path.join(harness.temporaryRoot, 'script-netns-identity');
      await fs.writeFile(netnsIdentityFile, '');
      let netnsExists = true;
      const base = harness.dependencies();
      const baseLstat = base.lstat as typeof fs.lstat;
      const lstat: typeof fs.lstat = (async (filePath: PathLike, options?: unknown) => {
        if (String(filePath) === plan.netnsPath) {
          if (!netnsExists) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
          return fs.lstat(netnsIdentityFile, options as never);
        }
        return baseLstat(filePath, options as never);
      }) as typeof fs.lstat;
      const run = jest.fn(async (command: string, args: readonly string[]) => {
        if (command === '/usr/bin/ip' && args[0] === 'netns' && args[1] === 'delete') {
          netnsExists = false;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        throw new Error(`Unexpected network cleanup command: ${command} ${args.join(' ')}`);
      });
      const registry = new DurableCloudHypervisorCleanupRegistry({ ...base, lstat, run });
      const handle = await registry.createPending(paths, process.execPath, '/usr/bin/ip');
      await handle.captureEmptyNetworkNamespace(plan);
      await expect(handle.captureNetworkResource('tap')).rejects.toThrow(
        /Closed network namespace cannot capture tap/,
      );
      await handle.captureNetworkResource('netns');
      const recordPath = path.join(harness.temporaryRoot, 'pending-cleanup', `${paths.runId}.json`);
      return { paths, plan, netnsIdentityFile, base, lstat, run, recordPath, registry, exists: () => netnsExists };
    }

    it.each(['after listing', 'before claiming'])('accepts concurrent namespace cleanup %s', async (phase) => {
      const { base, lstat, run, recordPath, registry } = await createNamespaceRecord();
      harness.state.ownerStartTime = '2000';
      const finishFirst = jest.fn(() => registry.reapPending('/usr/bin/ip', '/usr/bin/umount'));
      const delayed = new DurableCloudHypervisorCleanupRegistry({
        ...base, run,
        lstat: (async (filePath: PathLike, options?: unknown) => {
          if (phase === 'after listing' && filePath === recordPath) await finishFirst();
          return lstat(filePath, options as never);
        }) as typeof fs.lstat,
        link: async (source, destination) => {
          if (phase === 'before claiming' && destination === `${recordPath}.lock`) await finishFirst();
          await fs.link(source, destination);
        },
      });

      await delayed.reapPending('/usr/bin/ip', '/usr/bin/umount');
      expect(finishFirst).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledTimes(1);
      expect(await fs.readdir(path.dirname(recordPath))).toEqual([]);
    });

    it('preserves a live replacement record created before claiming', async () => {
      const { paths, plan, base, lstat, run, recordPath, registry, exists } =
        await createNamespaceRecord();
      harness.state.ownerStartTime = '2000';
      let replacementContents = '';
      const replaceRecord = jest.fn(async () => {
        await fs.unlink(recordPath);
        const handle = await registry.createPending(paths, process.execPath, '/usr/bin/ip');
        await handle.captureEmptyNetworkNamespace(plan);
        await handle.captureNetworkResource('netns');
        replacementContents = await fs.readFile(recordPath, 'utf8');
      });
      const delayed = new DurableCloudHypervisorCleanupRegistry({
        ...base, lstat, run,
        link: async (source, destination) => {
          if (String(destination) === `${recordPath}.lock`) await replaceRecord();
          await fs.link(source, destination);
        },
      });

      await delayed.reapPending('/usr/bin/ip', '/usr/bin/umount');

      expect(replaceRecord).toHaveBeenCalledTimes(1);
      expect(run).not.toHaveBeenCalled();
      expect(exists()).toBe(true);
      expect(await fs.readFile(recordPath, 'utf8')).toBe(replacementContents);
      expect(await fs.readdir(path.dirname(recordPath))).toEqual([path.basename(recordPath)]);
    });

    it('retains the record on read denial or ENOENT from namespace teardown', async () => {
      const { base, lstat, run, registry, recordPath, paths } = await createNamespaceRecord();
      harness.state.ownerStartTime = '2000';
      const denied = new DurableCloudHypervisorCleanupRegistry({
        ...base, run,
        lstat: (async (filePath: PathLike, options?: unknown) => {
          if (filePath === recordPath) throw Object.assign(new Error('read denied'), { code: 'EACCES' });
          return lstat(filePath, options as never);
        }) as typeof fs.lstat,
      });
      await expect(denied.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow('read denied');
      expect(run).not.toHaveBeenCalled();

      run.mockRejectedValueOnce(Object.assign(new Error('missing ip'), { code: 'ENOENT' }));
      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow('missing ip');
      expect(await registry.hasPendingRecord(paths.runId)).toBe(true);
    });

    it('reaps a persisted namespace-only record after validating identity, then stays idempotent', async () => {
      const { paths, plan, netnsIdentityFile, base, lstat, run, recordPath, exists } = await createNamespaceRecord();
      const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as {
        network: unknown;
        identities: { netns: { device: string; inode: string } };
        workload: unknown;
      };
      expect(record.network).toEqual(plan);
      expect(record.workload).toEqual(paths.workloadIdentity);
      expect(record.identities.netns).toEqual({
        device: (await fs.lstat(netnsIdentityFile, { bigint: true })).dev.toString(),
        inode: (await fs.lstat(netnsIdentityFile, { bigint: true })).ino.toString(),
      });

      harness.state.ownerStartTime = '2000';
      await harness.mutateRecord(paths.runId, (value) => {
        value.identities.netns.inode = '-1';
      });
      await expect(new DurableCloudHypervisorCleanupRegistry({ ...base, lstat, run })
        .reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(/netns identity changed/);
      expect(run).not.toHaveBeenCalled();
      await harness.mutateRecord(paths.runId, (value) => {
        value.identities.netns.inode = record.identities.netns.inode;
      });
      const reaper = new DurableCloudHypervisorCleanupRegistry({ ...base, lstat, run });
      await reaper.reapPending('/usr/bin/ip', '/usr/bin/umount');
      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith('/usr/bin/ip', ['netns', 'delete', plan.namespaceName]);
      expect(exists()).toBe(false);
      await expect(fs.access(recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await reaper.reapPending('/usr/bin/ip', '/usr/bin/umount');
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('retains evidence and fails when a live resource lacks a committed identity', async () => {
      const base = harness.dependencies();
      const originalLstat = base.lstat as typeof fs.lstat;
      const plan = harness.networkPlan('uncertain-run');
      const lstat: typeof fs.lstat = (async (filePath: PathLike, options?: unknown) => {
        if (String(filePath) === plan.netnsPath) {
          const bigint = Boolean((options as { bigint?: boolean } | undefined)?.bigint);
          return {
            dev: bigint ? 1n : 1,
            ino: bigint ? 2n : 2,
            uid: bigint ? 0n : 0,
            mode: bigint ? 0o100600n : 0o100600,
            isFile: () => true,
            isDirectory: () => false,
            isSymbolicLink: () => false,
          };
        }
        return originalLstat(filePath, options as never);
      }) as typeof fs.lstat;
      const registry = new DurableCloudHypervisorCleanupRegistry({ ...base, lstat });
      const paths = harness.runPaths(plan.runId);
      await registry.create(paths, plan, process.execPath, '/usr/bin/ip');
      harness.state.ownerStartTime = '2000';

      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /netns exists but its immutable identity was never committed/,
      );
      await expect(fs.access(
        path.join(harness.temporaryRoot, 'pending-cleanup', 'uncertain-run.json'),
      )).resolves.toBeUndefined();
    });

    it('revalidates and unmounts recorded virtiofs bind mounts deepest-first', async () => {
      const run = jest.fn(async (command: string, args: readonly string[]) => {
        if (command === '/usr/bin/umount') {
          harness.state.mountInfo = harness.state.mountInfo
            .split('\n')
            .filter((line) => line && !line.includes(` ${args[0]} `))
            .join('\n');
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'Device does not exist' };
      });
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ run }));
      const paths = harness.runPaths('mounted-run');
      const mountPoint = path.join(paths.virtiofsdShareDirectory, '0-workspace');
      const nestedMountPoint = path.join(mountPoint, 'nested');
      await fs.mkdir(nestedMountPoint, { recursive: true });
      harness.state.mountInfo = [
        `123 1 8:1 /source ${mountPoint} rw - ext4 /dev/sda1 rw`,
        `124 123 8:1 /source/nested ${nestedMountPoint} rw - ext4 /dev/sda1 rw`,
        '',
      ].join('\n');
      const handle = await registry.create(
        paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip',
      );
      await handle.captureVirtiofsdResources();
      harness.state.ownerStartTime = '2000';

      await registry.reapPending('/usr/bin/ip', '/usr/bin/umount');

      expect(run.mock.calls.filter(([command]) => command === '/usr/bin/umount')).toEqual([
        ['/usr/bin/umount', [nestedMountPoint]],
        ['/usr/bin/umount', [mountPoint]],
      ]);
      await expect(fs.access(paths.virtiofsdShareDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('captures and identity-validates every live resource during stale-run recovery', async () => {
      const paths = harness.runPaths('full-recovery');
      const plan = harness.networkPlan(paths.runId);
      const netnsIdentityFile = path.join(harness.temporaryRoot, 'netns-identity');
      await fs.writeFile(netnsIdentityFile, '');
      await fs.mkdir(paths.runDirectory, { recursive: true });
      await fs.mkdir(paths.cgroupPath, { recursive: true });
      await fs.mkdir(paths.virtiofsdShareDirectory, { recursive: true });
      const netnsStat = await fs.lstat(netnsIdentityFile, { bigint: true });
      harness.state.daemonNamespace = `net:[${netnsStat.ino}]`;
      let netnsExists = true;
      let firewallRuleExists = true;
      const interfaces = new Map([
        [plan.hostVethName, 101],
        [plan.namespaceVethName, 102],
        [plan.tapName, 103],
      ]);
      const base = harness.dependencies();
      const baseLstat = base.lstat as typeof fs.lstat;
      const lstat: typeof fs.lstat = (async (filePath: PathLike, options?: unknown) => {
        if (String(filePath) === plan.netnsPath) {
          if (!netnsExists) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
          return fs.lstat(netnsIdentityFile, options as never);
        }
        return baseLstat(filePath, options as never);
      }) as typeof fs.lstat;
      const run = jest.fn(async (command: string, args: readonly string[]) => {
        if (command === '/usr/bin/ip' && args.includes('-json')) {
          const name = args[args.length - 1];
          const ifindex = interfaces.get(name);
          return ifindex === undefined
            ? { exitCode: 1, stdout: '', stderr: 'Device does not exist' }
            : { exitCode: 0, stdout: JSON.stringify([{ ifname: name, ifindex }]), stderr: '' };
        }
        if (command === '/usr/bin/ip' && args[0] === 'link' && args[1] === 'delete') {
          interfaces.delete(args[2]);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (command === '/usr/bin/ip' && args[0] === 'netns' && args[1] === 'delete') {
          netnsExists = false;
          interfaces.delete(plan.namespaceVethName);
          interfaces.delete(plan.tapName);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (command === 'iptables' && args.includes('-C')) {
          return { exitCode: firewallRuleExists ? 0 : 1, stdout: '', stderr: '' };
        }
        if (command === 'iptables' && args.includes('-D')) {
          firewallRuleExists = false;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      });

      const kill = jest.fn((_pid: number, signal?: NodeJS.Signals | number) => {
        if (signal === 'SIGTERM') harness.state.daemonAlive = false;
        return true as const;
      });
      const registry = new DurableCloudHypervisorCleanupRegistry(
        harness.dependencies({ lstat, run, kill }),
      );
      const handle = await registry.create(paths, plan, process.execPath, '/usr/bin/ip');
      await handle.captureNetworkResource('netns');
      await handle.captureNetworkResource('hostVeth');
      await handle.captureNetworkResource('namespaceVeth');
      await handle.captureNetworkResource('tap');
      await handle.captureRunDirectory();
      await handle.captureCgroup();
      await handle.captureVirtiofsdResources();
      await handle.prepareProcess('vmm', process.execPath, '/sock');
      await handle.captureProcess('vmm', 5000);
      harness.state.ownerStartTime = '2000';

      await registry.reapPending('/usr/bin/ip', '/usr/bin/umount');

      expect(kill).toHaveBeenCalledWith(5000, 'SIGTERM');
      expect(netnsExists).toBe(false);
      expect(interfaces.size).toBe(0);
      expect(firewallRuleExists).toBe(false);
      await expect(fs.access(paths.runDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(paths.cgroupPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(paths.virtiofsdShareDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(
        path.join(harness.temporaryRoot, 'pending-cleanup', `${paths.runId}.json`),
      )).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  describe('resource revalidation failures', () => {
    it('retains evidence when bridge-rule revalidation is uncertain', async () => {
      const paths = harness.runPaths('iptables-uncertain');
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({
        run: jest.fn(async (command: string) => (
          command === 'iptables'
            ? { exitCode: 2, stdout: '', stderr: 'xtables lock busy' }
            : { exitCode: 1, stdout: '', stderr: 'Device does not exist' }
        )),
      }));
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
      harness.state.ownerStartTime = '2000';

      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /Could not revalidate per-run bridge rule: xtables lock busy/,
      );
    });

    it('retains evidence when an identity-validated network deletion command fails', async () => {
      const paths = harness.runPaths('network-delete-failure');
      const plan = harness.networkPlan(paths.runId);
      const run = jest.fn(async (_command: string, args: readonly string[]) => {
        if (args.includes('-json')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify([{ ifname: plan.hostVethName, ifindex: 41 }]),
            stderr: '',
          };
        }
        if (args[0] === 'link' && args[1] === 'delete') {
          return { exitCode: 2, stdout: '', stderr: 'device busy' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      });
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ run }));
      const handle = await registry.create(paths, plan, process.execPath, '/usr/bin/ip');
      await handle.captureNetworkResource('hostVeth');
      harness.state.ownerStartTime = '2000';

      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /link delete.*failed with code 2: device busy/,
      );
    });

    it('retains evidence when a recorded mount identity changes', async () => {
      const paths = harness.runPaths('changed-mount');
      const mountPoint = path.join(paths.virtiofsdShareDirectory, 'workspace');
      await fs.mkdir(mountPoint, { recursive: true });
      harness.state.mountInfo = `123 1 8:1 /source ${mountPoint} rw - ext4 /dev/sda1 rw\n`;
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies());
      const handle = await registry.create(
        paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip',
      );
      await handle.captureVirtiofsdResources();
      harness.state.mountInfo = `124 1 8:1 /source ${mountPoint} rw - ext4 /dev/sda1 rw\n`;
      harness.state.ownerStartTime = '2000';

      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /mount identity changed/,
      );
    });

    it('refuses recursive deletion when an unrecorded mount appears', async () => {
      const paths = harness.runPaths('late-mount');
      await fs.mkdir(paths.virtiofsdShareDirectory, { recursive: true });
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies());
      const handle = await registry.create(
        paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip',
      );
      await handle.captureVirtiofsdResources();
      harness.state.mountInfo = `123 1 8:1 / ${paths.virtiofsdShareDirectory} rw - ext4 /dev/sda1 rw\n`;
      harness.state.ownerStartTime = '2000';

      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /refusing recursive removal while mounts remain/,
      );
    });

    it('fails when the kernel does not release a cgroup before the retry deadline', async () => {
      const paths = harness.runPaths('cgroup-timeout');
      await fs.mkdir(paths.cgroupPath, { recursive: true });
      const rmdir = jest.fn(async () => {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }) as typeof fs.rmdir;
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ rmdir }));
      const handle = await registry.create(
        paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip',
      );
      await handle.captureCgroup();
      harness.state.ownerStartTime = '2000';
      const now = jest.spyOn(Date, 'now')
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(6_000);
      try {
        await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow('busy');
      } finally {
        now.mockRestore();
      }
    });

    it('retries inode-validated cgroup removal while kernel accounting drains', async () => {
      const paths = harness.runPaths('cgroup-drain');
      await fs.mkdir(paths.cgroupPath, { recursive: true });
      let attempts = 0;
      const rmdir = jest.fn(async (directory: PathLike) => {
        attempts += 1;
        if (attempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        await fs.rmdir(directory);
      }) as typeof fs.rmdir;
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ rmdir }));
      const handle = await registry.create(
        paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip',
      );
      await handle.captureCgroup();
      harness.state.ownerStartTime = '2000';

      await registry.reapPending('/usr/bin/ip', '/usr/bin/umount');

      expect(rmdir).toHaveBeenCalledTimes(2);
      await expect(fs.access(paths.cgroupPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('fails if a cgroup inode changes while kernel accounting drains', async () => {
      const paths = harness.runPaths('changed-cgroup');
      await fs.mkdir(paths.cgroupPath, { recursive: true });
      let cgroupStats = 0;
      const base = harness.dependencies();
      const baseLstat = base.lstat as typeof fs.lstat;
      const lstat: typeof fs.lstat = (async (filePath: PathLike, options?: unknown) => {
        const value = await baseLstat(filePath, options as never);
        if (
          String(filePath) === paths.cgroupPath &&
          (options as { bigint?: boolean } | undefined)?.bigint &&
          ++cgroupStats >= 4
        ) {
          return Object.assign(value, { ino: BigInt(value.ino) + 1n });
        }
        return value;
      }) as typeof fs.lstat;
      const rmdir = jest.fn(async () => {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }) as typeof fs.rmdir;
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ lstat, rmdir }));
      const handle = await registry.create(
        paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip',
      );
      await handle.captureCgroup();
      harness.state.ownerStartTime = '2000';

      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /identity changed during cgroup drain/,
      );
    });

    it('fails when an interface is replaced after its identity is committed', async () => {
      const paths = harness.runPaths('changed-interface');
      const plan = harness.networkPlan(paths.runId);
      let ifindex = 41;
      const run = jest.fn(async (_command: string, args: readonly string[]) => (
        args.includes('-json')
          ? {
            exitCode: 0,
            stdout: JSON.stringify([{ ifname: plan.hostVethName, ifindex }]),
            stderr: '',
          }
          : { exitCode: 0, stdout: '', stderr: '' }
      ));
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ run }));
      const handle = await registry.create(paths, plan, process.execPath, '/usr/bin/ip');
      await handle.captureNetworkResource('hostVeth');
      ifindex = 42;
      harness.state.ownerStartTime = '2000';

      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /interface ".*" identity changed/,
      );
    });
  });
});
