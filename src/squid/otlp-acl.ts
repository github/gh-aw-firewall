import type { SquidConfig } from '../types';
import { assertSafeForSquidConfig } from './domain-acl';

export function buildOtlpAclSections(otlpEndpoints: SquidConfig['otlpEndpoints']): {
  aclLines: string[];
  accessRules: string;
  connectAccessRules: string;
} {
  const aclLines = (otlpEndpoints ?? []).flatMap((endpoint, index) => [
    `acl otlp_endpoint_${index}_host dstdomain ${assertSafeForSquidConfig(endpoint.hostname)}`,
    `acl otlp_endpoint_${index}_port port ${endpoint.port}`,
    ...(endpoint.protocol === 'https'
      ? [`acl otlp_endpoint_${index}_sni ssl::server_name --client-requested ${assertSafeForSquidConfig(endpoint.hostname)}`]
      : []),
  ]);
  if (aclLines.length > 0) {
    aclLines.unshift('', '# Exact host and port ACLs for configured OTLP collectors');
  }
  const accessRules = (otlpEndpoints ?? [])
    .map((endpoint, index) => endpoint.protocol === 'https' && endpoint.port !== 443
      ? ''
      : `http_access allow ${endpoint.protocol === 'http' ? '!CONNECT ' : 'CONNECT '}otlp_endpoint_${index}_host otlp_endpoint_${index}_port`)
    .filter(Boolean)
    .join('\n');
  const connectAccessRules = (otlpEndpoints ?? [])
    .map((endpoint, index) => endpoint.protocol === 'https' && endpoint.port !== 443
      ? `http_access allow CONNECT otlp_endpoint_${index}_host otlp_endpoint_${index}_port`
      : '')
    .filter(Boolean)
    .join('\n');

  return { aclLines, accessRules, connectAccessRules };
}
