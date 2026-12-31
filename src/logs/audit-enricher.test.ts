import { enrichWithPolicyRules, computeRuleStats, EnrichedLogEntry } from './audit-enricher';
import { PolicyManifest, PolicyRule, SquidConfig } from '../types';
import { makeEntry, makeManifest } from './audit-enricher.test-utils';
import { aclRule, defaultDenyRule } from './log-fixtures.test-utils';
import { generatePolicyManifest, generateSquidConfig } from '../squid-config';
import { parseLogLine } from './log-parser';

function makeDefaultManifest(
  domains: string[] = ['.github.com'],
  allowRuleOverrides: Partial<PolicyRule> = {},
): PolicyManifest {
  return makeManifest([
    aclRule({ domains, ...allowRuleOverrides }),
    defaultDenyRule(2),
  ]);
}

describe('enrichWithPolicyRules', () => {
  it('replays OTLP CONNECT admissions and block guards only on their configured ports', () => {
    const config: SquidConfig = {
      port: 3128,
      domains: ['otel.example.com'],
      blockedDomains: ['blocked.example.com', '*.bad.example.com'],
      enableDlp: true,
      otlpEndpoints: [
        { hostname: 'http.example.com', port: 4317, protocol: 'http' },
        { hostname: 'otel.example.com', port: 4318, protocol: 'https' },
        { hostname: 'otel.example.com', port: 443, protocol: 'https' },
        { hostname: 'otel.example.com', port: 4319, protocol: 'https' },
      ],
    };
    const squid = generateSquidConfig(config).split('\n');
    const manifest = generatePolicyManifest(config);
    expect(manifest.version).toBe(1);
    const rules = manifest.rules.filter(rule => rule.id.includes('otlp'));
    expect(rules.map(rule => rule.id)).toEqual([
      'deny-otlp-connect-blocked-plain',
      'deny-otlp-connect-blocked-regex',
      'deny-otlp-connect-dlp',
      'allow-otlp-https-connect-1',
      'allow-otlp-https-connect-3',
      'deny-unconfigured-otlp-connect-ports',
    ]);
    expect(squid).toContain('acl otlp_https_connect_ports port 4318 4319');
    expect(squid).toContain('acl otlp_endpoint_1_host dstdomain otel.example.com');
    expect(squid).toContain('acl otlp_endpoint_1_port port 4318');
    expect(squid.filter(line => line.startsWith('http_access ') && line.includes('otlp_'))).toEqual([
      ...rules.map(rule => `http_access ${rule.action} ${rule.aclName}`),
      'http_access allow !CONNECT otlp_endpoint_0_host otlp_endpoint_0_port',
      'http_access allow CONNECT otlp_endpoint_2_host otlp_endpoint_2_port',
    ]);
    const entry = (host: string, port: number, allowed: boolean) => parseLogLine(
      `1761074374.646 172.30.0.20:39748 ${host}:${port} -:- 1.1 CONNECT ${allowed ? '200 TCP_TUNNEL:HIER_DIRECT' : '403 TCP_DENIED:HIER_NONE'} ${host}:${port} "-"`
    )!;
    const entries = [
      entry('otel.example.com', 4318, true),
      entry('otel.example.com', 4319, true),
      entry('otel.example.com', 443, true),
      entry('blocked.example.com', 4318, false),
      entry('blocked.example.com', 443, false),
      entry('x.bad.example.com', 4319, false),
      entry('x.bad.example.com', 443, false),
    ];
    expect(enrichWithPolicyRules(entries, manifest).map(result => result.matchedRuleId)).toEqual([
      'allow-otlp-https-connect-1',
      'allow-otlp-https-connect-3',
      'allow-both-plain',
      'deny-otlp-connect-blocked-plain',
      'deny-blocked-plain',
      'deny-otlp-connect-blocked-regex',
      'deny-blocked-regex',
    ]);
    expect(manifest.rules.find(rule => rule.id === 'deny-otlp-connect-blocked-plain')?.ports).toEqual([4318, 4319]);
    expect(manifest.rules.find(rule => rule.id === 'allow-otlp-https-connect-3')?.ports).toEqual([4319]);
  });

  it('matches OTLP hosts literally and ignores redacted or portless rules', () => {
    const manifest = generatePolicyManifest({
      port: 3128,
      domains: [],
      otlpEndpoints: [
        { hostname: '[REDACTED]', port: 4318, protocol: 'https' },
        { hostname: '[2001:db8::1]', port: 4318, protocol: 'https' },
        { hostname: 'otel.example.com', port: 4318, protocol: 'https' },
      ],
    });
    const entry = (domain: string, url: string) => makeEntry({ domain, url, destPort: '-' });
    const entries = [
      entry('collector.example.com', 'collector.example.com:4318'),
      entry('[2001:db8::1]', '[2001:db8::1]:4318'),
      entry('2001:db8::2', '[2001:db8::2]:4318'),
      entry('otel.example.com', 'otel.example.com'),
    ];
    expect(enrichWithPolicyRules(entries, manifest).map(result => result.matchedRuleId)).toEqual([
      'unknown', 'allow-otlp-https-connect-1', 'unknown', 'unknown',
    ]);
    delete manifest.rules.find(rule => rule.id === 'allow-otlp-https-connect-2')!.ports;
    expect(enrichWithPolicyRules([entry('otel.example.com', 'otel.example.com:4318')], manifest)[0].matchedRuleId).toBe('unknown');
  });

  it('should match allowed request to allow-both-plain rule', () => {
    const manifest = makeDefaultManifest(
      ['.github.com'],
      { description: 'Allow HTTP and HTTPS traffic to these domains' },
    );

    const entries = [makeEntry({ domain: 'github.com', isAllowed: true })];
    const enriched = enrichWithPolicyRules(entries, manifest);

    expect(enriched).toHaveLength(1);
    expect(enriched[0].matchedRuleId).toBe('allow-both-plain');
  });

  it('should match subdomain to parent domain rule', () => {
    const manifest = makeDefaultManifest();

    const entries = [makeEntry({ domain: 'api.github.com', isAllowed: true })];
    const enriched = enrichWithPolicyRules(entries, manifest);

    expect(enriched[0].matchedRuleId).toBe('allow-both-plain');
  });

  it('should match denied request to default deny rule', () => {
    const manifest = makeDefaultManifest();

    const entries = [makeEntry({
      domain: 'evil.com',
      isAllowed: false,
      statusCode: 403,
      decision: 'TCP_DENIED:HIER_NONE',
    })];
    const enriched = enrichWithPolicyRules(entries, manifest);

    expect(enriched[0].matchedRuleId).toBe('deny-default');
  });

  it('should match blocked domain to deny-blocked rule before allow', () => {
    const manifest = makeManifest([
      {
        id: 'deny-blocked-plain',
        order: 1,
        action: 'deny',
        aclName: 'blocked_domains',
        protocol: 'both',
        domains: ['.evil.com'],
        description: 'Deny blocked',
      },
      aclRule({ order: 2, domains: ['.example.com'] }),
      defaultDenyRule(3),
    ]);

    const entries = [makeEntry({
      domain: 'evil.com',
      isAllowed: false,
      statusCode: 403,
      decision: 'TCP_DENIED:HIER_NONE',
    })];
    const enriched = enrichWithPolicyRules(entries, manifest);

    expect(enriched[0].matchedRuleId).toBe('deny-blocked-plain');
  });

  it('should match regex patterns', () => {
    const manifest = makeManifest([
      {
        id: 'allow-both-regex',
        order: 1,
        action: 'allow',
        aclName: 'allowed_domains_regex',
        protocol: 'both',
        domains: ['^.*\\.github\\.com$'],
        description: 'Allow wildcard',
      },
      defaultDenyRule(2),
    ]);

    const entries = [makeEntry({ domain: 'api.github.com', isAllowed: true })];
    const enriched = enrichWithPolicyRules(entries, manifest);

    expect(enriched[0].matchedRuleId).toBe('allow-both-regex');
  });

  it('should match raw IP deny rules (dst_ipv4 with regex patterns)', () => {
    const manifest = makeManifest([
      {
        id: 'deny-raw-ipv4',
        order: 1,
        action: 'deny',
        aclName: 'dst_ipv4',
        protocol: 'both',
        domains: ['^[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+$'],
        description: 'Deny raw IPv4',
      },
      aclRule({ order: 2 }),
      defaultDenyRule(3),
    ]);

    const entries = [makeEntry({
      domain: '93.184.216.34',
      isAllowed: false,
      statusCode: 403,
      decision: 'TCP_DENIED:HIER_NONE',
    })];
    const enriched = enrichWithPolicyRules(entries, manifest);

    expect(enriched[0].matchedRuleId).toBe('deny-raw-ipv4');
  });

  it('should respect protocol-specific rules', () => {
    const manifest = makeManifest([
      {
        id: 'allow-https-only-plain',
        order: 1,
        action: 'allow',
        aclName: 'allowed_https_only',
        protocol: 'https',
        domains: ['.secure.com'],
        description: 'HTTPS only',
      },
      defaultDenyRule(2),
    ]);

    // HTTPS request should match the HTTPS-only rule
    const httpsEntry = makeEntry({ domain: 'secure.com', isHttps: true, isAllowed: true });
    const enrichedHttps = enrichWithPolicyRules([httpsEntry], manifest);
    expect(enrichedHttps[0].matchedRuleId).toBe('allow-https-only-plain');

    // HTTP request should NOT match the HTTPS-only rule, falls to deny-default
    const httpEntry = makeEntry({ domain: 'secure.com', isHttps: false, method: 'GET', isAllowed: false });
    const enrichedHttp = enrichWithPolicyRules([httpEntry], manifest);
    expect(enrichedHttp[0].matchedRuleId).toBe('deny-default');
  });
});

