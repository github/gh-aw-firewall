import { assertSafeForSquidConfig } from './domain-acl';
import type { SquidConfig } from '../types';

export {
  generateTlsSniGuardSection,
  SNI_GUARD_CERT_PATH,
  SNI_GUARD_KEY_PATH,
} from './ssl-bump-sni-guard';

export type HttpsOnlyAcl = 'allowed_https_only' | 'allowed_https_only_regex';

/**
 * Generates SSL Bump configuration section for HTTPS content inspection
 *
 * @param caFiles - Paths to CA certificate and key
 * @param sslDbPath - Path to SSL certificate database
 * @param hasPlainDomains - Whether there are plain domain ACLs
 * @param hasPatterns - Whether there are pattern ACLs
 * @param urlPatterns - Optional URL patterns for HTTPS filtering
 * @returns Squid SSL Bump configuration string
 */
export function generateSslBumpSection(
  caFiles: { certPath: string; keyPath: string },
  sslDbPath: string,
  hasPlainDomains: boolean,
  hasPatterns: boolean,
  urlPatterns?: string[],
  allowCliProxyArtifactStorage = false,
  brokerTlsSection = '',
  otlpEndpoints: SquidConfig['otlpEndpoints'] = [],
  httpsOnlyAcls: HttpsOnlyAcl[] = [],
  allowedIps: string[] = [],
): string {
  const bumpAcls = [
    ...(hasPlainDomains ? ['allowed_domains'] : []),
    ...(hasPatterns ? ['allowed_domains_regex'] : []),
    ...httpsOnlyAcls,
    ...(allowedIps.length ? ['ssl_bump_allowed_ip'] : []),
  ].map(acl => `ssl_bump bump ${acl}`).join('\n');

  // Generate URL pattern ACLs if provided
  let urlAclSection = '';
  if (urlPatterns && urlPatterns.length > 0) {
    const urlAcls = urlPatterns
      .map((pattern, i) => `acl allowed_url_${i} url_regex ${assertSafeForSquidConfig(pattern)}`)
      .join('\n');
    urlAclSection = `\n# URL pattern ACLs for HTTPS content inspection\n${urlAcls}\n`;
  }

  const otlpTlsRules = otlpEndpoints
    .map((endpoint, index) => endpoint.protocol === 'https'
      ? [
          `ssl_bump terminate step2 otlp_endpoint_${index}_host otlp_endpoint_${index}_port !otlp_endpoint_${index}_sni`,
          `ssl_bump bump step2 otlp_endpoint_${index}_host otlp_endpoint_${index}_port otlp_endpoint_${index}_sni`,
        ].join('\n')
      : '')
    .filter(Boolean)
    .join('\n');

  return `
# SSL Bump configuration for HTTPS content inspection
# Authenticate upstreams against AWF's filtered bundle AND hashed directory.
tls_outgoing_options cafile=/etc/ssl/certs/ca-certificates.crt capath=/etc/ssl/certs
sslproxy_cert_error deny all
# WARNING: This enables TLS interception - traffic is decrypted for inspection
# A per-session CA certificate is used for dynamic certificate generation

# HTTP port with SSL Bump enabled for HTTPS interception
# This handles both HTTP requests and HTTPS CONNECT requests
# Listen on both IPv4 and IPv6 as defense-in-depth (see: gh-aw-firewall issue #1543)
http_port 3128 ssl-bump \\
  cert=${caFiles.certPath} \\
  key=${caFiles.keyPath} \\
  generate-host-certificates=on \\
  dynamic_cert_mem_cache_size=16MB \\
  options=NO_SSLv3,NO_TLSv1,NO_TLSv1_1
http_port [::]:3128 ssl-bump \\
  cert=${caFiles.certPath} \\
  key=${caFiles.keyPath} \\
  generate-host-certificates=on \\
  dynamic_cert_mem_cache_size=16MB \\
  options=NO_SSLv3,NO_TLSv1,NO_TLSv1_1

# SSL certificate database for dynamic certificate generation
# Using 16MB for certificate cache (sufficient for typical AI agent sessions)
sslcrtd_program /usr/lib/squid/security_file_certgen -s ${sslDbPath} -M 16MB
sslcrtd_children 5

# SSL Bump ACL steps:
# Step 1 (SslBump1): Peek at ClientHello to get SNI
# Step 2 (SslBump2): Stare at server certificate to validate
# Step 3 (SslBump3): Bump or splice based on policy
acl step1 at_step SslBump1
acl step2 at_step SslBump2
acl step3 at_step SslBump3${allowedIps.length ? '\n' + allowedIps.map(ip => `acl ssl_bump_allowed_ip dst -n ${assertSafeForSquidConfig(ip)}`).join('\n') : ''}

# Peek at ClientHello to see SNI (Server Name Indication)
${brokerTlsSection}ssl_bump peek step1

${allowCliProxyArtifactStorage ? `# Splice the CLI proxy's scoped artifact-storage connections here (before staring
# or bumping) so signed Azure Blob URLs stay encrypted and the AWF-generated CA
# is never presented to the CLI proxy, which only trusts its system CA bundle.
ssl_bump splice from_cli_proxy cli_proxy_artifact_storage
` : ''}# Stare at server certificate to validate it
ssl_bump stare step2
${otlpTlsRules ? `${otlpTlsRules}\n` : ''}
# Bump (intercept) connections to allowed domains
${bumpAcls || '# No domains configured - terminate all SSL connections'}

# Terminate (deny) connections to non-allowed domains
ssl_bump terminate all
${urlAclSection}`;
}
