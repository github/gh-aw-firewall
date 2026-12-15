import { execFileSync } from 'child_process';
import { once } from 'events';
import { join } from 'path';
import type { CloudHypervisorNonDockerHostToolPaths } from '../cloud-hypervisor/preflight';
import { startExpiryWatchdog } from './server-expiry-watchdog';

describe('packaged server expiry watchdog', () => {
  it('loads the bundled cleanup registry before reporting readiness', async () => {
    const root = join(__dirname, '../..');
    execFileSync('npm', ['run', 'build:bundle'], { cwd: root, timeout: 120_000 });

    const target = { endpoint: 'unix:///var/run/docker.sock' };
    const tools = { ip: '/trusted/ip', umount: '/trusted/umount' } as CloudHypervisorNonDockerHostToolPaths;
    const expiresAt = Date.now() + 60_000;
    const bundle = join(root, 'release', 'awf-bundle.js');

    await expect(startExpiryWatchdog('test', expiresAt, target, `${bundle}.missing`, tools))
      .rejects.toThrow('exited before readiness');

    const child = await startExpiryWatchdog('test', expiresAt, target, bundle, tools);
    try {
      expect(child.pid).toBeDefined();
      expect(child.exitCode).toBeNull();
    } finally {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }, 150_000);
});
