import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildSquidCaKeyInit,
  buildSquidChownPreflight,
  buildSquidDropToProxy,
  buildSquidEntrypoint,
  buildSquidSniGuardInit,
  SQUID_CA_KEY_PATH,
  SQUID_CA_KEY_SOURCE,
} from './squid-entrypoint';
import { SQUID_LOG_FILES } from './squid-service';

describe('Squid entrypoint builders', () => {
  it('drops privileges with exec before running the proxy command', () => {
    expect(buildSquidDropToProxy()).toBe('exec su -s /bin/bash proxy -c');
  });

  it.each([false, true])('assembles valid shell with config injection: %s', (injectConfig) => {
    const entrypoint = buildSquidEntrypoint(SQUID_LOG_FILES, injectConfig);

    expect(entrypoint).toContain(
      `${buildSquidChownPreflight(SQUID_LOG_FILES)} && ${buildSquidDropToProxy()} '`
    );
    expect(entrypoint.endsWith("rm -f /var/run/squid/squid.pid && exec /usr/local/bin/entrypoint.sh'")).toBe(true);
    expect(entrypoint.includes('$$AWF_SQUID_CONFIG_B64')).toBe(injectConfig);
    expect(entrypoint.includes(buildSquidSniGuardInit())).toBe(injectConfig);
    expect(() => execFileSync('/bin/bash', ['-n', '-c', entrypoint.replace(/\$\$/g, '$')])).not.toThrow();
    const proxyCommand = entrypoint.split(`${buildSquidDropToProxy()} '`)[1].slice(0, -1);
    expect(() => execFileSync('/bin/bash', ['-n', '-c', proxyCommand.replace(/\$\$/g, '$')])).not.toThrow();
  });

  it('propagates SNI guard initialization failure before starting Squid', () => {
    expect(() => execFileSync('/bin/bash', ['-c',
      'grep() { return 0; }; openssl() { return 42; }; ' +
      buildSquidSniGuardInit() + ' && echo started',
    ], { stdio: 'pipe' })).toThrow(expect.objectContaining({ status: 42 }));
  });

  it('stages the key privately and fails closed if the source cannot be read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squid-key-test-'));
    const source = path.join(dir, 'source');
    const target = path.join(dir, 'target');
    const stage = buildSquidCaKeyInit()
      .replace('-o proxy -g proxy', `-o ${process.getuid!()} -g ${process.getgid!()}`)
      .replace(SQUID_CA_KEY_SOURCE, '"$SOURCE"')
      .replace(SQUID_CA_KEY_PATH, '"$TARGET"');
    const env = { ...process.env, SOURCE: source, TARGET: target };
    try {
      fs.writeFileSync(source, 'test key', { mode: 0o600 });
      execFileSync('/bin/bash', ['-c', stage], { env });
      expect(fs.readFileSync(target, 'utf8')).toBe('test key');
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
      fs.unlinkSync(source);
      expect(() => execFileSync('/bin/bash', ['-c', `${stage} && echo started`], { env, stdio: 'pipe' })).toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('stages the CA key before dropping privileges, config injection: %s', injectConfig => {
    const entrypoint = buildSquidEntrypoint(SQUID_LOG_FILES, injectConfig, true);
    expect(entrypoint).toContain(`${buildSquidCaKeyInit()} && ${buildSquidDropToProxy()}`);
    expect(() => execFileSync('/bin/bash', ['-n', '-c', entrypoint.replace(/\$\$/g, '$')])).not.toThrow();
  });
});
