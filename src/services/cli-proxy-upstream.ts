import { NETWORK_SUBNET } from '../config/network-policy';
import { isValidIPv4, isValidIPv6 } from '../domain-utils';
import { parseDifcProxyHost } from '../host-env';
import { WrapperConfig } from '../types';

export const CLI_PROXY_EGRESS_SERVICE_NAME = 'cli-proxy-egress';

/**
 * Returns true when `ip` (a dotted-quad IPv4 literal) falls inside `cidr`
 * (e.g. `172.30.0.0/24`). Used to recognize a DIFC proxy that was given a
 * static address on `awf-net` itself — such a host is a Compose sibling, not
 * an external endpoint, regardless of it being spelled as an IP literal.
 */
function isIPv4InCidr(ip: string, cidr: string): boolean {
  const [rangeIp, prefixLenStr] = cidr.split('/');
  const prefixLen = Number(prefixLenStr);
  const toInt = (addr: string): number | null => {
    const octets = addr.split('.').map(Number);
    if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return null;
    return octets.reduce((acc, o) => (acc << 8) + o, 0) >>> 0;
  };
  const ipInt = toInt(ip);
  const rangeInt = toInt(rangeIp);
  if (ipInt === null || rangeInt === null || Number.isNaN(prefixLen)) return false;
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (rangeInt & mask);
}

/**
 * Rewrites a DIFC proxy host that refers to the cli-proxy container's own
 * loopback interface (`localhost`, `127.0.0.0/8`, `::1`) to
 * `host.docker.internal`.
 *
 * `tcp-tunnel.js` binds `localhost:<port>` inside the cli-proxy container and
 * forwards to `AWF_DIFC_PROXY_HOST`. If that host were left as a loopback
 * literal, the tunnel would dial itself instead of the runner-host proxy it
 * is meant to reach — a self-connect, not a route to the host. Any loopback
 * spelling can only sensibly mean "the DIFC proxy on the runner host", so it
 * is normalized to the host gateway name rather than merely classified as
 * external.
 */
export function normalizeLoopbackDifcHost(host: string): string {
  const normalized = host.trim().toLowerCase();
  if (normalized === 'localhost' || normalized === '::1' || normalized.startsWith('127.')) {
    return 'host.docker.internal';
  }
  return host;
}

/**
 * Returns true when the DIFC proxy lives outside the AWF Compose project — on
 * the runner host (`host.docker.internal`, a bare non-`awf-net` IP) or behind
 * a public DNS name — rather than as a sibling container attached to
 * `awf-net`.
 *
 * In network-isolation mode `awf-net` is `internal: true`, so an external DIFC
 * endpoint must be reached through a credential-free fixed-target relay. The
 * credential-bearing cli-proxy itself must remain on `awf-net`.
 *
 * Callers must pass the host through {@link normalizeLoopbackDifcHost} first
 * so loopback spellings are already resolved to `host.docker.internal`.
 *
 * Caveat: a single-label host (no dot, e.g. `difcproxy`) is always treated as
 * an attached sibling. A genuinely external DIFC proxy addressed by a bare,
 * search-domain-resolved DNS label would be misclassified and remain
 * unreachable — that host must be given a dotted name (or a literal IP
 * outside `awf-net`'s subnet) to be recognized as external.
 *
 * `subnet` defaults to the fixed policy `NETWORK_SUBNET`, but callers must
 * pass the effective (possibly `--network-subnet`-relocated) subnet so an IP
 * literal inside a relocated `awf-net` is still recognized as an attached
 * sibling rather than misclassified as external.
 */
export function isExternalDifcProxyHost(host: string, subnet: string = NETWORK_SUBNET): boolean {
  const normalized = host.trim().toLowerCase();
  if (!normalized) return false;
  if (isValidIPv4(normalized)) return !isIPv4InCidr(normalized, subnet);
  if (isValidIPv6(normalized)) return true;
  // Dotted names (host.docker.internal, difc.example.com) resolve outside the
  // Compose project; bare labels are Docker service/container names.
  return normalized.includes('.');
}

export interface CliProxyUpstream {
  difcProxyHost: string;
  difcProxyPort: string;
  needsEgressRelay: boolean;
  cliProxyUpstreamHost: string;
}

/**
 * Resolves the parsed DIFC proxy target and whether an isolated topology needs
 * the fixed-target egress relay.
 */
export function resolveCliProxyUpstream(
  difcProxyHostValue: string,
  networkIsolation: WrapperConfig['networkIsolation'],
  subnet: string,
): CliProxyUpstream {
  const { host: parsedDifcProxyHost, port: difcProxyPort } = parseDifcProxyHost(difcProxyHostValue);
  const difcProxyHost = normalizeLoopbackDifcHost(parsedDifcProxyHost);
  const needsEgressRelay = !!networkIsolation && isExternalDifcProxyHost(difcProxyHost, subnet);

  return {
    difcProxyHost,
    difcProxyPort,
    needsEgressRelay,
    cliProxyUpstreamHost: needsEgressRelay ? CLI_PROXY_EGRESS_SERVICE_NAME : difcProxyHost,
  };
}
