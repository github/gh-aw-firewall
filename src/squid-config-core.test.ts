import { generateSquidConfig } from './squid-config';
import { SquidConfig } from './types';

describe('generateSquidConfig', () => {
  const defaultPort = 3128;

  describe('Configuration Structure', () => {
    it('should use the specified port', () => {
      const config: SquidConfig = {
        domains: ['example.com'],
        port: 8080,
      };
      const result = generateSquidConfig(config);
      expect(result).toContain('http_port 8080');
      expect(result).not.toContain('http_port 3128');
    });

    it('should include all required Squid configuration sections', () => {
      const config: SquidConfig = {
        domains: ['example.com'],
        port: defaultPort,
      };
      const result = generateSquidConfig(config);

      // Check for key configuration sections
      expect(result).toContain('access_log');
      expect(result).toContain('cache_log');
      expect(result).toContain('cache deny all');
      expect(result).toContain('http_port');
      expect(result).toContain('acl localnet');
      expect(result).toContain('acl SSL_ports');
      expect(result).toContain('acl Safe_ports');
      expect(result).toContain('acl CONNECT method CONNECT');
      expect(result).toContain('http_access deny !allowed_domains');
      expect(result).toContain('dns_nameservers');
      // Check for custom log format
      expect(result).toContain('logformat firewall_detailed');
    });

    it('denies CONNECT to port 80 before domain allow rules while preserving ordinary HTTP', () => {
      const config: SquidConfig = {
        domains: ['example.com', 'http://http-only.example.org'],
        port: defaultPort,
      };
      const result = generateSquidConfig(config);

      const deny = result.indexOf('http_access deny CONNECT !SSL_ports');
      const domainAllow = result.indexOf('http_access allow !CONNECT allowed_http_only');
      expect(deny).toBeGreaterThan(-1);
      expect(domainAllow).toBeGreaterThan(deny);
      expect(result).toContain('acl Safe_ports port 80');
      expect(result).toContain('http_access deny !Safe_ports');
    });

    it('allows CONNECT to configured API sidecar ports only at the sidecar IP', () => {
      const result = generateSquidConfig({
        domains: ['example.com'],
        port: defaultPort,
        apiProxyIp: '172.30.0.30',
        apiProxyPorts: [10001],
      });

      expect(result).toContain('acl allow_api_proxy_ip dst -n 172.30.0.30');
      expect(result).toContain('acl api_proxy_connect_ports port 10001');
      expect(result).toContain('acl from_api_proxy src 172.30.0.30/32');
      expect(result.indexOf('http_access allow from_api_proxy CONNECT'))
        .toBeLessThan(result.indexOf('http_access deny CONNECT !SSL_ports'));
      expect(result).toContain('http_access allow CONNECT allow_api_proxy_ip api_proxy_connect_ports');
      expect(result.indexOf('http_access allow CONNECT allow_api_proxy_ip api_proxy_connect_ports'))
        .toBeLessThan(result.indexOf('http_access deny CONNECT !SSL_ports'));
      expect(result.indexOf('http_access deny CONNECT !SSL_ports'))
        .toBeLessThan(result.indexOf('http_access allow allow_api_proxy_ip'));
    });

    it('admits only configured HTTPS OTLP host/port CONNECT with matching TLS SNI', () => {
      const result = generateSquidConfig({
        domains: ['example.com'],
        blockedDomains: ['blocked.example.com'],
        enableDlp: true,
        port: defaultPort,
        otlpEndpoints: [{ hostname: 'otel.example.com', port: 4318, protocol: 'https' }],
      });

      expect(result).toContain('acl otlp_endpoint_0_host dstdomain otel.example.com');
      expect(result).toContain('acl otlp_endpoint_0_port port 4318');
      expect(result).toContain(
        'acl otlp_endpoint_0_sni ssl::server_name --client-requested otel.example.com'
      );
      expect(result).toContain('acl SSL_ports port 4318');
      expect(result).toContain('acl otlp_https_connect_ports port 4318');
      const exactAllow = result.indexOf(
        'http_access allow CONNECT otlp_endpoint_0_host otlp_endpoint_0_port'
      );
      const blockedGuard = result.indexOf(
        'http_access deny CONNECT otlp_https_connect_ports blocked_domains'
      );
      const dlpGuard = result.indexOf(
        'http_access deny CONNECT otlp_https_connect_ports dlp_blocked'
      );
      const customPortDeny = result.indexOf('http_access deny CONNECT otlp_https_connect_ports\n');
      const nonTlsDeny = result.indexOf('http_access deny CONNECT !SSL_ports');
      expect(exactAllow).toBeGreaterThan(-1);
      expect(blockedGuard).toBeGreaterThan(-1);
      expect(dlpGuard).toBeGreaterThan(-1);
      expect(blockedGuard).toBeLessThan(exactAllow);
      expect(dlpGuard).toBeLessThan(exactAllow);
      expect(exactAllow).toBeLessThan(customPortDeny);
      expect(customPortDeny).toBeLessThan(nonTlsDeny);
      expect(result).toContain('acl tls_sni_guard_port port 443 4318');
      expect(result).toContain(
        'ssl_bump splice tls_sni_guard_step2 otlp_endpoint_0_host otlp_endpoint_0_port otlp_endpoint_0_sni'
      );
    });

    it('should deny access to domains not in the allowlist', () => {
      const config: SquidConfig = {
        domains: ['example.com'],
        port: defaultPort,
      };
      const result = generateSquidConfig(config);
      expect(result).toContain('http_access deny !allowed_domains');
    });

    it('should disable caching', () => {
      const config: SquidConfig = {
        domains: ['example.com'],
        port: defaultPort,
      };
      const result = generateSquidConfig(config);
      expect(result).toContain('cache deny all');
    });
  });

  describe('Real-world Domain Patterns', () => {
    it('should handle GitHub-related domains', () => {
      const config: SquidConfig = {
        domains: [
          'github.com',
          'api.github.com',
          'raw.githubusercontent.com',
          'github.githubassets.com',
        ],
        port: defaultPort,
      };
      const result = generateSquidConfig(config);

      // github.com should be present, api.github.com should be removed
      expect(result).toContain('acl allowed_domains dstdomain .github.com');
      expect(result).not.toContain('api.github.com');

      // Other independent domains should remain
      expect(result).toContain('acl allowed_domains dstdomain .raw.githubusercontent.com');
      expect(result).toContain('acl allowed_domains dstdomain .github.githubassets.com');
    });

    it('should handle AWS-related domains', () => {
      const config: SquidConfig = {
        domains: [
          'amazonaws.com',
          's3.amazonaws.com',
          'ec2.amazonaws.com',
          'lambda.us-east-1.amazonaws.com',
        ],
        port: defaultPort,
      };
      const result = generateSquidConfig(config);

      // Only amazonaws.com should be present
      expect(result).toContain('acl allowed_domains dstdomain .amazonaws.com');
      expect(result).not.toContain('s3.amazonaws.com');
      expect(result).not.toContain('ec2.amazonaws.com');
      expect(result).not.toContain('lambda.us-east-1.amazonaws.com');

      const aclLines = result.match(/acl allowed_domains dstdomain/g);
      expect(aclLines).toHaveLength(1);
    });

    it('should handle CDN domains', () => {
      const config: SquidConfig = {
        domains: [
          'cloudflare.com',
          'cdn.cloudflare.com',
          'cdnjs.cloudflare.com',
        ],
        port: defaultPort,
      };
      const result = generateSquidConfig(config);

      // Only cloudflare.com should be present
      expect(result).toContain('acl allowed_domains dstdomain .cloudflare.com');
      expect(result).not.toContain('cdn.cloudflare.com');
      expect(result).not.toContain('cdnjs.cloudflare.com');
    });
  });

  describe('Protocol Access Rules Order', () => {
    it('should put protocol-specific allow rules before deny rule', () => {
      const config: SquidConfig = {
        domains: ['http://api.example.com', 'both.com'],
        port: defaultPort,
      };
      const result = generateSquidConfig(config);
      const allowIndex = result.indexOf('http_access allow !CONNECT allowed_http_only');
      const denyIndex = result.indexOf('http_access deny !allowed_domains');
      expect(allowIndex).toBeGreaterThan(-1);
      expect(denyIndex).toBeGreaterThan(-1);
      expect(allowIndex).toBeLessThan(denyIndex);
    });

    it('should deny all when only protocol-specific domains are configured', () => {
      const config: SquidConfig = {
        domains: ['http://api.example.com', 'https://secure.example.com'],
        port: defaultPort,
      };
      const result = generateSquidConfig(config);
      // Should have deny all since no 'both' domains
      expect(result).toContain('http_access deny all');
      // But should have allow rules for specific protocols
      expect(result).toContain('http_access allow !CONNECT allowed_http_only');
      expect(result).toContain('http_access allow CONNECT allowed_https_only');
    });
  });

  describe('Raw IP Address Allow Rules', () => {
    it('applies blocklist and DLP guards to normalized bare IPs', () => {
      const result = generateSquidConfig({
        domains: ['192.0.2.2/'],
        blockedDomains: ['192.0.2.2', '*.example.org'],
        enableDlp: true,
        port: defaultPort,
      });
      expect(result).toContain(
        'http_access allow allow_ip_192_0_2_2 !blocked_domains !blocked_domains_regex !dlp_blocked'
      );
    });

    it.each([
      { urlPatterns: [] },
      { urlPatterns: ['^https://192\\.0\\.2\\.2/allowed', '^https://192\\.0\\.2\\.2/other'] },
    ])(
      'isolates HTTP from bumped HTTPS and applies URL policies: $urlPatterns',
      ({ urlPatterns }) => {
        const result = generateSquidConfig({
          domains: ['192.0.2.1', 'https://192.0.2.2', 'http://192.0.2.2', 'http://192.0.2.3', 'https://192.0.2.4'],
          blockedDomains: ['192.0.2.2', '*.example.org'],
          enableDlp: true,
          port: defaultPort,
          sslBump: true,
          caFiles: { certPath: '/cert.pem', keyPath: '/key.pem' },
          sslDbPath: '/ssl_db',
          urlPatterns,
        });
        const guards = ' !blocked_domains !blocked_domains_regex !dlp_blocked';
        const ipRules = result.split('\n').filter(line => line.startsWith('http_access allow ') && line.includes('allow_ip_'));
        expect(result).toContain('acl ip_bumped_https proto HTTPS');
        expect(result).toContain('acl ssl_bump_allowed_ip dst -n 192.0.2.1');
        expect(result).toContain('acl ssl_bump_allowed_ip dst -n 192.0.2.2');
        expect(result).not.toContain('acl ssl_bump_allowed_ip dst -n 192.0.2.3');
        expect(result).toContain('acl ssl_bump_allowed_ip dst -n 192.0.2.4');
        expect(result).toContain('ssl_bump bump ssl_bump_allowed_ip');
        expect(ipRules).toContain(`http_access allow !CONNECT !ip_bumped_https allow_ip_192_0_2_2${guards}`);
        expect(ipRules).toContain(`http_access allow CONNECT allow_ip_192_0_2_2${guards}`);
        expect(ipRules).toContain(`http_access allow !CONNECT !ip_bumped_https allow_ip_192_0_2_3${guards}`);
        expect(ipRules.some(line => line.includes(' ip_bumped_https allow_ip_192_0_2_3'))).toBe(false);
        expect(ipRules).toContain(`http_access allow CONNECT allow_ip_192_0_2_4${guards}`);
        expect(ipRules.some(line => line.includes('!ip_bumped_https allow_ip_192_0_2_4'))).toBe(false);
        for (const ip of ['192_0_2_1', '192_0_2_2', '192_0_2_4']) {
          if (urlPatterns.length) {
            expect(ipRules).toContain(`http_access allow !CONNECT ip_bumped_https allow_ip_${ip} allowed_url_0${guards}`);
            expect(ipRules).toContain(`http_access allow !CONNECT ip_bumped_https allow_ip_${ip} allowed_url_1${guards}`);
            expect(ipRules).not.toContain(`http_access allow !CONNECT ip_bumped_https allow_ip_${ip}${guards}`);
          } else {
            expect(ipRules).toContain(`http_access allow !CONNECT ip_bumped_https allow_ip_${ip}${guards}`);
          }
        }
        expect(result.indexOf('http_access allow !CONNECT ip_bumped_https allow_ip_192_0_2_2'))
          .toBeLessThan(result.indexOf('http_access deny dst_ipv4'));
      }
    );

    it('shares the literal ACL across prefixes without skipping blocklist or DLP checks', () => {
      const result = generateSquidConfig({
        domains: ['https://192.0.2.2', 'http://192.0.2.2'],
        blockedDomains: ['192.0.2.2', '*.example.org'],
        enableDlp: true,
        port: defaultPort,
      });
      expect(result.split('\n').filter(line => line.includes('allow_ip_'))).toEqual([
        'acl allow_ip_192_0_2_2 dst -n 192.0.2.2',
        'http_access allow CONNECT allow_ip_192_0_2_2 !blocked_domains !blocked_domains_regex !dlp_blocked',
        'http_access allow !CONNECT allow_ip_192_0_2_2 !blocked_domains !blocked_domains_regex !dlp_blocked',
      ]);
    });

    it('limits IPv4 exceptions to the listed protocols before denying other raw IP requests', () => {
      const result = generateSquidConfig({
        domains: ['192.0.2.1', 'https://192.0.2.2', 'http://192.0.2.3', 'https://example.org'],
        port: defaultPort,
      });

      expect(result.split('\n').filter(line =>
        line.includes('allow_ip_') || line.startsWith('http_access deny dst_ip') ||
        line === 'http_access deny CONNECT !SSL_ports' || line === 'http_access allow CONNECT allowed_https_only'
      )).toEqual([
        'http_access deny CONNECT !SSL_ports',
        'acl allow_ip_192_0_2_1 dst -n 192.0.2.1',
        'http_access allow allow_ip_192_0_2_1',
        'acl allow_ip_192_0_2_2 dst -n 192.0.2.2',
        'http_access allow CONNECT allow_ip_192_0_2_2',
        'acl allow_ip_192_0_2_3 dst -n 192.0.2.3',
        'http_access allow !CONNECT allow_ip_192_0_2_3',
        'http_access deny dst_ipv4',
        'http_access deny dst_ipv6',
        'http_access allow CONNECT allowed_https_only',
      ]);
    });

    it('should add dst-based allow rules for raw IPs in allowed domains before raw-IP deny', () => {
      const config: SquidConfig = {
        domains: ['github.com', '172.30.0.1', 'api.openai.com'],
        port: defaultPort,
      };
      const result = generateSquidConfig(config);

      // Should have a dst ACL allow for the IP
      expect(result).toContain('acl allow_ip_172_30_0_1 dst -n 172.30.0.1');
      expect(result).toContain('http_access allow allow_ip_172_30_0_1');

      // The allow rule must appear before the raw-IP deny
      const allowPos = result.indexOf('http_access allow allow_ip_172_30_0_1');
      const denyPos = result.indexOf('http_access deny dst_ipv4');
      expect(allowPos).toBeGreaterThan(-1);
      expect(denyPos).toBeGreaterThan(-1);
      expect(allowPos).toBeLessThan(denyPos);
    });

    it('should not generate IP allow rules when no raw IPs are in domains', () => {
      const config: SquidConfig = {
        domains: ['github.com', 'api.openai.com'],
        port: defaultPort,
      };
      const result = generateSquidConfig(config);

      expect(result).not.toContain('allow_ip_');
    });

    it('should handle multiple raw IPs in allowed domains', () => {
      const config: SquidConfig = {
        domains: ['172.30.0.1', '10.0.0.5', 'github.com'],
        port: defaultPort,
      };
      const result = generateSquidConfig(config);

      expect(result).toContain('acl allow_ip_172_30_0_1 dst -n 172.30.0.1');
      expect(result).toContain('acl allow_ip_10_0_0_5 dst -n 10.0.0.5');
    });
  });
});
