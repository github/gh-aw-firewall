import {
  AGENT_IP,
  API_PROXY_IP,
  HOST_GATEWAY,
  NETWORK_SUBNET,
  SQUID_IP,
  SQUID_PORT,
  apiProxyPorts,
} from '../config/network-policy';
import { isInCidr } from './network-plan-cidr';
import { assertPort, assertPrivateIpv4, validatePlan } from './network-plan-validation';
import type { MicrovmAllowedEndpoint, MicrovmControlPeer, MicrovmNetworkPlan } from './network-types';

const BLOCKED_LINK_LOCAL_CIDR = '169.254.0.0/16';
const BLOCKED_MULTICAST_CIDR = '224.0.0.0/4';

export function generateMicrovmNftRuleset(plan: MicrovmNetworkPlan): string {
  validatePlan(plan);
  if (plan.tapEnabled === false) {
    const outputAllowRules = plan.allowedEndpoints.map((endpoint) =>
      `    oifname "${plan.namespaceVethName}" ip daddr ${endpoint.ip} ` +
      `tcp dport ${endpoint.port} ct state new,established counter accept`,
    );
    return [
      `table inet ${plan.nftTableName} {`,
      '  chain input {',
      '    type filter hook input priority filter; policy drop;',
      '    iifname "lo" accept',
      '    ct state established,related accept',
      '  }',
      '  chain output {',
      '    type filter hook output priority filter; policy drop;',
      '    oifname "lo" accept',
      '    ct state established,related accept',
      `    oifname "${plan.namespaceVethName}" ip daddr ${BLOCKED_LINK_LOCAL_CIDR} counter drop`,
      `    oifname "${plan.namespaceVethName}" ip daddr ${BLOCKED_MULTICAST_CIDR} counter drop`,
      `    oifname "${plan.namespaceVethName}" ip daddr ${plan.hostGatewayIp} counter drop`,
      `    oifname "${plan.namespaceVethName}" ip daddr ${plan.infrastructureIp} counter drop`,
      `    oifname "${plan.namespaceVethName}" udp dport 53 counter drop`,
      `    oifname "${plan.namespaceVethName}" tcp dport 53 counter drop`,
      ...outputAllowRules,
      '  }',
      '  chain forward {',
      '    type filter hook forward priority filter; policy drop;',
      '  }',
      '}',
      '',
    ].join('\n');
  }
  const allowRules = plan.allowedEndpoints.flatMap((endpoint) => [
    `    iifname "${plan.tapName}" oifname "${plan.namespaceVethName}" ` +
      `ether saddr ${plan.guestMac} ip saddr ${plan.guestIp} ` +
      `ip daddr ${endpoint.ip} tcp dport ${endpoint.port} ` +
      'ct state new,established counter accept',
  ]);
  const snatRules = plan.allowedEndpoints.map((endpoint) =>
    `    iifname "${plan.tapName}" oifname "${plan.namespaceVethName}" ` +
    `ip saddr ${plan.guestIp} ip daddr ${endpoint.ip} tcp dport ${endpoint.port} ` +
    `snat to ${plan.infrastructureIp}`,
  );

  return [
    `table inet ${plan.nftTableName} {`,
    '  chain input {',
    '    type filter hook input priority filter; policy drop;',
    '    iifname "lo" accept',
    '    ct state established,related accept',
    '  }',
    '  chain output {',
    '    type filter hook output priority filter; policy drop;',
    '    oifname "lo" accept',
    '    ct state established,related accept',
    '  }',
    '  chain forward {',
    '    type filter hook forward priority filter; policy drop;',
    '    ct state invalid counter drop',
    // `counter` on the anti-spoof/reverse-path rules below is purely
    // diagnostic (nftables does not track packet/byte hits on a rule
    // unless it includes an explicit `counter` object); it does not
    // change any accept/drop decision. This makes `nft -a list ruleset`
    // (captured in diagnostics) show exactly which rule is or isn't
    // matching guest<->host traffic without guessing.
    `    iifname "${plan.tapName}" ether saddr != ${plan.guestMac} counter drop`,
    `    iifname "${plan.tapName}" ip saddr != ${plan.guestIp} counter drop`,
    `    iifname "${plan.tapName}" ip daddr ${BLOCKED_LINK_LOCAL_CIDR} counter drop`,
    `    iifname "${plan.tapName}" ip daddr ${BLOCKED_MULTICAST_CIDR} counter drop`,
    `    iifname "${plan.tapName}" ip daddr ${plan.hostGatewayIp} counter drop`,
    `    iifname "${plan.tapName}" ip daddr ${plan.infrastructureIp} counter drop`,
    `    iifname "${plan.tapName}" udp dport 53 counter drop`,
    `    iifname "${plan.tapName}" tcp dport 53 counter drop`,
    // The return-leg accept rule below intentionally has no `ether daddr`
    // condition (an earlier version incorrectly required
    // `ether daddr <guest-mac>` here): at the forward hook, `ether daddr`
    // reflects the *incoming* frame's own L2 destination as it arrived on
    // iifname (this veth), which is this veth's own MAC address (assigned
    // by the kernel/bridge), never the guest's MAC -- the guest's MAC is
    // only ever a real L2 identity on the *other* side of the tap device,
    // a completely separate L2 segment. That condition could therefore
    // never match any real reply packet, silently discarding every
    // response (e.g. Squid's SYN-ACK) via this chain's own default-drop
    // policy with no visible counter anywhere. `ip daddr` (the guest's
    // real, post-un-SNAT IP) plus `ct state established,related` is both
    // necessary and sufficient to identify legitimate return traffic.
    `    iifname "${plan.namespaceVethName}" oifname "${plan.tapName}" ` +
      `ip daddr ${plan.guestIp} ` +
      'ct state established,related counter accept',
    ...allowRules,
    '  }',
    // A `prerouting` chain of type nat is required for the *return* leg
    // of the postrouting SNAT below to ever work: nftables only
    // activates nf_nat's automatic conntrack-based reverse translation
    // (undoing the SNAT for reply packets, e.g. Squid's SYN-ACK) for a
    // given (family, hook) pair once *some* chain registers a hook
    // there -- unlike legacy iptables, which always has both built-in.
    // Without this chain, a reply packet keeps its SNAT'd destination
    // address (the veth's own IP) all the way to the forward chain,
    // never matches the "ct state established,related" accept rule
    // above (which expects the guest's *real* IP), and is silently
    // dropped by this chain's own default policy -- with no visible
    // drop counter anywhere, since it never matched an explicit rule.
    // No explicit rules are needed here: conntrack's own NAT state
    // (recorded when postrouting first SNATs the outbound packet) does
    // the reverse translation automatically once this hook exists.
    '  chain prerouting {',
    '    type nat hook prerouting priority dstnat; policy accept;',
    '  }',
    '  chain postrouting {',
    '    type nat hook postrouting priority srcnat; policy accept;',
    ...snatRules,
    '  }',
    '}',
    '',
  ].join('\n');
}