describe('computeRuleStats', () => {
  it('should count hits per rule', () => {
    const manifest = makeDefaultManifest();

    const entries: EnrichedLogEntry[] = [
      { ...makeEntry({ domain: 'github.com' }), matchedRuleId: 'allow-both-plain', matchReason: '' },
      { ...makeEntry({ domain: 'api.github.com' }), matchedRuleId: 'allow-both-plain', matchReason: '' },
      { ...makeEntry({ domain: 'evil.com', isAllowed: false }), matchedRuleId: 'deny-default', matchReason: '' },
    ];

    const stats = computeRuleStats(entries, manifest);

    expect(stats).toHaveLength(2);
    expect(stats.find(r => r.ruleId === 'allow-both-plain')?.hits).toBe(2);
    expect(stats.find(r => r.ruleId === 'deny-default')?.hits).toBe(1);
  });

  it('should ignore NONE_* operational entries when counting rule hits', () => {
    const manifest = makeDefaultManifest();

    const entries: EnrichedLogEntry[] = [
      { ...makeEntry({ domain: 'github.com', isAllowed: true }), matchedRuleId: 'allow-both-plain', matchReason: '' },
      { ...makeEntry({ domain: 'github.com', decision: 'NONE_NONE:HIER_NONE', statusCode: 0, isAllowed: false, url: 'github.com:443' }), matchedRuleId: 'allow-both-plain', matchReason: '' },
      { ...makeEntry({ domain: 'evil.com', isAllowed: false }), matchedRuleId: 'deny-default', matchReason: '' },
    ];

    const stats = computeRuleStats(entries, manifest);

    expect(stats.find(r => r.ruleId === 'allow-both-plain')?.hits).toBe(1);
    expect(stats.find(r => r.ruleId === 'deny-default')?.hits).toBe(1);
  });

  it('should report 0 hits for unused rules', () => {
    const manifest = makeDefaultManifest();

    const stats = computeRuleStats([], manifest);

    expect(stats).toHaveLength(2);
    expect(stats[0].hits).toBe(0);
    expect(stats[1].hits).toBe(0);
  });
});
