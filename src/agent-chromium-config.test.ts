import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

describe('agent Chromium configuration', () => {
  const entrypoint = path.resolve(__dirname, '../containers/agent/entrypoint.sh');
  let directory: string;
  const privateDirectories: string[] = [];

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-chromium-test-'));
  });

  afterEach(() => {
    fs.chmodSync(directory, 0o700);
    for (const root of [directory, ...privateDirectories.splice(0)]) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function configure(env: NodeJS.ProcessEnv = {}) {
    return spawnSync('/bin/bash', ['-c', [
      'source containers/agent/lib/agent-config.sh',
      'configure_chromium_config || exit 1',
      'printf "%s\\n" "$CHROME_CONFIG_HOME"',
    ].join('\n')], {
      cwd: path.resolve(__dirname, '..'),
      encoding: 'utf8',
      env: { ...process.env, CHROME_CONFIG_HOME: '', XDG_CONFIG_HOME: '', ...env },
    });
  }

  it('creates a unique private default independent of home, XDG and TMPDIR', () => {
    for (let i = 0; i < 2; i++) {
      const result = configure({ HOME: '/nonexistent/home', TMPDIR: '/nonexistent/temp' });
      expect(result.status).toBe(0);
      const root = result.stdout.trim();
      privateDirectories.push(root);
      expect(root).toMatch(/^\/tmp\/awf-chromium\.[a-zA-Z0-9]+$/);
      expect(fs.statSync(root).mode & 0o777).toBe(0o700);
      expect(fs.statSync(root).uid).toBe(process.getuid!());
      expect(fs.readdirSync(root)).toEqual([]);
    }
    expect(privateDirectories[0]).not.toBe(privateDirectories[1]);
  });

  it('runs the command without a Chrome override when private /tmp is unwritable', () => {
    const result = spawnSync('/bin/bash', ['-ec', [
      'source containers/agent/lib/agent-config.sh',
      'unset CHROME_CONFIG_HOME',
      'mktemp() { return 1; }',
      'configure_chromium_config || exit 1',
      'printf "started:%s" "${CHROME_CONFIG_HOME-unset}"',
    ].join('\n')], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('started:unset');
  });

  it('preserves explicit Chrome configuration, including spaces and shell metacharacters', () => {
    const root = path.join(directory, 'chrome $state;data');
    const result = configure({ CHROME_CONFIG_HOME: root, XDG_CONFIG_HOME: '/nonexistent/xdg' });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(root);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('uses system utilities without changing the command PATH', () => {
    for (const override of ['', path.join(directory, 'configured')]) {
      const result = spawnSync('/bin/bash', ['-c', [
        'source containers/agent/lib/agent-config.sh',
        'PATH=/nonexistent',
        'configure_chromium_config || exit 1',
        'printf "%s\\n%s\\n" "$CHROME_CONFIG_HOME" "$PATH"',
      ].join('\n')], {
        cwd: path.resolve(__dirname, '..'),
        encoding: 'utf8',
        env: { ...process.env, CHROME_CONFIG_HOME: override },
      });
      expect(result.status).toBe(0);
      const [root, commandPath] = result.stdout.trim().split('\n');
      if (!override) privateDirectories.push(root);
      else expect(root).toBe(override);
      expect(fs.readdirSync(root)).toEqual([]);
      expect(commandPath).toBe('/nonexistent');
    }
  });

  it('uses browser-private storage without redirecting XDG configuration for other tools', () => {
    const result = configure({ XDG_CONFIG_HOME: '/nonexistent/xdg' });
    expect(result.status).toBe(0);
    const root = result.stdout.trim();
    privateDirectories.push(root);
    expect(root).toMatch(/^\/tmp\/awf-chromium\./);
  });

  it('rejects relative Chrome configuration with an actionable diagnostic', () => {
    const result = configure({ CHROME_CONFIG_HOME: 'relative/path' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('must be an absolute writable directory inside the sandbox');
    expect(result.stderr).toContain('--env CHROME_CONFIG_HOME=');
  });

  it('rejects a file instead of silently switching a configured location', () => {
    const file = path.join(directory, 'config-file');
    fs.writeFileSync(file, 'unchanged');
    expect(configure({ CHROME_CONFIG_HOME: file }).status).toBe(1);
    expect(fs.readFileSync(file, 'utf8')).toBe('unchanged');
  });

  it('checks actual write access as the command user', () => {
    fs.chmodSync(directory, 0o555);
    const result = configure({ CHROME_CONFIG_HOME: directory });
    // Root bypasses DAC; the non-root integration covers a read-only mount.
    expect(result.status).toBe(process.getuid!() === 0 ? 0 : 1);
    expect(fs.statSync(directory).mode & 0o777).toBe(0o555);
  });

  it('emits initialization after the chroot identity overrides and before the user command', () => {
    const root = path.join(directory, 'host');
    fs.mkdirSync(path.join(root, 'run'), { recursive: true });
    const source = fs.readFileSync(path.join(path.dirname(entrypoint), 'lib/chroot-env.sh'), 'utf8')
      .replace(/\/host/g, '${TEST_HOST_ROOT}');
    fs.writeFileSync(path.join(directory, 'chroot-env.sh'), source);
    fs.copyFileSync(path.join(path.dirname(entrypoint), 'lib/agent-config.sh'), path.join(directory, 'agent-config.sh'));
    const result = spawnSync('/bin/bash', ['-c', [
      'source ./agent-config.sh',
      'source ./chroot-env.sh',
      'SCRIPT_FILE=/run/command.sh',
      'CHROOT_HOME_OVERRIDE=/sandbox/home',
      'build_path_script /bin/echo user-command',
    ].join('\n')], { cwd: directory, encoding: 'utf8', env: { ...process.env, TEST_HOST_ROOT: root } });
    expect(result.status).toBe(0);
    const script = fs.readFileSync(path.join(root, 'run/command.sh'), 'utf8');
    expect(script.indexOf('configure_chromium_config || exit 1'))
      .toBeGreaterThan(script.indexOf('export HOME='));
    expect(script.indexOf('configure_chromium_config || exit 1'))
      .toBeLessThan(script.indexOf('/bin/echo user-command'));
  });
});
