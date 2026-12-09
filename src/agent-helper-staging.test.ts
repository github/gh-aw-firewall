import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const agentDirectory = path.resolve(__dirname, '../containers/agent');
const entrypointSource = [
  fs.readFileSync(path.join(agentDirectory, 'entrypoint.sh'), 'utf8'),
  ...fs.readdirSync(path.join(agentDirectory, 'lib')).filter((name) => name.endsWith('.sh'))
    .map((name) => fs.readFileSync(path.join(agentDirectory, 'lib', name), 'utf8')),
].join('\n');

/**
 * AWF stages several helpers on the host side of the chroot before the agent
 * runs: the one-shot-token LD_PRELOAD library, the gh CLI proxy wrapper, the
 * Claude key helper and CA bundles.
 *
 * These used to live under `/tmp/awf-lib`. That is a bind mount of the host's
 * `/tmp`, so `filesystem.allowWrite` can narrow it to read-only, at which point
 * every one of those copies fails. The failures were swallowed, silently
 * disabling security controls while the run appeared healthy.
 *
 * They now stage under `/run/awf-lib`, which lives on the container's own
 * writable rootfs and is therefore never affected by a user write policy.
 */
describe('agent helper staging location', () => {
  it('never stages helpers under the host-bound /tmp', () => {
    expect(entrypointSource).not.toContain('/tmp/awf-lib');
  });

  it('stages helpers under /run/awf-lib on both sides of the chroot', () => {
    expect(entrypointSource).toContain('mkdir -p /host/run/awf-lib');
    expect(entrypointSource).toContain('/host/run/awf-lib/one-shot-token.so');
    expect(entrypointSource).toContain('/host/run/awf-lib/gh');
  });

  it('puts the staging directory on PATH so the gh wrapper shadows the host gh', () => {
    expect(entrypointSource).toContain('export AWF_HOST_PATH="/run/awf-lib:${AWF_HOST_PATH:-$PATH}"');
    expect(entrypointSource).toContain('export PATH="/run/awf-lib:${PATH}"');
  });

  it('cleans up the staging directory at its new location', () => {
    expect(entrypointSource).toContain('rm -rf /run/awf-lib');
  });

  it('no longer claims /tmp is always writable', () => {
    expect(entrypointSource).not.toContain('/tmp is mounted read-write in chroot mode');
    expect(entrypointSource).not.toMatch(/\/tmp\/awf-lib\/ \(always writable\)/);
  });

  describe('copy_preload_libs() behaviour', () => {
    const stagingSource = fs.readFileSync(path.join(agentDirectory, 'lib', 'chroot-staging.sh'), 'utf8');
    let directory: string;
    let host: string;
    let library: string;
    let chrootLog: string;
    let fixture: string;

    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-preload-'));
      host = path.join(directory, 'host');
      library = path.join(directory, 'usr', 'local', 'lib', 'one-shot-token.so');
      chrootLog = path.join(directory, 'chroot.log');
      fixture = path.join(directory, 'chroot-staging.sh');
      fs.mkdirSync(host);
      // Redirect the host root and the shipped library to the temp fixture.
      fs.writeFileSync(fixture, stagingSource
        .split('/host').join(host)
        .split('/usr/local/lib/one-shot-token.so').join(library));
    });

    afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

    function shipLibrary() {
      fs.mkdirSync(path.dirname(library), { recursive: true });
      fs.writeFileSync(library, 'one-shot-token-library');
    }

    function run(env: Record<string, string> = {}) {
      return spawnSync('/bin/bash', ['-c', [
        'set -e',
        'source "$1"',
        'chroot() { printf "%s\\n" "$*" >> "$AWF_TEST_CHROOT_LOG"; return "$AWF_TEST_PROBE_STATUS"; }',
        'cp() { [ "$AWF_TEST_FAIL" = cp ] && return 1; command cp "$@"; }',
        'mkdir() { [ "$AWF_TEST_FAIL" = mkdir ] && return 1; command mkdir "$@"; }',
        'copy_preload_libs',
        'printf "lib=%s\\n" "$ONE_SHOT_TOKEN_LIB"',
      ].join('\n'), 'preload-test', fixture], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          AWF_TEST_CHROOT_LOG: chrootLog,
          AWF_TEST_PROBE_STATUS: '0',
          AWF_TEST_FAIL: '',
          ...env,
        },
      });
    }

    it('stages the library where the chroot sees it and enables LD_PRELOAD after a successful probe', () => {
      shipLibrary();
      const result = run();
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/^lib=\/run\/awf-lib\/one-shot-token\.so$/m);
      expect(fs.readFileSync(path.join(host, 'run/awf-lib/one-shot-token.so'), 'utf8'))
        .toBe('one-shot-token-library');
      expect(fs.readFileSync(chrootLog, 'utf8')).toContain('LD_PRELOAD=/run/awf-lib/one-shot-token.so');
    });

    it('keeps running without token protection and removes the staged copy when the probe cannot load', () => {
      shipLibrary();
      const result = run({ AWF_TEST_PROBE_STATUS: '1' });
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/^lib=$/m);
      expect(result.stdout).toContain('host libc incompatibility');
      expect(fs.existsSync(path.join(host, 'run/awf-lib/one-shot-token.so'))).toBe(false);
    });

    it('does nothing when the image ships no library', () => {
      const result = run();
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/^lib=$/m);
      expect(fs.existsSync(path.join(host, 'run'))).toBe(false);
      expect(fs.existsSync(chrootLog)).toBe(false);
    });

    it.each([
      ['cp', 'Could not copy one-shot-token library to /run/awf-lib'],
      ['mkdir', 'Could not create /run/awf-lib directory'],
    ])('refuses to start when %s fails while staging the library', (failure, message) => {
      shipLibrary();
      const result = run({ AWF_TEST_FAIL: failure });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(result.stderr).toContain('Refusing to start without one-shot token protection');
      expect(fs.existsSync(chrootLog)).toBe(false);
    });
  });

  describe('fail-closed behaviour', () => {
    it('refuses to start with an unmediated gh CLI when the proxy is enabled', () => {
      const occurrences = entrypointSource.match(
        /Refusing to start with an unmediated gh CLI/g,
      ) ?? [];

      // Once for the chroot path, once for the non-chroot path.
      expect(occurrences).toHaveLength(2);
      expect(entrypointSource).not.toContain('[entrypoint][WARN] Could not install gh CLI proxy wrapper');
    });
  });
});
