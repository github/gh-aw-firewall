import { promises as fs, type PathLike } from 'fs';
import * as path from 'path';
import { DurableCloudHypervisorCleanupRegistry } from './cleanup-registry';
import { type CleanupRegistryTestHarness, useCleanupRegistryTestHarness } from './cleanup-registry.test-utils';

describe('DurableCloudHypervisorCleanupRegistry orchestration', () => {
  let harness: CleanupRegistryTestHarness;
  useCleanupRegistryTestHarness(value => { harness = value; });

  describe('stale ownership and claim orchestration', () => {
    it('retains a stale record when a prepared process identity was never committed', async () => {
      const paths = harness.runPaths('pending-process');
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies());
      const handle = await registry.create(
        paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip',
      );
      await handle.prepareProcess('worker', process.execPath, '/sock');
      harness.state.ownerStartTime = '2000';

      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /launch identity was never committed/,
      );
      await expect(fs.access(
        path.join(harness.temporaryRoot, 'pending-cleanup', `${paths.runId}.json`),
      )).resolves.toBeUndefined();
    });

    it('skips a live owner so sibling runs cannot reap each other', async () => {
      const deps = harness.dependencies();
      const registry = new DurableCloudHypervisorCleanupRegistry(deps);
      const paths = harness.runPaths('active-run');
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');

      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).resolves.toBeUndefined();
      await expect(fs.access(
        path.join(harness.temporaryRoot, 'pending-cleanup', 'active-run.json'),
      )).resolves.toBeUndefined();
      expect(deps.kill).not.toHaveBeenCalled();
    });

    it('keeps a live owner active when its executable pathname was atomically replaced', async () => {
      const deps = harness.dependencies();
      const registry = new DurableCloudHypervisorCleanupRegistry(deps);
      const paths = harness.runPaths('upgraded-owner');
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
      harness.state.ownerExecutableLink = `${process.execPath} (deleted)`;

      await registry.reapPending('/usr/bin/ip', '/usr/bin/umount');

      await expect(fs.access(
        path.join(harness.temporaryRoot, 'pending-cleanup', 'upgraded-owner.json'),
      )).resolves.toBeUndefined();
      expect(deps.kill).not.toHaveBeenCalled();
    });

    it('reaps an abandoned pre-resource record after owner PID reuse', async () => {
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies());
      const paths = harness.runPaths('stale-run');
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
      harness.state.ownerStartTime = '2000';

      await registry.reapPending('/usr/bin/ip', '/usr/bin/umount');

      await expect(fs.access(
        path.join(harness.temporaryRoot, 'pending-cleanup', 'stale-run.json'),
      )).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('atomically takes over and removes a stale cleanup claim', async () => {
      const paths = harness.runPaths('stale-claim');
      const recordPath = path.join(harness.temporaryRoot, 'pending-cleanup', 'stale-claim.json');
      const claimedPath = `${recordPath}.lock-claimed-owner`;
      const unlink: typeof fs.unlink = (async (filePath: PathLike) => {
        if (String(filePath) === claimedPath) {
          await fs.unlink(filePath);
          throw Object.assign(new Error('claim already released'), { code: 'ENOENT' });
        }
        return fs.unlink(filePath);
      }) as typeof fs.unlink;
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ unlink }));
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
      const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as { owner: unknown };
      await fs.writeFile(`${recordPath}.lock`, `${JSON.stringify(record.owner)}\n`, { mode: 0o600 });
      harness.state.ownerStartTime = '2000';

      await registry.reapPending('/usr/bin/ip', '/usr/bin/umount');

      const names = await fs.readdir(path.dirname(recordPath));
      expect(names.filter((name) => name.startsWith('stale-claim.json'))).toEqual([]);
    });

    it('abandons takeover if the existing claim lock inode changes', async () => {
      const paths = harness.runPaths('claim-inode-race');
      const recordPath = path.join(harness.temporaryRoot, 'pending-cleanup', `${paths.runId}.json`);
      const lockPath = `${recordPath}.lock`;
      const base = harness.dependencies();
      const baseLstat = base.lstat as typeof fs.lstat;
      let lockStats = 0;
      const lstat: typeof fs.lstat = (async (filePath: PathLike, options?: unknown) => {
        const value = await baseLstat(filePath, options as never);
        if (
          String(filePath) === lockPath &&
          (options as { bigint?: boolean } | undefined)?.bigint &&
          ++lockStats === 2
        ) {
          return Object.assign(value, { ino: BigInt(value.ino) + 1n });
        }
        return value;
      }) as typeof fs.lstat;
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ lstat }));
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
      const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as { owner: unknown };
      await fs.writeFile(lockPath, JSON.stringify(record.owner), { mode: 0o600 });
      harness.state.ownerStartTime = '2000';

      await registry.reapPending('/usr/bin/ip', '/usr/bin/umount');

      await expect(fs.access(recordPath)).resolves.toBeUndefined();
    });

    it('fails closed on a corrupted renamed cleanup claim', async () => {
      const paths = harness.runPaths('corrupt-renamed-claim');
      const recordPath = path.join(harness.temporaryRoot, 'pending-cleanup', `${paths.runId}.json`);
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies());
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
      await fs.writeFile(`${recordPath}.lock-claimed-corrupt`, '{', { mode: 0o600 });
      harness.state.ownerStartTime = '2000';

      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /cleanup claim is unreadable/,
      );
    });

    it('surfaces failure to release a newly acquired cleanup claim', async () => {
      const paths = harness.runPaths('claim-release-failure');
      const lockPath = path.join(
        harness.temporaryRoot,
        'pending-cleanup',
        `${paths.runId}.json.lock`,
      );
      const unlink: typeof fs.unlink = (async (filePath: PathLike) => {
        if (String(filePath) === lockPath) {
          throw Object.assign(new Error('claim release denied'), { code: 'EPERM' });
        }
        return fs.unlink(filePath);
      }) as typeof fs.unlink;
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ unlink }));
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
      harness.state.ownerStartTime = '2000';

      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /claim release denied/,
      );
    });

    it('surfaces failure to discard a stale renamed cleanup claim', async () => {
      const paths = harness.runPaths('stale-renamed-release');
      const recordPath = path.join(harness.temporaryRoot, 'pending-cleanup', `${paths.runId}.json`);
      const claimPath = `${recordPath}.lock-claimed-stale`;
      const unlink: typeof fs.unlink = (async (filePath: PathLike) => {
        if (String(filePath) === claimPath) {
          throw Object.assign(new Error('stale claim removal denied'), { code: 'EPERM' });
        }
        return fs.unlink(filePath);
      }) as typeof fs.unlink;
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ unlink }));
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
      const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as {
        owner: Record<string, unknown>;
      };
      await fs.writeFile(claimPath, JSON.stringify({
        ...record.owner,
        pid: 9999,
        startTime: '9999',
      }), { mode: 0o600 });
      harness.state.ownerStartTime = '2000';

      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /stale claim removal denied/,
      );
    });

    it('honors active renamed claims and removes stale renamed claims', async () => {
      const paths = harness.runPaths('renamed-claim');
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies());
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
      const recordPath = path.join(harness.temporaryRoot, 'pending-cleanup', 'renamed-claim.json');
      const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as {
        owner: Record<string, unknown>;
      };
      const claimPath = `${recordPath}.lock-claimed-active`;
      await fs.writeFile(claimPath, JSON.stringify({
        ...record.owner,
        pid: 5000,
        startTime: '5000',
        networkNamespace: harness.state.daemonNamespace,
      }), { mode: 0o600 });
      harness.state.ownerStartTime = '2000';

      await registry.reapPending('/usr/bin/ip', '/usr/bin/umount');
      await expect(fs.access(recordPath)).resolves.toBeUndefined();

      harness.state.daemonAlive = false;
      await registry.reapPending('/usr/bin/ip', '/usr/bin/umount');
      await expect(fs.access(recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(claimPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects unsafe or unreadable cleanup claims', async () => {
      for (const [runId, contents, mode, expected] of [
        ['unsafe-claim', '{}', 0o644, /claim has unsafe ownership or mode/],
        ['unreadable-claim', '{', 0o600, /claim is unreadable/],
      ] as const) {
        const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies());
        const paths = harness.runPaths(runId);
        await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
        await fs.writeFile(
          path.join(harness.temporaryRoot, 'pending-cleanup', `${runId}.json.lock`),
          contents,
          { mode },
        );
        harness.state.ownerStartTime = '2000';
        await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(expected);
        harness.state.ownerStartTime = '1000';
      }
    });

    it('leaves a stale record untouched when another reaper wins the takeover marker', async () => {
      const paths = harness.runPaths('claim-takeover-race');
      const link: typeof fs.link = (async (source: PathLike, destination: PathLike) => {
        if (String(destination).endsWith('.lock-claimed-owner')) {
          throw Object.assign(new Error('claimed'), { code: 'EEXIST' });
        }
        return fs.link(source, destination);
      }) as typeof fs.link;
      const unlink: typeof fs.unlink = (async (filePath: PathLike) => {
        if (String(filePath).includes('.lock-claimed-owner.tmp-')) {
          throw Object.assign(new Error('temporary marker gone'), { code: 'ENOENT' });
        }
        return fs.unlink(filePath);
      }) as typeof fs.unlink;
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ link, unlink }));
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
      const recordPath = path.join(harness.temporaryRoot, 'pending-cleanup', `${paths.runId}.json`);
      const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as { owner: unknown };
      await fs.writeFile(`${recordPath}.lock`, JSON.stringify(record.owner), { mode: 0o600 });
      harness.state.ownerStartTime = '2000';

      await registry.reapPending('/usr/bin/ip', '/usr/bin/umount');

      await expect(fs.access(recordPath)).resolves.toBeUndefined();
    });

    it('backs off when a live renamed claimant appears immediately after lock acquisition', async () => {
      const paths = harness.runPaths('late-renamed-claim');
      const recordPath = path.join(harness.temporaryRoot, 'pending-cleanup', `${paths.runId}.json`);
      const claim = { owner: undefined as Record<string, unknown> | undefined };
      const link: typeof fs.link = (async (source: PathLike, destination: PathLike) => {
        await fs.link(source, destination);
        if (String(destination) === `${recordPath}.lock` && claim.owner) {
          await fs.writeFile(
            `${recordPath}.lock-claimed-racer`,
            JSON.stringify(claim.owner),
            { mode: 0o600 },
          );
        }
      }) as typeof fs.link;
      const unlink: typeof fs.unlink = (async (filePath: PathLike) => {
        if (String(filePath) === `${recordPath}.lock`) {
          await fs.unlink(filePath);
          throw Object.assign(new Error('lock already removed'), { code: 'ENOENT' });
        }
        return fs.unlink(filePath);
      }) as typeof fs.unlink;
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ link, unlink }));
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
      const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as {
        owner: Record<string, unknown>;
      };
      claim.owner = {
        ...record.owner,
        pid: 5000,
        startTime: '5000',
        networkNamespace: harness.state.daemonNamespace,
      };
      harness.state.ownerStartTime = '2000';

      await registry.reapPending('/usr/bin/ip', '/usr/bin/umount');

      await expect(fs.access(recordPath)).resolves.toBeUndefined();
      await expect(fs.access(`${recordPath}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('fails visibly after a contended claim lock repeatedly vanishes', async () => {
      const paths = harness.runPaths('vanishing-claim');
      const recordPath = path.join(harness.temporaryRoot, 'pending-cleanup', `${paths.runId}.json`);
      const link: typeof fs.link = (async (source: PathLike, destination: PathLike) => {
        if (String(destination) === `${recordPath}.lock`) {
          throw Object.assign(new Error('contended'), { code: 'EEXIST' });
        }
        return fs.link(source, destination);
      }) as typeof fs.link;
      const registry = new DurableCloudHypervisorCleanupRegistry(harness.dependencies({ link }));
      await registry.create(paths, harness.networkPlan(paths.runId), process.execPath, '/usr/bin/ip');
      harness.state.ownerStartTime = '2000';

      await expect(registry.reapPending('/usr/bin/ip', '/usr/bin/umount')).rejects.toThrow(
        /could not atomically claim stale cleanup record/,
      );
    });
  });
});
