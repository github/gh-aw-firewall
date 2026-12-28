import type { SquidConfig } from '../types';
import { allowedIpEntries, type DomainsByProtocol } from './domain-acl';
import { validateAndSanitizeHostAccessPort, validateApiProxyPort } from './validation';

export function generatePortAclsAndRules(
  enableHostAccess?: boolean,
  allowHostPorts?: string,
  apiProxyPorts?: number[],
  otlpEndpoints?: SquidConfig['otlpEndpoints'],
  apiProxyIp?: string,
  otlpConnectAccessRules?: string,
  otlpConnectPolicyGuards?: string,
): string {
  let portAclsSection = `# Port ACLs
acl SSL_ports port 443
acl Safe_ports port 80          # HTTP
acl Safe_ports port 443         # HTTPS`;

  if (enableHostAccess && allowHostPorts) {
    const ports = allowHostPorts.split(',').map(p => p.trim());
    for (const port of ports) {
      const sanitizedPort = validateAndSanitizeHostAccessPort(port);
      portAclsSection += `\nacl Safe_ports port ${sanitizedPort}      # User-specified via --allow-host-ports`;
    }
  }

  portAclsSection += `\nacl CONNECT method CONNECT`;

  if (apiProxyIp) {
    portAclsSection += `\nacl allow_api_proxy_ip dst -n ${apiProxyIp}`;
    portAclsSection += `\nacl from_api_proxy src ${apiProxyIp}/32`;
  }

  if (apiProxyPorts && apiProxyPorts.length > 0) {
    for (const proxyPort of apiProxyPorts) {
      validateApiProxyPort(proxyPort);
      portAclsSection += `\nacl Safe_ports port ${proxyPort}     # AWF api-proxy sidecar`;
      if (apiProxyIp) {
        portAclsSection += `\nacl api_proxy_connect_ports port ${proxyPort}`;
      }
    }
  }

  for (const port of [...new Set((otlpEndpoints ?? []).map(endpoint => endpoint.port))]) {
    if (port !== 80 && port !== 443) {
      const sanitizedPort = validateAndSanitizeHostAccessPort(String(port));
      portAclsSection += `\nacl Safe_ports port ${sanitizedPort}     # OTLP collector endpoint`;
    }
  }

  for (const port of [...new Set((otlpEndpoints ?? [])
    .filter(endpoint => endpoint.protocol === 'https' && endpoint.port !== 443)
    .map(endpoint => endpoint.port))]) {
    const sanitizedPort = validateAndSanitizeHostAccessPort(String(port));
    portAclsSection += `\nacl SSL_ports port ${sanitizedPort}     # HTTPS OTLP collector endpoint`;
  }
  const otlpHttpsPorts = [...new Set((otlpEndpoints ?? [])
    .filter(endpoint => endpoint.protocol === 'https' && endpoint.port !== 443)
    .map(endpoint => endpoint.port))];
  if (otlpHttpsPorts.length > 0) {
    portAclsSection += `\nacl otlp_https_connect_ports port ${otlpHttpsPorts.join(' ')}`;
  }

  return `${portAclsSection}

# Access rules
# Deny unsafe ports (only allow Safe_ports defined above)
http_access deny !Safe_ports
${apiProxyIp ? 'http_access allow from_api_proxy CONNECT\n' : ''}${otlpConnectPolicyGuards ? `${otlpConnectPolicyGuards}\n` : ''}${otlpConnectAccessRules ? `${otlpConnectAccessRules}\n` : ''}${apiProxyIp && apiProxyPorts?.length ? '# Preserve non-TLS CONNECT to the AWF API sidecar only on its configured ports.\nhttp_access allow CONNECT allow_api_proxy_ip api_proxy_connect_ports\n' : ''}${otlpHttpsPorts.length > 0 ? 'http_access deny CONNECT otlp_https_connect_ports\n' : ''}# Reject non-TLS tunnels: their HTTP Host header is invisible to domain ACLs.
http_access deny CONNECT !SSL_ports`;
}

/**
 * Generate allow rules for raw IP addresses that appear in the allowed domains list.
 *
 * Squid's raw-IP deny rules (`http_access deny dst_ipv4/dst_ipv6`) block all
 * requests to IP addresses to prevent bypassing domain-based filtering.  However,
 * when the operator explicitly whitelists an IP (e.g. `172.30.0.1` for the MCP
 * gateway), those requests must be allowed.  This function emits `dst`-based
 * allow rules that fire *before* the blanket raw-IP deny. The `-n` flag keeps
 * these exceptions from resolving hostnames before domain filtering.
 */
export function generateAllowedIpSection(
  domains: DomainsByProtocol,
  denyRules: string[] = [],
  fullSslBump = false,
  urlPatterns: string[] = [],
): string {
  const ips = allowedIpEntries(domains);
  if (ips.length === 0) return '';

  const lines = [
    '# Allow explicitly whitelisted IP addresses before raw-IP deny rules.',
    '# When an operator adds a raw IP to --allow-domains (e.g. for the MCP gateway),',
    '# it must be allowed through before the blanket dst_ipv4/dst_ipv6 deny.',
  ];
  const declared = new Set<string>();
  const guards = denyRules.map(rule => rule.replace(/^http_access deny /, ' !')).join('');
  if (fullSslBump) lines.push('acl ip_bumped_https proto HTTPS');
  for (const { ip, protocol, aclName } of ips) {
    if (!declared.has(ip)) {
      lines.push(`acl ${aclName} dst -n ${ip}`);
      declared.add(ip);
    }
    if (fullSslBump) {
      if (protocol !== 'https') {
        lines.push(`http_access allow !CONNECT !ip_bumped_https ${aclName}${guards}`);
      }
      if (protocol !== 'http') {
        lines.push(`http_access allow CONNECT ${aclName}${guards}`);
        const urls = urlPatterns.length ? urlPatterns.map((_, i) => ` allowed_url_${i}`) : [''];
        for (const url of urls) {
          lines.push(`http_access allow !CONNECT ip_bumped_https ${aclName}${url}${guards}`);
        }
      }
    } else if (protocol === 'both') {
      lines.push(`http_access allow ${aclName}${guards}`);
    } else {
      const method = protocol === 'https' ? 'CONNECT' : '!CONNECT';
      lines.push(`http_access allow ${method} ${aclName}${guards}`);
    }
  }
  return lines.join('\n') + '\n';
}
