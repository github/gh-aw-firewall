/**
 * Unit tests for policy-manifest.ts - uncovered branches
 *
 * Covers the regex-pattern variants of blocked/allowed domain rules
 * (lines 148-154, 173-179, 196-202) that are triggered by wildcard domains
 * with protocol prefixes.
 */

import { generatePolicyManifest } from './policy-manifest';
import { generateSquidConfig } from '../squid-config';
import { buildConnectPolicy } from './connect-policy';

describe('generatePolicyManifest - regex pattern rules', () => {
  const port = 3128;

  it.each([
    { apiProxyIp: undefined, apiProxyPorts: undefined },
    { apiProxyIp: '172.30.0.30', apiProxyPorts: undefined },
    { apiProxyIp: '172.30.0.30', apiProxyPorts: [10001] },
  ])('projects the ordered CONNECT policy with sidecar settings $apiProxyIp / $apiProxyPorts', (sidecar) => {
    const config = {
      domains: ['example.com'],
      port,
      ...sidecar,
      blockedDomains: ['blocked.example.com', '*.bad.example.com'],
      enableDlp: true,
      otlpEndpoints: [{ hostname: 'otel.example.com', port: 4318, protocol: 'https' as const }],
    };
    const decisions = buildConnectPolicy(config).rules;
    expect(decisions.map(rule => rule.id)).toEqual([
      ...(sidecar.apiProxyIp ? ['allow-from-api-proxy-connect'] : []),
      'deny-otlp-connect-blocked-plain',
      'deny-otlp-connect-blocked-regex',
      'deny-otlp-connect-dlp',
      'allow-otlp-https-connect-0',
      ...(sidecar.apiProxyPorts ? ['allow-api-proxy-connect'] : []),
      'deny-unconfigured-otlp-connect-ports',
    ]);

    const manifest = generatePolicyManifest(config).rules;
    const first = manifest.findIndex(rule => rule.id === 'deny-unsafe-ports');
    const last = manifest.findIndex(rule => rule.id === 'deny-connect-non-tls-ports');
    expect(manifest.slice(first + 1, last)).toEqual(
      decisions.map((rule, index) => ({ ...rule, protocol: 'https', order: manifest[first].order + index + 1 })),
    );

    const lines = generateSquidConfig(config).split('\n').filter(line => line.startsWith('http_access '));
    const start = lines.indexOf('http_access deny !Safe_ports');
    const end = lines.indexOf('http_access deny CONNECT !SSL_ports');
    expect(lines.slice(start + 1, end)).toEqual(
      decisions.map(rule => `http_access ${rule.action} ${rule.aclName}`),
    );
  });

  it('retains explicit IPs despite pruning and deduplicates normalized protocol entries', () => {
    const config = {
      domains: [
        '192.0.2.2/', '192.0.2.2', '2.2', '192.0.2.*',
        'https://192.0.2.3', 'HTTPS://192.0.2.3/', 'https://192.0.2.*',
        'http://192.0.2.3', 'HTTP://192.0.2.3/',
      ],
      port,
    };
    const rules = generatePolicyManifest(config).rules.filter(rule => rule.id.startsWith('allow-ip-'));
    expect(rules.map(rule => [rule.id, rule.protocol])).toEqual([
      ['allow-ip-192-0-2-2', 'both'],
      ['allow-ip-192-0-2-3-https', 'https'],
      ['allow-ip-192-0-2-3-http', 'http'],
    ]);
    const squid = generateSquidConfig(config);
    expect(squid.match(/^acl allow_ip_192_0_2_2 dst -n 192\.0\.2\.2$/gm)).toHaveLength(1);
    expect(squid.match(/^acl allow_ip_192_0_2_3 dst -n 192\.0\.2\.3$/gm)).toHaveLength(1);
    expect(squid.match(/^http_access allow CONNECT allow_ip_192_0_2_3$/gm)).toHaveLength(1);
    expect(squid.match(/^http_access allow !CONNECT allow_ip_192_0_2_3$/gm)).toHaveLength(1);
  });

  it('records the scoped API sidecar CONNECT exception ahead of the non-TLS tunnel deny', () => {
    const manifest = generatePolicyManifest({
      domains: ['example.com'],
      port,
      apiProxyIp: '172.30.0.30',
      apiProxyPorts: [10001],
    });
    const exception = manifest.rules.find(rule => rule.id === 'allow-api-proxy-connect')!;
    const sourceException = manifest.rules.find(rule => rule.id === 'allow-from-api-proxy-connect')!;
    const deny = manifest.rules.find(rule => rule.id === 'deny-connect-non-tls-ports')!;
    expect(exception.domains).toEqual(['172.30.0.30']);
    expect(sourceException.aclName).toBe('from_api_proxy CONNECT');
    expect(sourceException.order).toBeLessThan(deny.order);
    expect(exception.order).toBeLessThan(deny.order);
  });

  it('records custom HTTPS OTLP CONNECT admission with its exact host and port', () => {
    const manifest = generatePolicyManifest({
      domains: ['example.com'],
      port,
      blockedDomains: ['blocked.example.com'],
      enableDlp: true,
      otlpEndpoints: [{ hostname: 'otel.example.com', port: 4318, protocol: 'https' }],
    });
    const rule = manifest.rules.find(entry => entry.id === 'allow-otlp-https-connect-0')!;
    const blockedGuard = manifest.rules.find(entry => entry.id === 'deny-otlp-connect-blocked-plain')!;
    const dlpGuard = manifest.rules.find(entry => entry.id === 'deny-otlp-connect-dlp')!;
    expect(rule.domains).toEqual(['otel.example.com']);
    expect(rule.aclName).toBe('CONNECT otlp_endpoint_0_host otlp_endpoint_0_port');
    expect(blockedGuard.order).toBeLessThan(rule.order);
    expect(dlpGuard.order).toBeLessThan(rule.order);
    expect(rule.order).toBeLessThan(
      manifest.rules.find(entry => entry.id === 'deny-connect-non-tls-ports')!.order
    );
  });

  describe('deny-blocked-regex rule', () => {
    it('should emit deny-blocked-regex rule when blockedDomains contains wildcard patterns', () => {
      const manifest = generatePolicyManifest({
        domains: ['github.com'],
        blockedDomains: ['*.evil.com'],
        port,
      });

      const regexRule = manifest.rules.find(r => r.id === 'deny-blocked-regex');
      expect(regexRule).toBeDefined();
      expect(regexRule!.action).toBe('deny');
      expect(regexRule!.protocol).toBe('both');
      expect(regexRule!.aclName).toBe('blocked_domains_regex');
      expect(regexRule!.domains).toHaveLength(1);
      const re = new RegExp(regexRule!.domains[0], 'i');
      expect(re.test('sub.evil.com')).toBe(true);
      expect(re.test('sub.evil.com.attacker.net')).toBe(false);
      expect(re.test('notevil.com')).toBe(false);
    });

    it('should emit both deny-blocked-plain and deny-blocked-regex when blockedDomains has mixed plain and wildcard', () => {
      const manifest = generatePolicyManifest({
        domains: ['github.com'],
        blockedDomains: ['evil.com', '*.tracking.com'],
        port,
      });

      expect(manifest.rules.find(r => r.id === 'deny-blocked-plain')).toBeDefined();
      expect(manifest.rules.find(r => r.id === 'deny-blocked-regex')).toBeDefined();
    });

    it('deny-blocked-regex should appear before allow rules', () => {
      const manifest = generatePolicyManifest({
        domains: ['github.com'],
        blockedDomains: ['*.evil.com'],
        port,
      });

      const blockedRegexRule = manifest.rules.find(r => r.id === 'deny-blocked-regex');
      const allowRule = manifest.rules.find(r => r.id === 'allow-both-plain');
      expect(blockedRegexRule!.order).toBeLessThan(allowRule!.order);
    });

    it('should NOT emit deny-blocked-regex when blockedDomains contains only plain domains', () => {
      const manifest = generatePolicyManifest({
        domains: ['github.com'],
        blockedDomains: ['evil.com'],
        port,
      });

      expect(manifest.rules.find(r => r.id === 'deny-blocked-regex')).toBeUndefined();
    });
  });

  describe('allow-http-only-regex rule', () => {
    it('should emit allow-http-only-regex rule for http:// wildcard domains', () => {
      const manifest = generatePolicyManifest({
        domains: ['http://*.example.com'],
        port,
      });

      const regexRule = manifest.rules.find(r => r.id === 'allow-http-only-regex');
      expect(regexRule).toBeDefined();
      expect(regexRule!.action).toBe('allow');
      expect(regexRule!.protocol).toBe('http');
      expect(regexRule!.aclName).toBe('allowed_http_only_regex');
      expect(regexRule!.domains).toHaveLength(1);
      const re = new RegExp(regexRule!.domains[0], 'i');
      expect(re.test('sub.example.com')).toBe(true);
      expect(re.test('sub.example.com.attacker.net')).toBe(false);
      expect(re.test('notexample.com')).toBe(false);
    });

    it('should emit both allow-http-only-plain and allow-http-only-regex for mixed http domains', () => {
      const manifest = generatePolicyManifest({
        domains: ['http://plain.example.com', 'http://*.wildcard.com'],
        port,
      });

      expect(manifest.rules.find(r => r.id === 'allow-http-only-plain')).toBeDefined();
      expect(manifest.rules.find(r => r.id === 'allow-http-only-regex')).toBeDefined();
    });

    it('should NOT emit allow-http-only-regex when http domains are all plain', () => {
      const manifest = generatePolicyManifest({
        domains: ['http://plain.example.com'],
        port,
      });

      expect(manifest.rules.find(r => r.id === 'allow-http-only-regex')).toBeUndefined();
    });
  });

  describe('allow-https-only-regex rule', () => {
    it('should emit allow-https-only-regex rule for https:// wildcard domains', () => {
      const manifest = generatePolicyManifest({
        domains: ['https://*.secure.com'],
        port,
      });

      const regexRule = manifest.rules.find(r => r.id === 'allow-https-only-regex');
      expect(regexRule).toBeDefined();
      expect(regexRule!.action).toBe('allow');
      expect(regexRule!.protocol).toBe('https');
      expect(regexRule!.aclName).toBe('allowed_https_only_regex');
      expect(regexRule!.domains).toHaveLength(1);
      const re = new RegExp(regexRule!.domains[0], 'i');
      expect(re.test('sub.secure.com')).toBe(true);
      expect(re.test('sub.secure.com.attacker.net')).toBe(false);
      expect(re.test('notsecure.com')).toBe(false);
    });

    it('should emit both allow-https-only-plain and allow-https-only-regex for mixed https domains', () => {
      const manifest = generatePolicyManifest({
        domains: ['https://api.example.com', 'https://*.cdn.com'],
        port,
      });

      expect(manifest.rules.find(r => r.id === 'allow-https-only-plain')).toBeDefined();
      expect(manifest.rules.find(r => r.id === 'allow-https-only-regex')).toBeDefined();
    });

    it('should NOT emit allow-https-only-regex when https domains are all plain', () => {
      const manifest = generatePolicyManifest({
        domains: ['https://api.example.com'],
        port,
      });

      expect(manifest.rules.find(r => r.id === 'allow-https-only-regex')).toBeUndefined();
    });
  });

  describe('combined protocol-specific regex rules', () => {
    it('should emit both http and https regex rules when both protocol variants have wildcard domains', () => {
      const manifest = generatePolicyManifest({
        domains: ['http://*.insecure.com', 'https://*.secure.com', '*.both.com'],
        port,
      });

      expect(manifest.rules.find(r => r.id === 'allow-http-only-regex')).toBeDefined();
      expect(manifest.rules.find(r => r.id === 'allow-https-only-regex')).toBeDefined();
      expect(manifest.rules.find(r => r.id === 'allow-both-regex')).toBeDefined();
    });

    it('should maintain correct rule order: port safety → raw IP → blocked → protocol allow → deny-default', () => {
      const manifest = generatePolicyManifest({
        domains: ['http://*.insecure.com', 'https://*.secure.com'],
        blockedDomains: ['*.evil.com'],
        port,
      });

      const getOrder = (id: string) => manifest.rules.find(r => r.id === id)!.order;

      expect(getOrder('deny-unsafe-ports')).toBeLessThan(getOrder('deny-raw-ipv4'));
      expect(getOrder('deny-raw-ipv4')).toBeLessThan(getOrder('deny-blocked-regex'));
      expect(getOrder('deny-blocked-regex')).toBeLessThan(getOrder('allow-http-only-regex'));
      expect(getOrder('allow-http-only-regex')).toBeLessThan(getOrder('allow-https-only-regex'));
      expect(getOrder('allow-https-only-regex')).toBeLessThan(getOrder('deny-default'));
    });

    it('should keep sequential rule numbering across all policy sections', () => {
      const manifest = generatePolicyManifest({
        domains: ['http://*.insecure.com', 'https://api.secure.com', '*.both.com'],
        blockedDomains: ['evil.com', '*.tracking.com'],
        enableDlp: true,
        apiProxyIp: '172.30.0.30',
        port,
      });

      expect(manifest.rules.map(rule => rule.order)).toEqual(
        manifest.rules.map((_, index) => index + 1)
      );
      expect(manifest.rules[0].id).toBe('deny-unsafe-ports');
      expect(manifest.rules[manifest.rules.length - 1].id).toBe('deny-default');
    });
  });
});

