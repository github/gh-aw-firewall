import type { OtlpEndpoint, SquidConfig } from '../types/squid';
import { formatDomainForSquid, parseBlockedDomains } from './domain-acl';

export type ConnectOptions = Pick<SquidConfig,
  'otlpEndpoints' | 'blockedDomains' | 'enableDlp' | 'apiProxyIp' | 'apiProxyPorts'>;

export function usesCustomConnect(endpoint: OtlpEndpoint): boolean {
  return endpoint.protocol === 'https' && endpoint.port !== 443;
}

type ConnectDecision = {
  action: 'allow' | 'deny';
  aclName: string;
  domains: string[];
  ports?: number[];
  id: string;
  description: string;
};

/** Ordered exceptions and guards between the Safe_ports and !SSL_ports denials. */
export function buildConnectPolicy({
  otlpEndpoints = [], blockedDomains = [], enableDlp, apiProxyIp, apiProxyPorts,
}: ConnectOptions) {
  const collectors = otlpEndpoints.map((endpoint, index) => ({ endpoint, index }))
    .filter(({ endpoint }) => usesCustomConnect(endpoint));
  const ports = [...new Set(collectors.map(({ endpoint }) => endpoint.port))];
  const rules: ConnectDecision[] = [];
  const customConnect = 'CONNECT otlp_https_connect_ports';
  if (apiProxyIp) {
    rules.push({
      id: 'allow-from-api-proxy-connect',
      action: 'allow',
      aclName: 'from_api_proxy CONNECT',
      domains: ['*'],
      description: `Allow CONNECT requests from trusted API proxy ${apiProxyIp} on Safe_ports before non-TLS CONNECT is denied`,
    });
  }
  if (ports.length) {
    const { plainDomains, patterns } = parseBlockedDomains(blockedDomains);
    if (plainDomains.length) {
      rules.push({
        id: 'deny-otlp-connect-blocked-plain',
        action: 'deny',
        aclName: `${customConnect} blocked_domains`,
        domains: plainDomains.map(entry => formatDomainForSquid(entry.domain)),
        ports,
        description: 'Deny CONNECT to configured OTLP custom ports when the endpoint host is explicitly blocked',
      });
    }
    if (patterns.length) {
      rules.push({
        id: 'deny-otlp-connect-blocked-regex',
        action: 'deny',
        aclName: `${customConnect} blocked_domains_regex`,
        domains: patterns.map(pattern => pattern.regex),
        ports,
        description: 'Deny CONNECT to configured OTLP custom ports when the endpoint host matches a blocked pattern',
      });
    }
    if (enableDlp) {
      rules.push({
        id: 'deny-otlp-connect-dlp',
        action: 'deny',
        aclName: `${customConnect} dlp_blocked`,
        domains: [],
        ports,
        description: 'Deny CONNECT to configured OTLP custom ports when DLP detects a credential pattern',
      });
    }
  }
  for (const { endpoint, index } of collectors) {
    rules.push({
      id: `allow-otlp-https-connect-${index}`,
      action: 'allow',
      aclName: `CONNECT otlp_endpoint_${index}_host otlp_endpoint_${index}_port`,
      domains: [endpoint.hostname],
      ports: [endpoint.port],
      description: `Allow TLS CONNECT only to configured OTLP endpoint ${endpoint.hostname}:${endpoint.port}, subject to SNI validation`,
    });
  }
  if (apiProxyIp && apiProxyPorts?.length) {
    rules.push({
      id: 'allow-api-proxy-connect',
      action: 'allow',
      aclName: 'CONNECT allow_api_proxy_ip api_proxy_connect_ports',
      domains: [apiProxyIp],
      description: `Allow CONNECT to the API sidecar at ${apiProxyIp} on ports ${apiProxyPorts.join(', ')}`,
    });
  }
  if (ports.length) {
    rules.push({
      id: 'deny-unconfigured-otlp-connect-ports',
      action: 'deny',
      aclName: customConnect,
      domains: [],
      ports,
      description: `Deny CONNECT to custom HTTPS OTLP ports ${ports.join(', ')} except configured host/port pairs`,
    });
  }
  return { ports, rules };
}
