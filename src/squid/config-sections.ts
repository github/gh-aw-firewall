import type { SquidConfig } from '../types';
import { generateDlpSquidConfig } from '../dlp';
import { DEFAULT_DNS_SERVERS } from '../dns-resolver';
import { formatDomainForSquid, type DomainsByProtocol, type PatternsByProtocol } from './domain-acl';
import { generateAllowedIpSection, generatePortAclsAndRules } from './port-acl-sections';
import { generateSslSections } from './ssl-config-sections';

function generateDlpSections(enableDlp?: boolean): {
  aclSection: string;
  accessSection: string;
} {
  if (!enableDlp) {
    return { aclSection: '', accessSection: '' };
  }

  const dlp = generateDlpSquidConfig();
  return {
    aclSection: '\n' + dlp.aclLines.join('\n') + '\n',
    accessSection: '\n' + dlp.accessRules.join('\n') + '\n',
  };
}

function generateApiProxySection(apiProxyIp?: string): string {
  return apiProxyIp ? `
# Allow connections to the AWF api-proxy sidecar before raw-IP deny rules.
# Some HTTP clients (e.g., Node.js fetch / undici ProxyAgent) route requests to
# the api-proxy via HTTP_PROXY without honouring NO_PROXY for raw IP addresses,
# causing them to arrive at Squid and be rejected by the raw-IP deny rule below.
# This allow rule fires first for the known api-proxy IP.
http_access allow allow_api_proxy_ip

# Allow the api-proxy sidecar unrestricted outbound through Squid.
# The sidecar must reach upstream API endpoints (e.g. api.anthropic.com for
# WIF/OIDC token exchange) that may not be in the agent's allow-list.
# The api-proxy is a trusted AWF component (not the agent threat model).
http_access allow from_api_proxy
` : '';
}

/**
 * Generate allow rules for trusted topology-peer hostnames in network-isolation
 * (topology) mode.
 *
 * Docker-internal peers such as an MCP gateway (`awmg-mcpg`) are typically
 * served on non-standard ports (e.g. 8080). The normal domain allowlist cannot
 * reach them because `http_access deny !Safe_ports` (80/443) fires first. These
 * peers are operator-attached and trusted (the same trust level as the direct
 * NO_PROXY connection), so we emit an explicit `http_access allow` per peer
 * *before* the Safe_ports and raw-IP deny rules, permitting any port.
 *
 * Scoped by dstdomain to the exact peer hostnames, so this does not widen access
 * to arbitrary internet destinations.
 */
function generateTopologyPeersSection(topologyPeers?: string[]): string {
  if (!topologyPeers || topologyPeers.length === 0) return '';

  const lines = [
    '# Allow trusted topology peers (network-isolation mode) on any port before',
    '# the Safe_ports and raw-IP deny rules. These are operator-attached',
    '# containers (e.g. an MCP gateway) served on non-standard ports; clients',
    '# that honour HTTP(S)_PROXY but ignore NO_PROXY reach them through Squid.',
  ];
  for (const peer of topologyPeers) {
    const aclName = `topology_peer_${peer.replace(/[^a-zA-Z0-9]/g, '_')}`;
    lines.push(`acl ${aclName} dstdomain ${formatDomainForSquid(peer)}`);
    lines.push(`http_access allow ${aclName}`);
  }
  return lines.join('\n') + '\n\n';
}

function generateDnsSection(dnsServers?: string[]): string {
  const servers = (dnsServers && dnsServers.length > 0) ? dnsServers.join(' ') : DEFAULT_DNS_SERVERS.join(' ');
  return `dns_nameservers ${servers}
# A single transient upstream DNS failure (e.g. a SERVFAIL from an overloaded
# resolver during concurrent container startup) must not turn into a sustained
# false-positive block of an allowlisted domain. Squid's default
# negative_dns_ttl (1 minute) caches that one failure and rejects every
# request for the same domain for up to 60 seconds. Shrinking it means the
# very next lookup attempt re-queries the resolver instead of replaying the
# cached failure.
negative_dns_ttl 1 seconds
# Retry another configured nameserver quickly while keeping the total timeout
# above the retry interval. If dns_timeout is equal to Squid's default
# dns_retransmit_interval (5 seconds), Squid can hit the total timeout before
# sending the retry to the fallback nameserver.
dns_retransmit_interval 1 seconds
dns_timeout 10 seconds`;
}

function generateConfigSections(options: {
  enableDlp?: boolean;
  port: number;
  sslBump?: boolean;
  caFiles?: SquidConfig['caFiles'];
  sslDbPath?: string;
  urlPatterns?: string[];
  blockedDomains?: string[];
  blockedAccessRules?: string[];
  domainsByProto: DomainsByProtocol;
  patternsByProto: PatternsByProtocol;
  enableHostAccess?: boolean;
  allowHostPorts?: string;
  apiProxyPorts?: number[];
  apiProxyIp?: string;
  dnsServers?: string[];
  topologyPeers?: string[];
  otlpEndpoints?: SquidConfig['otlpEndpoints'];
  otlpConnectAccessRules?: string;
  otlpConnectPolicyGuards?: string;
  cliProxyIp?: string;
  brokerTlsSection?: string;
}): {
  dlpAclSection: string;
  dlpAccessSection: string;
  portConfig: string;
  sslBumpSection: string;
  sslBumpUrlAccessSection: string;
  bumpedHttpsAccessSection: string;
  portAclsAndRules: string;
  apiProxySection: string;
  allowedIpSection: string;
  dnsSection: string;
  topologyPeersSection: string;
} {
  const {
    enableDlp,
    enableHostAccess,
    allowHostPorts,
    apiProxyPorts,
    apiProxyIp,
    dnsServers,
    topologyPeers,
    otlpEndpoints,
    otlpConnectAccessRules,
    otlpConnectPolicyGuards,
  } = options;

  const { aclSection: dlpAclSection, accessSection: dlpAccessSection } = generateDlpSections(enableDlp);
  const { portConfig, sslBumpSection, sslBumpUrlAccessSection, bumpedHttpsAccessSection } = generateSslSections(options);
  const portAclsAndRules = generatePortAclsAndRules(
    enableHostAccess,
    allowHostPorts,
    apiProxyPorts,
    otlpEndpoints,
    apiProxyIp,
    otlpConnectAccessRules,
    otlpConnectAccessRules ? otlpConnectPolicyGuards : '',
  );
  const apiProxySection = generateApiProxySection(apiProxyIp);
  const allowedIpSection = generateAllowedIpSection(options.domainsByProto, [
    ...(options.blockedAccessRules ?? []),
    ...(enableDlp ? ['http_access deny dlp_blocked'] : []),
  ], Boolean(options.sslBump && options.caFiles && options.sslDbPath), options.urlPatterns);
  const topologyPeersSection = generateTopologyPeersSection(topologyPeers);
  const dnsSection = generateDnsSection(dnsServers);

  return {
    dlpAclSection,
    dlpAccessSection,
    portConfig,
    sslBumpSection,
    sslBumpUrlAccessSection,
    bumpedHttpsAccessSection,
    portAclsAndRules,
    apiProxySection,
    allowedIpSection,
    dnsSection,
    topologyPeersSection,
  };
}

export { generateConfigSections as buildConfigSections };
