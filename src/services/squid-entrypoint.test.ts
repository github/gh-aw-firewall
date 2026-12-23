import { execFileSync } from 'child_process';
import {
  buildSquidChownPreflight,
  buildSquidDropToProxy,
  buildSquidEntrypoint,
  buildSquidSniGuardInit,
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
});
