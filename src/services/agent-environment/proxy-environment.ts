import { WrapperConfig } from '../../types';
import { NetworkConfig } from '../squid-service';
import { buildNoProxyValue } from '../no-proxy-utils';
import { runtimeUsesIptables, runtimeUsesComposeAgent } from '../../container-runtime';
import { parseDifcProxyHost } from '../../host-env';

interface ProxyEnvironmentParams {
  config: WrapperConfig;
  networkConfig: NetworkConfig;
  environment: Record<string, string>;
}

export function buildProxyEnvironment(params: ProxyEnvironmentParams): void {
  const { config, networkConfig, environment } = params;

  const noProxyHosts: string[] = ['0.0.0.0', networkConfig.squidIp, networkConfig.agentIp];

  // Network-isolation (topology) mode has no iptables-init container, so the
  // only lever to keep intra-`awf-net` peer traffic out of Squid is NO_PROXY.
  // Exempt topology-attached peers (e.g. the MCP gateway `awmg-mcpg` and the
  // DIFC/cli-proxy `awmg-cli-proxy`) so proxy-aware clients (rmcp/undici)
  // connect to them directly instead of being routed through Squid and denied.
  //
  // Only meaningful when the agent actually shares `awf-net`, i.e. a
  // compose-managed agent (runc, gVisor). For microVM backends (Docker sbx) the
  // agent runs off `awf-net` and cannot resolve or route to these container
  // hostnames — adding them to NO_PROXY there would turn a Squid 403 into an
  // unroutable direct connection, so they are deliberately skipped. sbx reaches
  // gateway peers through its own proxy-chaining path, not NO_PROXY.
  // Cloud Hypervisor appends only its post-attach, revalidated peer names and
  // IPs later in buildCloudHypervisorGuestEnvironment().
  //
  // Hostname-only by design: peer IPs are not known at config-write time (they
  // are discovered after the network attach in cli-workflow's onNetworkReady),
  // and MCP URLs address peers by hostname (e.g. http://awmg-mcpg:8080), which
  // is what undici matches NO_PROXY against.
  if (config.networkIsolation && runtimeUsesComposeAgent(config.containerRuntime)) {
    // curl and wget ignore HTTP_PROXY for plain HTTP, and isolation has no DNAT fallback.
    environment.http_proxy = environment.HTTP_PROXY;

    if (config.topologyAttach) {
      noProxyHosts.push(...config.topologyAttach);
    }
    // The DIFC/cli-proxy host is addressed by proxy-aware clients directly and
    // must bypass Squid even when it isn't listed in topologyAttach.
    // Use parseDifcProxyHost to correctly strip scheme prefixes and handle
    // bracketed IPv6 (e.g. https://proxy.internal:443, [::1]:18443), since
    // undici matches NO_PROXY against the hostname only.
    if (config.difcProxyHost) {
      noProxyHosts.push(parseDifcProxyHost(config.difcProxyHost).host);
    }
  }

  // The MCP gateway is served on the network gateway (e.g. 172.30.0.1). In
  // standard mode an iptables NAT RETURN rule bypasses Squid for it. Runtimes
  // whose netstack can't use host-netns iptables (e.g. gVisor) have no such
  // bypass, so add the gateway to NO_PROXY so proxy-aware clients (rmcp) connect
  // to it directly instead of being routed through Squid and rejected.
  const gatewayNeedsNoProxy = (
    !config.networkIsolation &&
    config.enableHostAccess &&
    runtimeUsesComposeAgent(config.containerRuntime)
  ) || !runtimeUsesIptables(config.containerRuntime);
  if (gatewayNeedsNoProxy) {
    const subnetBase = networkConfig.subnet.split('/')[0];
    const parts = subnetBase.split('.');
    const networkGatewayIp = `${parts[0]}.${parts[1]}.${parts[2]}.1`;
    noProxyHosts.push('host.docker.internal', networkGatewayIp);
  }

  if (config.enableApiProxy && networkConfig.proxyIp) {
    // Include both IP and Docker service hostname — Node.js undici matches
    // NO_PROXY against the request hostname string, not the resolved IP.
    noProxyHosts.push(networkConfig.proxyIp, 'api-proxy');
  }

  if (config.difcProxyHost && networkConfig.cliProxyIp) {
    noProxyHosts.push(networkConfig.cliProxyIp, 'cli-proxy');
  }

  environment.NO_PROXY = buildNoProxyValue([...new Set(noProxyHosts)]);
  environment.no_proxy = environment.NO_PROXY;
}
