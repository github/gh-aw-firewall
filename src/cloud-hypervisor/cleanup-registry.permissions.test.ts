import { promises as fs } from 'fs';
import * as path from 'path';
import { DurableCloudHypervisorCleanupRegistry } from './cleanup-registry';
import { type CleanupRegistryTestHarness, useCleanupRegistryTestHarness } from './cleanup-registry.test-utils';

describe('DurableCloudHypervisorCleanupRegistry orchestration', () => {
  let harness: CleanupRegistryTestHarness;
  useCleanupRegistryTestHarness(value => { harness = value; });

  describe('permissions and fallback executor behavior', () => {
    it('rejects unsafe registry and record permissions', async () => {
      const unsafeRoot = path.join(harness.temporaryRoot, 'unsafe');
      const unsafeRegistry = path.join(unsafeRoot, 'pending-cleanup');
      await fs.mkdir(unsafeRegistry, { recursive: true, mode: 0o755 });
      await expect(new DurableCloudHypervisorCleanupRegistry(
        harness.dependencies({ rootDirectory: unsafeRoot }),
      ).reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /unsafe ownership or mode/,
      );

      const paths = harness.runPaths('unsafe-record');
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies());
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
      await fs.chmod(path.join(harness.temporaryRoot, 'pending-cleanup', 'unsafe-record.json'), 0o644);
      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /not a root-owned mode-0600 regular file/,
      );
    });

    it('runs identity-validated deletion through the default argv-only executor', async () => {
      const paths = harness.runPaths('default-executor');
      const plan = harness.networkPlan(paths.runId);
      const executable = path.join(harness.temporaryRoot, 'fake-ip.js');
      await fs.writeFile(executable, [
        '#!/bin/sh',
        'for name do :; done',
        'case " $* " in *" -json "*) printf \'[{"ifname":"%s","ifindex":42}]\' "$name";; esac',
        '',
      ].join('\n'), { mode: 0o700 });
      const base = harness.dependencies();
      const registry = new DurableCloudHypervisorCleanupRegistry({
        ...base,
        run: undefined,
      });
      const handle = await registry.create(paths, plan, process.execPath, executable);
      await handle.captureNetworkResource('hostVeth');
      harness.state.ownerStartTime = '2000';

      await expect(registry.reapPending(executable, '/usr/bin/umount')).rejects.toThrow(
        /stale cleanup is incomplete/,
      );
    });

    it('reaps an expired browser-enclave record and rejects workload identity mismatch', async () => {
      const paths = harness.runPaths('expired-browser-run');
      paths.workloadIdentity = {
        kind: 'browser-enclave',
        ownerId: 'browser',
        invocationId: 'expired-browser-run',
      };
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies());
      await fs.mkdir(paths.runDirectory, { recursive: true, mode: 0o700 });
      const handle = await registry.createPending(paths, process.execPath, '/usr/bin/ip');
      await handle.captureRunDirectory();
      const recordPath = path.join(harness.temporaryRoot, 'pending-cleanup', 'expired-browser-run.json');
      await expect(fs.access(recordPath)).resolves.toBeUndefined();

      await expect(
        registry.reapExpiredServerRun('expired-browser-run', Date.now() - 1000, '/usr/bin/ip', '/usr/bin/umount'),
      ).rejects.toThrow(/server cleanup identity mismatch/);

      await expect(
        registry.reapExpiredBrowserRun('expired-browser-run', Date.now() - 1000, '/usr/bin/ip', '/usr/bin/umount'),
      ).resolves.toBe(true);
      await expect(fs.access(recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });
});
