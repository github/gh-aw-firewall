import { generateTlsSniGuardSection } from './ssl-bump-sni-guard';

it('applies blocked SNI patterns before OTLP and domain exceptions', () => {
  const section = generateTlsSniGuardSection({
    port: 3128,
    plainDomains: ['example.org'],
    domainPatterns: [],
    blockedDomainPatterns: ['^otel\\.example\\.org$'],
    otlpEndpoints: [{ hostname: 'otel.example.org', port: 4318, protocol: 'https' }],
  });

  expect(section).toContain([
    'ssl_bump terminate tls_sni_guard_step2 tls_sni_guard_blocked_regex',
    'ssl_bump splice tls_sni_guard_step2 otlp_endpoint_0_host otlp_endpoint_0_port otlp_endpoint_0_sni',
    'ssl_bump splice tls_sni_guard_step2 tls_sni_guard_allowed',
  ].join('\n'));
});
