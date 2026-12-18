import { execFileSync } from 'child_process';
import { once } from 'events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { CloudHypervisorNonDockerHostToolPaths } from '../cloud-hypervisor/preflight';
import { startExpiryWatchdog } from './server-expiry-watchdog';

describe('packaged server expiry watchdog', () => {
  it('attempts browser cleanup first and retries both reapers after failures', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'awf-watchdog-'));
    const registryModule = join(directory, 'registry.js');
    const logPath = join(directory, 'reapers.log');
    const browserMarkerPath = join(directory, 'browser-failed');
    const serverMarkerPath = join(directory, 'server-failed');
    const previousLogPath = process.env.AWF_EXPIRY_WATCHDOG_TEST_LOG;
    const previousBrowserMarkerPath = process.env.AWF_EXPIRY_WATCHDOG_TEST_BROWSER_MARKER;
    const previousServerMarkerPath = process.env.AWF_EXPIRY_WATCHDOG_TEST_SERVER_MARKER;
    writeFileSync(registryModule, `
const fs = require('fs');
class Registry {
  async reapExpiredBrowserRun() {
    fs.appendFileSync(process.env.AWF_EXPIRY_WATCHDOG_TEST_LOG, 'browser\\n');
    if (!fs.existsSync(process.env.AWF_EXPIRY_WATCHDOG_TEST_BROWSER_MARKER)) {
      fs.writeFileSync(process.env.AWF_EXPIRY_WATCHDOG_TEST_BROWSER_MARKER, 'failed once');
      throw new Error('simulated browser cleanup failure');
    }
    return false;
  }
  async reapExpiredServerRun() {
    fs.appendFileSync(process.env.AWF_EXPIRY_WATCHDOG_TEST_LOG, 'server\\n');
    if (!fs.existsSync(process.env.AWF_EXPIRY_WATCHDOG_TEST_SERVER_MARKER)) {
      fs.writeFileSync(process.env.AWF_EXPIRY_WATCHDOG_TEST_SERVER_MARKER, 'failed once');
      throw new Error('simulated server cleanup failure');
    }
    return false;
  }
}
module.exports = { DurableCloudHypervisorCleanupRegistry: Registry };
`);
    process.env.AWF_EXPIRY_WATCHDOG_TEST_LOG = logPath;
    process.env.AWF_EXPIRY_WATCHDOG_TEST_BROWSER_MARKER = browserMarkerPath;
    process.env.AWF_EXPIRY_WATCHDOG_TEST_SERVER_MARKER = serverMarkerPath;

    let child: Awaited<ReturnType<typeof startExpiryWatchdog>> | undefined;
    try {
      const tools = { ip: '/trusted/ip', umount: '/trusted/umount' } as CloudHypervisorNonDockerHostToolPaths;
      child = await startExpiryWatchdog(
        'server-run',
        Date.now() - 1,
        { endpoint: 'unix:///var/run/docker.sock' },
        registryModule,
        tools,
        'browser-run',
      );
      const deadline = Date.now() + 20_000;
      let attempts: string[] = [];
      while (attempts.length < 4 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
        if (!existsSync(logPath)) continue;
        attempts = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
      }
      expect(attempts.slice(0, 4)).toEqual(['browser', 'server', 'browser', 'server']);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
      if (previousLogPath === undefined) delete process.env.AWF_EXPIRY_WATCHDOG_TEST_LOG;
      else process.env.AWF_EXPIRY_WATCHDOG_TEST_LOG = previousLogPath;
      if (previousBrowserMarkerPath === undefined) delete process.env.AWF_EXPIRY_WATCHDOG_TEST_BROWSER_MARKER;
      else process.env.AWF_EXPIRY_WATCHDOG_TEST_BROWSER_MARKER = previousBrowserMarkerPath;
      if (previousServerMarkerPath === undefined) delete process.env.AWF_EXPIRY_WATCHDOG_TEST_SERVER_MARKER;
      else process.env.AWF_EXPIRY_WATCHDOG_TEST_SERVER_MARKER = previousServerMarkerPath;
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);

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
