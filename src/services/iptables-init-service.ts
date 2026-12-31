import { INIT_SIGNAL_DIR, IPTABLES_INIT_CONTAINER_NAME, LEGACY_INIT_SIGNAL_DIR, SQUID_PORT } from '../constants';
import { applyHostPathPrefixToVolumes } from './host-path-prefix';
import type { NetworkConfig } from './squid-service';

interface IptablesInitServiceParams {
  agentService: any;
  environment: Record<string, string>;
  networkConfig: NetworkConfig;
  initSignalDir: string;
  // When the Docker daemon resolves bind-mount sources from a different filesystem
  // view than the runner (e.g. ARC + DinD), translate the init-signal mount source
  // through the same prefix used for agent volumes. Without this, the agent and
  // iptables-init containers land on two different daemon-side directories and the
  // ready/output.log handshake silently fails ("No init container output log found").
  dockerHostPathPrefix?: string;
  // The IP that Docker resolves `host-gateway` to (i.e., the IP behind
  // `host.docker.internal` in the agent container). Passed to the init container
  // so it can create NAT bypass rules even though it cannot resolve
  // `host.docker.internal` itself (Docker rejects extra_hosts on containers
  // using network_mode: service:<other>).
  hostGatewayIp?: string;
}

/**
 * Builds the iptables-init container service configuration for Docker Compose.
 * This container shares the agent's network namespace and sets up NAT rules
 * without ever granting NET_ADMIN to the agent itself.
 */
export function buildIptablesInitService(params: IptablesInitServiceParams): any {
  const { agentService, environment, networkConfig, initSignalDir, dockerHostPathPrefix, hostGatewayIp } = params;
  const setupCommand = [
    'mkdir -p "$$AWF_INIT_SIGNAL_DIR"',
    '/usr/local/bin/setup-iptables.sh > "$$AWF_INIT_SIGNAL_DIR/output.log" 2>&1',
    'touch "$$AWF_INIT_SIGNAL_DIR/ready"',
  ].join(' && ');

  // The init-signal mount must use the same source path that the agent container uses,
  // otherwise the two containers bind to different daemon-side directories and the
  // ready-file handshake fails. buildAgentVolumes() applies dockerHostPathPrefix to its
  // mounts, so do the same here via the shared helper.
  //
  // The legacy path is bound here as well, and read-write. This container has its
  // own mount namespace, so the agent-side legacy bind is invisible to it and
  // cannot help. It matters because setup-iptables.sh in agent images released
  // before the signal directory moved to /run writes its audit dump to a
  // hardcoded LEGACY_INIT_SIGNAL_DIR path, under `set -e`: with the directory
  // absent the redirection fails, the script exits non-zero before the `touch`
  // above, and the agent waits out its full ready timeout and then fails. Both
  // paths are the same host directory, so a new image simply ignores this one.
  const [initSignalMount, legacyInitSignalMount] = applyHostPathPrefixToVolumes(
    [
      `${initSignalDir}:${INIT_SIGNAL_DIR}:rw`,
      `${initSignalDir}:${LEGACY_INIT_SIGNAL_DIR}:rw`,
    ],
    dockerHostPathPrefix,
  );

  // SECURITY: iptables init container - sets up NAT rules in a separate container
  // that shares the agent's network namespace but NEVER gives NET_ADMIN to the agent.
  // This eliminates the window where the agent holds NET_ADMIN during startup.
  const iptablesInitService: any = {
    container_name: IPTABLES_INIT_CONTAINER_NAME,
    // Share agent's network namespace so iptables rules apply to agent's traffic
    network_mode: 'service:agent',
    // Only mount the init signal volume and the iptables setup script
    volumes: [
      initSignalMount,
      legacyInitSignalMount,
    ],
    environment: {
      // Pass through environment variables needed by setup-iptables.sh
      // IMPORTANT: setup-iptables.sh reads SQUID_PROXY_HOST/PORT (not AWF_ prefixed).
      // Use the direct IP address since the init container (network_mode: service:agent)
      // may not have DNS resolution for compose service names.
      SQUID_PROXY_HOST: `${networkConfig.squidIp}`,
      SQUID_PROXY_PORT: String(SQUID_PORT),
      AWF_DNS_SERVERS: environment.AWF_DNS_SERVERS || '',
      AWF_BLOCKED_PORTS: environment.AWF_BLOCKED_PORTS || '',
      AWF_ENABLE_HOST_ACCESS: environment.AWF_ENABLE_HOST_ACCESS || '',
      AWF_ALLOW_HOST_PORTS: environment.AWF_ALLOW_HOST_PORTS || '',
      AWF_HOST_SERVICE_PORTS: environment.AWF_HOST_SERVICE_PORTS || '',
      // Pre-validated port specs: parsed once in TypeScript so setup-iptables.sh
      // can consume already-normalized specs without a second full parser.
      AWF_VALID_ALLOW_HOST_PORTS: environment.AWF_VALID_ALLOW_HOST_PORTS || '',
      AWF_VALID_HOST_SERVICE_PORTS: environment.AWF_VALID_HOST_SERVICE_PORTS || '',
      AWF_API_PROXY_IP: environment.AWF_API_PROXY_IP || '',
      AWF_DOH_ENABLED: environment.AWF_DOH_ENABLED || '',
      AWF_DOH_PROXY_IP: environment.AWF_DOH_PROXY_IP || '',
      AWF_CLI_PROXY_IP: environment.AWF_CLI_PROXY_IP || '',
      AWF_TESTCONTAINERS_PROXY_IP: environment.AWF_TESTCONTAINERS_PROXY_IP || '',
      AWF_SSL_BUMP_ENABLED: environment.AWF_SSL_BUMP_ENABLED || '',
      AWF_SSL_BUMP_INTERCEPT_PORT: environment.AWF_SSL_BUMP_INTERCEPT_PORT || '',
      AWF_HOST_GATEWAY_IP: hostGatewayIp || '',
      AWF_INIT_SIGNAL_DIR: INIT_SIGNAL_DIR,
    },
    depends_on: {
      'agent': {
        condition: 'service_healthy',
      },
    },
    // NET_ADMIN is required for iptables rule manipulation.
    // NET_RAW is required by iptables for netfilter socket operations.
    cap_add: ['NET_ADMIN', 'NET_RAW'],
    cap_drop: ['ALL'],
    // Override entrypoint to bypass the agent's entrypoint.sh, which contains an
    // "init container wait" loop that would deadlock (the init container waiting for itself).
    // The init container only needs to run setup-iptables.sh directly.
    entrypoint: ['/bin/bash'],
    // Run setup-iptables.sh then signal readiness; log output to shared volume for diagnostics
    command: ['-c', setupCommand],
    // Resource limits (init container exits quickly)
    mem_limit: '128m',
    pids_limit: 50,
    // Restart policy: never restart (init container runs once)
    restart: 'no',
  };

  // Use the same image/build as the agent container for the iptables init service
  if (agentService.image) {
    iptablesInitService.image = agentService.image;
  } else if (agentService.build) {
    iptablesInitService.build = agentService.build;
  }

  return iptablesInitService;
}
