import { createHash } from 'crypto';
import {
  AGENT_IP,
  HOST_GATEWAY,
  NETWORK_SUBNET,
} from '../config/network-policy';
import {
  ENCLAVE_AGENT_API_PROXY_IP,
  ENCLAVE_AGENT_GITHUB_MCP_IP,
  ENCLAVE_AGENT_SUBNET,
  ENCLAVE_GITHUB_MCP_PORT,
} from '../enclave/network';
import { API_PROXY_PORTS } from '../types/ports';
import { integerToIpv4, ipv4ToInteger } from './network-plan-cidr';
import { createAllowedEndpoints } from './network-plan-endpoints';
import {
  assertInterfaceName,
  assertPositiveIdentity,
  assertSafeMicrovmRunId,
  validatePlan,
} from './network-plan-validation';
import type {
  MicrovmNetworkPlanAllocation,
  MicrovmNetworkPlan,
  MicrovmNetworkPlanOptions,
} from './network-types';

export { microvmCidrPrefixLength } from './network-plan-cidr';
export { generateMicrovmNftRuleset } from './network-plan-nft';
export { assertSafeMicrovmRunId } from './network-plan-validation';

const GUEST_NETWORK_BASE = ipv4ToInteger('100.64.0.0');
const GUEST_SUBNET_COUNT = 1 << 20;
const GUEST_PREFIX_LENGTH = 30;
const NETNS_DIRECTORY = '/var/run/netns';
export function createMicrovmNetworkPlan(
  runId: string,
  options: MicrovmNetworkPlanOptions,
  allocation?: MicrovmNetworkPlanAllocation,
): MicrovmNetworkPlan {
  assertSafeMicrovmRunId(runId);
  assertInterfaceName(options.infrastructureBridge, 'infrastructure bridge');
  assertPositiveIdentity(options.tapOwnerUid, 'tap owner uid');
  assertPositiveIdentity(options.tapOwnerGid, 'tap owner gid');
  if (options.enclaveAgent) {
    if (
      options.enableApiProxy ||
      options.controlPeer ||
      options.controlPeers?.length ||
      ![
        API_PROXY_PORTS.OPENAI,
        API_PROXY_PORTS.ANTHROPIC,
        API_PROXY_PORTS.COPILOT,
      ].includes(options.enclaveAgent.apiProxyPort) ||
      typeof options.enclaveAgent.githubDataPlane !== 'boolean'
    ) {
      throw new Error('Invalid closed microVM agent-enclave network options');
    }
  }

  const digest = createHash('sha256').update(runId).digest();
  const token = allocation?.resourceToken ?? digest.toString('hex').slice(0, 12);
  if (!/^[0-9a-f]{12}$/.test(token)) {
    throw new Error(`Unsafe microVM resource token: ${token}`);
  }
  const subnetIndex = allocation?.subnetIndex
    ?? (digest.readUInt32BE(0) & (GUEST_SUBNET_COUNT - 1));
  if (!Number.isInteger(subnetIndex) || subnetIndex < 0 || subnetIndex >= GUEST_SUBNET_COUNT) {
    throw new Error(`Invalid microVM subnet index: ${subnetIndex}`);
  }
  const subnetBase = GUEST_NETWORK_BASE + subnetIndex * 4;
  const guestGatewayIp = integerToIpv4(subnetBase + 1);
  const guestIp = integerToIpv4(subnetBase + 2);
  const guestMac = [
    0x02,
    digest[4],
    digest[5],
    digest[6],
    digest[7],
    digest[8],
  ].map((byte) => byte.toString(16).padStart(2, '0')).join(':');

  const namespaceName = `awfvm-${token}`;
  const tapName = `vmt${token}`;
  const hostVethName = `vmh${token}`;
  const namespaceVethName = `vmn${token}`;
  const nftTableName = `awf_vm_${token}`;
  for (const [label, name] of [
    ['TAP', tapName],
    ['host veth', hostVethName],
    ['namespace veth', namespaceVethName],
  ] as const) {
    assertInterfaceName(name, label);
  }

  const allowedEndpoints = options.enclaveAgent
    ? [
        { name: 'enclave-api-proxy', ip: ENCLAVE_AGENT_API_PROXY_IP, port: options.enclaveAgent.apiProxyPort },
        ...(options.enclaveAgent.githubDataPlane
          ? [{ name: 'github-data-plane', ip: ENCLAVE_AGENT_GITHUB_MCP_IP, port: ENCLAVE_GITHUB_MCP_PORT }]
          : []),
      ]
    : createAllowedEndpoints(
        options.enableApiProxy,
        [
          ...(options.controlPeer ? [options.controlPeer] : []),
          ...(options.controlPeers ?? []),
        ],
      );
  const plan: MicrovmNetworkPlan = {
    ...(options.enclaveAgent ? { mode: 'enclave-agent' as const } : {}),
    runId,
    resourceToken: token,
    ...(allocation?.reservationPath ? { reservationPath: allocation.reservationPath } : {}),
    namespaceName,
    netnsPath: `${NETNS_DIRECTORY}/${namespaceName}`,
    nftTableName,
    hostForwardRuleComment: `awf-microvm-${token}`,
    infrastructureBridge: options.infrastructureBridge,
    hostVethName,
    namespaceVethName,
    tapName,
    infrastructureIp: allocation?.infrastructureIp ?? (options.enclaveAgent ? '172.31.0.20' : AGENT_IP),
    infrastructureCidr: options.enclaveAgent ? ENCLAVE_AGENT_SUBNET : NETWORK_SUBNET,
    hostGatewayIp: options.enclaveAgent ? '172.31.0.1' : HOST_GATEWAY,
    guestSubnet: `${integerToIpv4(subnetBase)}/${GUEST_PREFIX_LENGTH}`,
    guestIp,
    guestGatewayIp,
    guestPrefixLength: GUEST_PREFIX_LENGTH,
    guestMac,
    tapOwnerUid: options.tapOwnerUid,
    tapOwnerGid: options.tapOwnerGid,
    tapVnetHdr: options.tapVnetHdr ?? false,
    tapEnabled: options.createTap ?? true,
    allowedEndpoints,
    networkInterface: {
      iface_id: 'eth0',
      host_dev_name: tapName,
      guest_mac: guestMac,
    },
  };
  validatePlan(plan);
  return plan;
}