export function createAllowedEndpoints(
  enableApiProxy: boolean,
  controlPeers: readonly MicrovmControlPeer[],
): readonly MicrovmAllowedEndpoint[] {
  const endpoints: MicrovmAllowedEndpoint[] = [{
    name: 'squid',
    ip: SQUID_IP,
    port: SQUID_PORT,
  }];
  if (enableApiProxy) {
    for (const [provider, port] of Object.entries(apiProxyPorts())) {
      endpoints.push({
        name: `api-proxy-${provider}`,
        ip: API_PROXY_IP,
        port,
      });
    }
  }
  for (const controlPeer of controlPeers) {
    assertPrivateIpv4(controlPeer.ip, 'control peer IP');
    if (
      !isInCidr(controlPeer.ip, NETWORK_SUBNET) ||
      controlPeer.ip === HOST_GATEWAY ||
      controlPeer.ip === AGENT_IP ||
      isInCidr(controlPeer.ip, BLOCKED_LINK_LOCAL_CIDR) ||
      isInCidr(controlPeer.ip, BLOCKED_MULTICAST_CIDR)
    ) {
      throw new Error(
        `Unsafe microVM control peer IP outside ${NETWORK_SUBNET}: ${controlPeer.ip}`,
      );
    }
    if (controlPeer.ports.length === 0) {
      throw new Error('microVM control peer must specify at least one TCP port');
    }
    for (const port of controlPeer.ports) {
      assertPort(port, 'control peer port');
      if (port === 53) {
        throw new Error('microVM control peer cannot enable direct DNS');
      }
      endpoints.push({ name: 'control-peer', ip: controlPeer.ip, port });
    }
  }

  const seen = new Set<string>();
  return endpoints.filter((endpoint) => {
    const key = `${endpoint.ip}:${endpoint.port}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
