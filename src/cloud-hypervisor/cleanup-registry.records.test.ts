import { promises as fs } from 'fs';
import * as path from 'path';
import { DurableCloudHypervisorCleanupRegistry } from './cleanup-registry';
import { type CleanupRegistryTestHarness, useCleanupRegistryTestHarness } from './cleanup-registry.test-utils';

describe('DurableCloudHypervisorCleanupRegistry orchestration', () => {
  let harness: CleanupRegistryTestHarness;
  useCleanupRegistryTestHarness(value => { harness = value; });

  describe('record creation and VMM cleanup', () => {
    it('reaps only the matching expired server record while its owner is alive', async () => {
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies());
      const paths = {
        ...harness.runPaths('expired-live-server'),
        workloadIdentity: {
          kind: 'server-enclave' as const, ownerId: 'server', invocationId: 'expired-live-server',
        },
      };
      await registry.createPending(paths, process.execPath, '/usr/bin/ip');
      await expect(registry.reapExpiredServerRun(
        paths.runId, Date.now() + 60_000, '/usr/bin/ip', '/usr/bin/umount',
      )).rejects.toThrow(/has not expired/);
      await expect(registry.reapExpiredServerRun(
        paths.runId, Date.now() - 1, '/usr/bin/ip', '/usr/bin/umount',
      )).resolves.toBe(true);
      expect(await registry.hasPendingRecord(paths.runId)).toBe(false);
    });

    it('atomically creates a private record before any resource identity is live', async () => {
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies());
      const paths = harness.runPaths('recorded-run');
      const plan = harness.networkPlan(paths.runId);

      expect(await registry.hasPendingRecord(paths.runId)).toBe(false);
      await registry.create(paths, plan, process.execPath, '/usr/bin/ip');
      expect(await registry.hasPendingRecord(paths.runId)).toBe(true);
      await expect(registry.hasPendingRecord('../invalid')).rejects.toThrow('Invalid Cloud Hypervisor run ID');

      const recordPath = path.join(harness.temporaryRoot, 'pending-cleanup', 'recorded-run.json');
      const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as {
        owner: { pid: number; startTime: string; executable: string };
        workload: { kind: string; ownerId: string };
        paths: { runDirectory: string; cgroupPath: string };
        network: { namespaceName: string; hostVethName: string; tapName: string };
        identities: Record<string, unknown>;
      };
      expect(record.owner).toMatchObject({
        pid: 4242,
        startTime: '1000',
        executable: await fs.realpath(process.execPath),
      });
      expect(record.workload).toEqual({ kind: 'primary-agent', ownerId: 'primary-agent' });
      expect(record.paths).toEqual({
        runDirectory: paths.runDirectory,
        cgroupPath: paths.cgroupPath,
        virtiofsdShareDirectory: paths.virtiofsdShareDirectory,
      });
      expect(record.network).toMatchObject({
        namespaceName: plan.namespaceName,
        hostVethName: plan.hostVethName,
        tapName: plan.tapName,
      });
      expect(record.identities).toEqual({});
      expect((await fs.stat(recordPath)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(path.dirname(recordPath))).mode & 0o777).toBe(0o700);
    });

    it.each(['success', 'groupdel failure', 'groupdel and restore failure'])(
      'reapplies the durable runner ACE after stale user deletion: %s', async outcome => {
      const paths = harness.runPaths('vmm-account-recovery');
      const account = 'awfvmm-0123456789abcdef0123';
      const recordPath = path.join(
        harness.temporaryRoot,
        'pending-cleanup',
        `${paths.runId}.json`,
      );
      let userExists = true;
      let groupExists = true;
      const runnerBaseline = [
        'user::rw-', 'user:1001:rw-',
        'group::rw-', 'mask::rw-', 'other::rw-',
      ];
      const maskOnly = ['user::rw-', 'group::rw-', 'mask::rw-', 'other::rw-'];
      const deviceAcls = new Map([
        ['/dev/kvm', [...maskOnly]],
        ['/dev/net/tun', [...maskOnly]],
      ]);
      const tools = {
        getfacl: '/usr/bin/getfacl',
        getent: '/usr/bin/getent',
        groupdel: '/usr/sbin/groupdel',
        id: '/usr/bin/id',
        ip: '/usr/bin/ip',
        setfacl: '/usr/bin/setfacl',
        useradd: '/usr/sbin/useradd',
        userdel: '/usr/sbin/userdel',
      };
      const run = jest.fn(async (command: string, args: readonly string[]) => {
        if (command === tools.getent && args[0] === 'passwd') {
          return userExists
            ? {
              exitCode: 0,
              stdout: `${account}:x:23001:23002:AWF Cloud Hypervisor ${paths.runId}:` +
                '/nonexistent:/usr/sbin/nologin\n',
              stderr: '',
            }
            : { exitCode: 2, stdout: '', stderr: '' };
        }
        if (command === tools.getent && args[0] === 'group') {
          return groupExists
            ? { exitCode: 0, stdout: `${account}:x:23002:\n`, stderr: '' }
            : { exitCode: 2, stdout: '', stderr: '' };
        }
        if (command === tools.getfacl) {
          return {
            exitCode: 0,
            stdout: `${deviceAcls.get(args[args.length - 1])!.join('\n')}\n`,
            stderr: '',
          };
        }
        if (command === tools.id) {
          if (!userExists) return { exitCode: 1, stdout: '', stderr: '' };
          if (args[0] === '-u') return { exitCode: 0, stdout: '23001\n', stderr: '' };
          return { exitCode: 0, stdout: '23002\n', stderr: '' };
        }
        if (command === tools.setfacl && args[0].startsWith('--set=')) {
          await expect(fs.access(path.join(
            harness.temporaryRoot,
            '.device-acl-lock',
          ))).resolves.toBeUndefined();
          if (!userExists && outcome === 'groupdel and restore failure' && args[1] === '/dev/kvm') {
            return { exitCode: 1, stdout: '', stderr: 'restore denied' };
          }
          deviceAcls.set(args[1], args[0].slice('--set='.length).split(','));
        }
        if (command === tools.userdel) {
          const persisted = JSON.parse(await fs.readFile(recordPath, 'utf8')) as {
            vmmIdentity: { aclPaths: string[] };
          };
          expect(persisted.vmmIdentity.aclPaths).toEqual(['/dev/kvm', '/dev/net/tun']);
          expect(deviceAcls.get('/dev/kvm')).toEqual(runnerBaseline);
          deviceAcls.set('/dev/kvm', [...maskOnly]);
          userExists = false;
        }
        if (command === tools.groupdel) {
          if (outcome !== 'success') return { exitCode: 1, stdout: '', stderr: 'group busy' };
          groupExists = false;
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      });
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ run }));
      const handle = await registry.createPending(paths, process.execPath, tools.ip);
      const snapshot = path.join(paths.runBaseDir, 'trusted-artifacts', 'run-snapshot');
      await fs.mkdir(snapshot, { recursive: true });
      await handle.captureArtifactSnapshot(snapshot);
      await handle.prepareVmmAccount(account);
      await handle.captureVmmIdentity({ name: account, uid: 23001, gid: 23002 });
      await handle.prepareVmmAcl('/dev/kvm', runnerBaseline);
      await handle.prepareVmmAcl('/dev/net/tun', runnerBaseline);
      await handle.releaseVmmAcl('/dev/kvm');
      await handle.releaseVmmAcl('/dev/net/tun');
      harness.state.ownerStartTime = '2000';

      const recovery = registry.reapPending(tools.ip, '/usr/bin/umount', tools);
      if (outcome === 'success') {
        await recovery;
      } else {
        await expect(recovery).rejects.toThrow(outcome === 'groupdel failure'
          ? /group busy/
          : /group busy.*final ACL restoration also failed.*restore denied/);
      }
      expect(await registry.hasPendingRecord(paths.runId)).toBe(outcome !== 'success');

      expect(run).toHaveBeenCalledWith(tools.setfacl, [
        `--set=${runnerBaseline.join(',')}`,
        '/dev/kvm',
      ]);
      expect(deviceAcls.get('/dev/kvm')).toEqual(
        outcome === 'groupdel and restore failure' ? maskOnly : runnerBaseline,
      );
      expect(deviceAcls.get('/dev/net/tun')).toEqual(runnerBaseline);
      expect(run).toHaveBeenCalledWith(tools.userdel, [account]);
      expect(run).toHaveBeenCalledWith(tools.groupdel, [account]);
      await expect(fs.access(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('requires root and refuses to replace an existing run record', async () => {
      const paths = harness.runPaths('exclusive-record');
      const plan = harness.networkPlan(paths.runId);
      await expect(new DurableCloudHypervisorCleanupRegistry(
        harness.dependencies({ effectiveUid: 1000 }),
      ).create(paths, plan, process.execPath, '/usr/bin/ip')).rejects.toThrow(
        /requires effective uid 0/,
      );

      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies());
      await registry.create(paths, plan, process.execPath, '/usr/bin/ip');
      await expect(registry.create(paths, plan, process.execPath, '/usr/bin/ip')).rejects.toThrow(
        /Cleanup record already exists/,
      );
    });

    it('preserves the publication error when temporary-file cleanup also races', async () => {
      const paths = harness.runPaths('publication-failure');
      const link = jest.fn(async () => {
        throw Object.assign(new Error('filesystem denied link'), { code: 'EPERM' });
      }) as typeof fs.link;
      const unlink = jest.fn(async () => {
        throw Object.assign(new Error('temporary file already gone'), { code: 'ENOENT' });
      }) as typeof fs.unlink;
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ link, unlink }));

      await expect(registry.create(
        paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip',
      )).rejects.toThrow(/filesystem denied link/);
      expect((await fs.readdir(path.join(harness.temporaryRoot, 'pending-cleanup')))).toHaveLength(1);
    });
  });
});
