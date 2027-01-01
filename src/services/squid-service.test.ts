import { generateDockerCompose, WrapperConfig, baseConfig, mockNetworkConfig, useTempWorkDir } from './service-test-setup.test-utils';
import { SQUID_LOG_FILES } from './squid-service';
import { SQUID_CA_KEY_DIR, SQUID_CA_KEY_SOURCE } from './squid-entrypoint';
import { generateSquidConfig } from '../squid-config';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

// Create mock functions (must remain per-file — jest.mock() is hoisted before imports)

// Mock execa module
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('../test-helpers/mock-execa.test-utils').execaMockFactory());

let mockConfig: WrapperConfig;

describe('squid service', () => {
  useTempWorkDir(
    baseConfig,
    (config) => {
      mockConfig = config;
    },
    () => mockConfig
  );

    it.each([
      { name: 'without injected configuration', squidConfig: undefined },
      { name: 'with injected configuration', squidConfig: 'http_port 3128\n' },
    ])('preserves the complete entrypoint $name', ({ squidConfig }) => {
      const result = generateDockerCompose(mockConfig, mockNetworkConfig, undefined, squidConfig);

      expect(result.services['squid-proxy'].entrypoint).toMatchSnapshot();
    });

    it('treats empty config content like omitted config content', () => {
      const omitted = generateDockerCompose(mockConfig, mockNetworkConfig);
      const empty = generateDockerCompose(mockConfig, mockNetworkConfig, undefined, '');

      expect(empty.services['squid-proxy'].entrypoint).toEqual(omitted.services['squid-proxy'].entrypoint);
      expect(empty.services['squid-proxy'].environment).toEqual(omitted.services['squid-proxy'].environment);
    });

    it('should configure squid container correctly', () => {
      const result = generateDockerCompose(mockConfig, mockNetworkConfig);
      const squid = result.services['squid-proxy'];

      expect(squid.container_name).toBe('awf-squid');
      // squid.conf is NOT bind-mounted; it's injected via AWF_SQUID_CONFIG_B64 env var
      expect(squid.volumes).not.toContainEqual(expect.stringContaining('squid.conf'));
      expect(squid.volumes).toContain(`${mockConfig.workDir}/squid-logs:/var/log/squid:rw`);
      expect(squid.healthcheck).toBeDefined();
      expect(squid.healthcheck).toEqual({
        test: ['CMD', 'nc', '-z', 'localhost', '3128'],
        interval: '2s',
        timeout: '2s',
        retries: 10,
        start_period: '5s',
      });

      expect(squid.ports).toContain('3128:3128');
    });

    it('mounts the CA key read-only and stages it in a private tmpfs', () => {
      const sslConfig = {
        caFiles: { certPath: '/host/ca.pem', keyPath: '/host/ca-key.pem', derPath: '/host/ca.der' },
        sslDbPath: '/host/ssl_db',
      };
      const result = generateDockerCompose(mockConfig, mockNetworkConfig, sslConfig, 'http_port 3128\n');
      const squid = result.services['squid-proxy'] as any;
      expect(squid.volumes).toContain(`/host/ca-key.pem:${SQUID_CA_KEY_SOURCE}:ro`);
      expect(squid.tmpfs).toEqual([`${SQUID_CA_KEY_DIR}:mode=0711`]);
      expect(squid.entrypoint[2]).toContain(`install -m 600 -o proxy -g proxy ${SQUID_CA_KEY_SOURCE}`);
    });

    it('uses the prebuilt Squid image when SSL Bump is enabled', () => {
      const sslConfig = {
        caFiles: { certPath: '/host/ca.pem', keyPath: '/host/ca-key.pem', derPath: '/host/ca.der' },
        sslDbPath: '/host/ssl_db',
      };
      const result = generateDockerCompose(
        { ...mockConfig, sslBump: true, buildLocal: false },
        mockNetworkConfig, sslConfig, 'http_port 3128\n',
      );
      const squid = result.services['squid-proxy'];

      expect(squid.image).toContain('/squid:');
      expect(squid.build).toBeUndefined();
    });

    it('should set stop_grace_period on squid service', () => {
      const result = generateDockerCompose(mockConfig, mockNetworkConfig);
      const squid = result.services['squid-proxy'] as any;
      expect(squid.stop_grace_period).toBe('2s');
    });

    it('bounds the Squid descriptor table independently of the Docker daemon default', () => {
      const result = generateDockerCompose(mockConfig, mockNetworkConfig);
      expect(result.services['squid-proxy']).toMatchObject({
        ulimits: { nofile: { soft: 65536, hard: 65536 } },
      });
    });

    it('should set a bounded restart policy so a transient crash self-heals', () => {
      // Squid runs as PID 1 in the foreground; without a restart policy, a
      // transient crash tears down its network endpoint and peers see a bare
      // EHOSTUNREACH on their next connection attempt instead of Docker
      // bringing it back up. The retry count stays bounded so persistent
      // startup failures still surface via didContainerFailStartup().
      const result = generateDockerCompose(mockConfig, mockNetworkConfig);
      const squid = result.services['squid-proxy'] as any;
      expect(squid.restart).toBe('on-failure:3');
    });

    it('should inject squid config via base64 env var when content is provided', () => {
      const squidConfig = 'http_port 3128\nacl allowed_domains dstdomain .github.com\n';
      const result = generateDockerCompose(mockConfig, mockNetworkConfig, undefined, squidConfig);
      const squid = result.services['squid-proxy'] as any;

      // Should have AWF_SQUID_CONFIG_B64 env var with base64-encoded config
      expect(squid.environment.AWF_SQUID_CONFIG_B64).toBe(
        Buffer.from(squidConfig).toString('base64')
      );

      // Should override entrypoint to decode config before starting squid
      expect(squid.entrypoint).toBeDefined();
      expect(squid.entrypoint[2]).toContain('base64 -d > /etc/squid/squid.conf');
      expect(squid.entrypoint[2]).toContain('Generating ephemeral TLS SNI guard certificate');
      expect(squid.entrypoint[2]).toContain('/var/run/squid/awf-sni-guard-cert.pem');
      expect(squid.entrypoint[2]).toContain('openssl req -x509');
      expect(squid.entrypoint[2]).toContain('entrypoint.sh');
    });

    it.each([true, false])('preserves the log umask when SNI guard is enabled: %s', (enabled) => {
      const squidConfig = generateSquidConfig({ domains: [], port: 3128 });
      const squidUmask = squidConfig.match(/^umask ([0-7]{3,4})$/m)?.[1];
      expect(squidUmask).toBe('022');
      const result = generateDockerCompose(mockConfig, mockNetworkConfig, undefined, squidConfig);
      const inlineScript: string = result.services['squid-proxy'].entrypoint![2];
      const guard = inlineScript.match(/if grep -Fq .*?; fi/)![0];
      const keyFile = path.join(mockConfig.workDir, 'guard-key.pem');
      const certFile = path.join(mockConfig.workDir, 'guard-cert.pem');
      const env = {
        ...process.env,
        KEY_FILE: keyFile,
        CERT_FILE: certFile,
        LOG_DIR: mockConfig.workDir,
      };
      const setup = `umask 027; umask ${squidUmask}; grep() { return ${enabled ? 0 : 1}; }; ` +
        'openssl() { : > "$KEY_FILE"; : > "$CERT_FILE"; }; ';

      execFileSync('/bin/bash', ['-c', setup + guard + ' && ' +
        'for name in access.log audit.jsonl cache.log; do : > "$LOG_DIR/$name"; done'], { env });

      for (const logFile of SQUID_LOG_FILES) {
        const stat = fs.statSync(path.join(mockConfig.workDir, path.basename(logFile)));
        expect(stat.mode & 0o777).toBe(0o644);
      }
      if (enabled) {
        expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
        expect(fs.statSync(certFile).mode & 0o777).toBe(0o600);
      } else {
        expect(fs.existsSync(keyFile)).toBe(false);
        expect(fs.existsSync(certFile)).toBe(false);
      }
    });

    it('does not start Squid if SNI guard certificate generation fails', () => {
      const result = generateDockerCompose(mockConfig, mockNetworkConfig, undefined, 'http_port 3128\n');
      const inlineScript: string = result.services['squid-proxy'].entrypoint![2];
      const guard = inlineScript.match(/if grep -Fq .*?; fi/)![0];

      expect(() => execFileSync('/bin/bash', ['-c',
        'grep() { return 0; }; openssl() { return 42; }; ' + guard + ' && echo started',
      ], { stdio: 'pipe' })).toThrow(expect.objectContaining({ status: 42 }));
    });

    // Regression: on split runner/Docker daemon filesystems (ARC + DinD), Docker
    // auto-creates missing bind-mount source dirs on the daemon side as root-owned.
    // The bind-mount then overrides the Dockerfile-baked /var/log/squid (proxy-
    // owned), and squid (UID 13) exits 1 the first time it tries to open
    // access.log. The squid service must therefore start as root, chown the
    // bind-mounted dir back to the proxy user, and drop privileges before squid
    // runs.
    it('should run squid container as root with a chown preflight that drops privileges', () => {
      const squidConfig = 'http_port 3128\n';
      const result = generateDockerCompose(mockConfig, mockNetworkConfig, undefined, squidConfig);
      const squid = result.services['squid-proxy'] as any;

      // The compose service must start as root so the preflight can chown
      // bind-mounted paths it does not own.
      expect(squid.user).toBe('0:0');

      const inlineScript: string = squid.entrypoint[2];
      // Non-recursive chown on the dir only (NOT chown -R), so the preflight
      // does not traverse a potentially large user-supplied proxyLogsDir.
      expect(inlineScript).toMatch(/(^|[^R])chown proxy:proxy \/var\/log\/squid/);
      expect(inlineScript).not.toContain('chown -R');
      expect(inlineScript).toContain(`for f in ${SQUID_LOG_FILES.join(' ')}`);
      expect(inlineScript).toContain('if [ -L "$$f" ] || [ -e "$$f" ]; then chown -h proxy:proxy "$$f" 2>/dev/null || true; fi');
      expect(inlineScript).not.toContain('chmod 0666 "$$f"');
      // The SSL DB chown is conditional on the dir existing so it is a no-op
      // when SSL Bump is disabled but engages automatically when it is enabled.
      // Falls back to chmod 0777 if chown is denied (tolerant, like config-writer.ts).
      expect(inlineScript).toContain('if [ -d /var/spool/squid_ssl_db ]; then chown proxy:proxy /var/spool/squid_ssl_db 2>/dev/null || chmod 0777 /var/spool/squid_ssl_db;');
      expect(inlineScript).toContain('for f in /var/spool/squid_ssl_db/certs /var/spool/squid_ssl_db/index.txt /var/spool/squid_ssl_db/size;');
      // Privileges must drop before squid itself starts. We use su (always
      // present in the ubuntu/squid base) rather than gosu or runuser.
      expect(inlineScript).toContain('exec su -s /bin/bash proxy -c');

      // The chown must precede the privilege drop.
      const chownIdx = inlineScript.indexOf('chown proxy:proxy /var/log/squid');
      const suIdx = inlineScript.indexOf('exec su -s /bin/bash proxy -c');
      expect(chownIdx).toBeGreaterThanOrEqual(0);
      expect(suIdx).toBeGreaterThan(chownIdx);
    });

    // The chown preflight is required regardless of whether squid config is
    // injected, because the daemon-side ownership problem is independent of
    // the config-injection mechanism.
    it('should apply the chown preflight even when no squid config content is provided', () => {
      const result = generateDockerCompose(mockConfig, mockNetworkConfig);
      const squid = result.services['squid-proxy'] as any;

      expect(squid.user).toBe('0:0');
      expect(squid.entrypoint).toBeDefined();
      const inlineScript: string = squid.entrypoint[2];
      expect(inlineScript).toContain('chown proxy:proxy /var/log/squid');
      expect(inlineScript).not.toContain('chown -R');
      expect(inlineScript).toContain(`for f in ${SQUID_LOG_FILES.join(' ')}`);
      expect(inlineScript).toContain('chown -h proxy:proxy "$$f"');
      expect(inlineScript).toContain('exec su -s /bin/bash proxy -c');
      // Without injected config, the entrypoint should still hand off to the
      // image's original entrypoint script (which handles IPv6 stripping etc.).
      expect(inlineScript).toContain('/usr/local/bin/entrypoint.sh');
      // And it should NOT attempt to decode an AWF_SQUID_CONFIG_B64 that
      // would be unset.
      expect(inlineScript).not.toContain('AWF_SQUID_CONFIG_B64');
    });
});
