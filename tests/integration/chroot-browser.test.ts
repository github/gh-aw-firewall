import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { createRunner } from '../fixtures/awf-runner';
import { cleanup } from '../fixtures/cleanup';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getRealUserHome } from '../../src/host-identity';

describe('Browser launch with chroot-staged libraries', () => {
  let configHome: string;

  beforeAll(async () => {
    await cleanup(false);
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-browser-home-'));
    fs.writeFileSync(path.join(configHome, 'host-config-sentinel'), 'do not copy');
  });

  afterAll(async () => {
    await cleanup(false);
    fs.rmSync(configHome, { recursive: true, force: true });
  });

  test.each([false, true])('launches Chrome with a masked runner audio-library path: %s', async (maskAudioLibraryPath) => {
    const result = await createRunner().run(`
      set -eu
      test "$(id -u)" -ne 0
      test -n "$CHROME_CONFIG_HOME"
      test "$(stat -c %a "$CHROME_CONFIG_HOME")" = 700
      test ! -e "$CHROME_CONFIG_HOME/host-config-sentinel"
      touch "$CHROME_CONFIG_HOME/write-probe"
      rm "$CHROME_CONFIG_HOME/write-probe"
      if touch "$HOME/.config/write-probe" 2>/dev/null; then exit 1; fi
      if mkdir "$HOME/.config/composer" 2>/dev/null; then exit 1; fi
      ${maskAudioLibraryPath ? 'test -n "${LD_LIBRARY_PATH:-}"' : ''}
      getconf GNU_LIBC_VERSION
      gio version
      ldd /opt/google/chrome/chrome
      /opt/google/chrome/chrome --headless --no-sandbox --disable-dev-shm-usage \
        --dump-dom 'data:text/html,<title>awf-browser-abi</title>'
    `, {
      allowDomains: ['localhost'],
      skipPull: true,
      logLevel: 'debug',
      timeout: 120000,
      // Protect a missing direct child so AWF cannot reserve an intermediate
      // directory and leave the rest of the config bind writable.
      env: { PATH: `${configHome}/composer:${process.env.PATH}` },
      cliEnv: { CHROME_CONFIG_HOME: '' },
      // Mask the payload's /usr path while leaving the runner's /lib alias
      // available; fallback staging must not replace that native library.
      volumeMounts: [
        `${configHome}:${getRealUserHome()}/.config:rw`,
        ...(maskAudioLibraryPath ? ['/dev/null:/usr/lib/x86_64-linux-gnu/libasound.so.2:ro'] : []),
      ],
    });

    expect(result).toEqual(expect.objectContaining({ exitCode: 0, timedOut: false }));
    expect(result.stderr).not.toMatch(/version [`']GLIBC_[\d.]+['`] not found/);
    expect(result.stdout).not.toContain('=> not found');
    expect(result.stdout).toMatch(/libasound\.so\.2 => \/(?:usr\/)?lib\//);
    expect(result.stdout).toMatch(/libc\.so\.6 => \/(?:usr\/)?lib\//);
    expect(result.stdout).toContain('<title>awf-browser-abi</title>');
    expect(result.stderr).toMatch(/Protecting host executable path .*\/composer makes bind .*read-only/);
  }, 180000);
});
