import type { NvxOneShotNetworkPlan } from './one-shot-adapter';
import type { NvxOneShotOutcome } from './outcome';

export function assertNetworkPlan(network: NvxOneShotNetworkPlan): void {
  assertIpv4Cidr(network.guestAddress, 'NVX guest network address');
  if (network.proxyAddress !== undefined) {
    assertIpv4Endpoint(network.proxyAddress, 'NVX network proxy address');
  }
  for (const value of [
    ...(network.egressAllow ?? []),
    ...(network.egressDeny ?? []),
    ...(network.hostLoopbackForwards ?? []),
  ]) {
    if (!value || value.includes('\0') || /\s/.test(value)) {
      throw new Error(`Invalid NVX network rule: ${value}`);
    }
  }
}

export function assertNetworkPolicy(
  requested: NvxOneShotNetworkPlan,
  outcome: NvxOneShotOutcome,
): void {
  const expectedHostLoopback = (requested.hostLoopbackForwards?.length ?? 0) > 0
    ? 'allow'
    : 'deny';
  const expectedAllowRules = requested.egressAllow?.length ?? 0;
  const expectedDenyRules = requested.egressDeny?.length ?? 0;
  if (
    outcome.networkPolicy.status !== 'applied' ||
    outcome.networkPolicy.statusCode !== 0 ||
    outcome.networkPolicy.mode !== 'rules' ||
    outcome.networkPolicy.allowRuleCount !== expectedAllowRules ||
    outcome.networkPolicy.denyRuleCount !== expectedDenyRules ||
    outcome.networkPolicy.hostLoopback !== expectedHostLoopback
  ) {
    throw new Error(
      'NVX structured network policy does not match the requested fail-closed policy',
    );
  }
}

function assertIpv4Cidr(value: string, label: string): void {
  const [address, prefix, ...extra] = value.split('/');
  if (
    extra.length > 0 ||
    !isIpv4Address(address) ||
    prefix === undefined ||
    !Number.isInteger(Number(prefix)) ||
    Number(prefix) < 0 ||
    Number(prefix) > 32
  ) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
}

function assertIpv4Endpoint(value: string, label: string): void {
  const separator = value.lastIndexOf(':');
  const address = value.slice(0, separator);
  const port = Number(value.slice(separator + 1));
  if (
    separator < 1 ||
    !isIpv4Address(address) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
}

function isIpv4Address(value: string): boolean {
  const octets = value.split('.');
  return octets.length === 4 && octets.every((octet) => {
    if (!/^\d{1,3}$/.test(octet)) return false;
    const numeric = Number(octet);
    return numeric >= 0 && numeric <= 255 && String(numeric) === octet;
  });
}