describe('generatePolicyManifest - topology peers', () => {
  const port = 3128;

  it('emits no topology peer rules when topologyPeers is undefined', () => {
    const manifest = generatePolicyManifest({ domains: ['github.com'], port });
    expect(manifest.rules.filter(r => r.id.startsWith('allow-topology-peer-'))).toHaveLength(0);
  });

  it('emits no topology peer rules when topologyPeers is empty', () => {
    const manifest = generatePolicyManifest({ domains: ['github.com'], port, topologyPeers: [] });
    expect(manifest.rules.filter(r => r.id.startsWith('allow-topology-peer-'))).toHaveLength(0);
  });

  it('emits an allow rule for each topology peer', () => {
    const manifest = generatePolicyManifest({
      domains: ['github.com'],
      port,
      topologyPeers: ['awmg-mcpg', 'awmg-cli-proxy'],
    });

    const peerRules = manifest.rules.filter(r => r.id.startsWith('allow-topology-peer-'));
    expect(peerRules).toHaveLength(2);

    const mcpgRule = peerRules.find(r => r.id === 'allow-topology-peer-awmg-mcpg');
    expect(mcpgRule).toBeDefined();
    expect(mcpgRule!.action).toBe('allow');
    expect(mcpgRule!.protocol).toBe('both');
    expect(mcpgRule!.domains).toContain('.awmg-mcpg');

    const cliProxyRule = peerRules.find(r => r.id === 'allow-topology-peer-awmg-cli-proxy');
    expect(cliProxyRule).toBeDefined();
    expect(cliProxyRule!.action).toBe('allow');
    expect(cliProxyRule!.domains).toContain('.awmg-cli-proxy');
  });

  it('places topology peer allow rules before the port-safety deny rules', () => {
    const manifest = generatePolicyManifest({
      domains: ['github.com'],
      port,
      topologyPeers: ['awmg-mcpg'],
    });

    const peerRule = manifest.rules.find(r => r.id === 'allow-topology-peer-awmg-mcpg');
    const portSafetyRule = manifest.rules.find(r => r.id === 'deny-unsafe-ports');
    expect(peerRule).toBeDefined();
    expect(portSafetyRule).toBeDefined();
    expect(peerRule!.order).toBeLessThan(portSafetyRule!.order);
  });

  it('topology peer allow rules are first in the rule list', () => {
    const manifest = generatePolicyManifest({
      domains: ['github.com'],
      port,
      topologyPeers: ['awmg-mcpg'],
    });

    expect(manifest.rules[0].id).toBe('allow-topology-peer-awmg-mcpg');
  });

  it('keeps sequential rule numbering when topology peers are present', () => {
    const manifest = generatePolicyManifest({
      domains: ['github.com'],
      port,
      topologyPeers: ['awmg-mcpg', 'awmg-cli-proxy'],
    });

    expect(manifest.rules.map(rule => rule.order)).toEqual(
      manifest.rules.map((_, index) => index + 1)
    );
  });
});
