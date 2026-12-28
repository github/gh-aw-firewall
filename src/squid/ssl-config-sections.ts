import { parseDomainList } from '../domain-matchers';
import type { SquidConfig } from '../types';
import { IPV4_REGEX, type DomainsByProtocol, type PatternsByProtocol } from './domain-acl';
import { generateSslBumpSection, generateTlsSniGuardSection, type HttpsOnlyAcl } from './ssl-bump';

export function generateSslSections(options: {
  port: number;
  sslBump?: boolean;
  caFiles?: SquidConfig['caFiles'];
  sslDbPath?: string;
  urlPatterns?: string[];
  domainsByProto: DomainsByProtocol;
  patternsByProto: PatternsByProtocol;
  blockedDomains?: string[];
  otlpEndpoints?: SquidConfig['otlpEndpoints'];
  apiProxyIp?: string;
  cliProxyIp?: string;
  brokerTlsSection?: string;
}): {
  portConfig: string;
  sslBumpSection: string;
  sslBumpUrlAccessSection: string;
  bumpedHttpsAccessSection: string;
} {
  const {
    port,
    sslBump,
    caFiles,
    sslDbPath,
    urlPatterns,
    domainsByProto,
    patternsByProto,
    cliProxyIp,
    otlpEndpoints,
  } = options;

  let sslBumpSection: string;
  let sslBumpUrlAccessSection = '';
  let bumpedHttpsAccessSection = '';
  let portConfig: string;

  const hasPlainDomainsForSslBump = domainsByProto.both.length > 0;
  const hasPatternsForSslBump = patternsByProto.both.length > 0;

  if (sslBump && caFiles && sslDbPath) {
    const httpsOnlyAcls: HttpsOnlyAcl[] = [];
    if (domainsByProto.https.length) httpsOnlyAcls.push('allowed_https_only');
    if (patternsByProto.https.length) httpsOnlyAcls.push('allowed_https_only_regex');
    sslBumpSection = generateSslBumpSection(
      caFiles,
      sslDbPath,
      hasPlainDomainsForSslBump,
      hasPatternsForSslBump,
      urlPatterns,
      Boolean(cliProxyIp),
      options.brokerTlsSection,
      otlpEndpoints,
      httpsOnlyAcls,
      [...new Set([...domainsByProto.both, ...domainsByProto.https].filter(domain => IPV4_REGEX.test(domain)))],
    );
    if (urlPatterns && urlPatterns.length > 0) {
      const urlAccessLines = urlPatterns
        .map((_, i) => `http_access allow allowed_url_${i}`)
        .join('\n');

      const denyAcls: string[] = [];
      if (hasPlainDomainsForSslBump) denyAcls.push('allowed_domains');
      else if (hasPatternsForSslBump) denyAcls.push('allowed_domains_regex');
      sslBumpUrlAccessSection = `
# Allow HTTPS requests matching URL patterns
${urlAccessLines}

# Deny requests that don't match URL patterns
${denyAcls.map(acl => `http_access deny !CONNECT ${acl}`).join('\n')}${httpsOnlyAcls.length ? '\nacl bumped_https proto HTTPS\n' + httpsOnlyAcls.map(acl => `http_access deny !CONNECT bumped_https ${acl}`).join('\n') : ''}
`;
    } else if (httpsOnlyAcls.length) {
      // A decrypted request is no longer CONNECT. Never grant this access to plain HTTP.
      bumpedHttpsAccessSection = [
        'acl bumped_https proto HTTPS',
        ...httpsOnlyAcls.map(acl => `http_access allow bumped_https ${acl}`),
      ].join('\n');
    }
    portConfig = '';
  } else {
    const tlsDomains = [...domainsByProto.both, ...domainsByProto.https];
    const tlsPlainDomains = tlsDomains.filter(domain => !IPV4_REGEX.test(domain));
    const allowedIps = tlsDomains.filter(domain => IPV4_REGEX.test(domain));
    const tlsDomainPatterns = [
      ...patternsByProto.both.map(pattern => pattern.regex),
      ...patternsByProto.https.map(pattern => pattern.regex),
    ];
    const normalizedBlockedDomains = (options.blockedDomains ?? []).map(
      domain => domain.replace(/^https?:\/\//, '').replace(/\/$/, '')
    );
    const {
      plainDomains: blockedPlainDomains,
      patterns: blockedPatterns,
    } = parseDomainList(normalizedBlockedDomains);
    sslBumpSection = generateTlsSniGuardSection({
      port,
      plainDomains: tlsPlainDomains,
      domainPatterns: tlsDomainPatterns,
      blockedDomains: blockedPlainDomains.map(entry => entry.domain),
      blockedDomainPatterns: blockedPatterns.map(pattern => pattern.regex),
      allowedIps,
      apiProxyIp: options.apiProxyIp,
      cliProxyIp,
      otlpEndpoints,
    });
    portConfig = '';
  }

  return {
    portConfig,
    sslBumpSection,
    sslBumpUrlAccessSection,
    bumpedHttpsAccessSection,
  };
}
