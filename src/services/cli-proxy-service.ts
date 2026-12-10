import { CLI_PROXY_CONTAINER_NAME } from '../constants';
import { SQUID_PORT } from '../config/network-policy';
import { assignImageSource } from '../image-tag';
import { getSafeHostGid, getSafeHostUid } from '../host-identity';
import { logger } from '../logger';
import { WrapperConfig, CLI_PROXY_PORT } from '../types';
import { NetworkConfig, ImageBuildConfig } from './squid-service';
import { applyHostPathPrefixToVolumes } from './host-path-prefix';
import { buildContainerSecurityHardening } from './service-security';
import { buildNoProxyEnv } from './no-proxy-utils';
import { buildCliProxyEgressRelayService } from './cli-proxy-egress-relay-service';
import { CLI_PROXY_EGRESS_SERVICE_NAME, resolveCliProxyUpstream } from './cli-proxy-upstream';

export { isExternalDifcProxyHost, normalizeLoopbackDifcHost } from './cli-proxy-upstream';
export { CLI_PROXY_EGRESS_SERVICE_NAME } from './cli-proxy-upstream';

interface CliProxyBuildResult {
  /** The cli-proxy service definition to add to Docker Compose services. */
  service: any;
  /** Credential-free fixed-target relay used when the DIFC proxy is external. */
  relayService?: any;
  /**
   * Additional environment variables to merge into the agent container's environment.
   * These tell the agent how to reach the CLI proxy for GitHub API operations.
   */
  agentEnvAdditions: Record<string, string>;
}

export const CLI_PROXY_AUTH_PLACEHOLDER = 'awf-cli-proxy-placeholder';

interface CliProxyServiceParams {
  config: WrapperConfig;
  networkConfig: NetworkConfig;
  cliProxyLogsPath: string;
  imageConfig: ImageBuildConfig;
}

/**
 * Builds the CLI proxy sidecar service configuration and associated agent environment
 * mutations for connecting to an external DIFC proxy.
 */
export function buildCliProxyService(params: CliProxyServiceParams): CliProxyBuildResult {
  const { config, networkConfig, cliProxyLogsPath, imageConfig } = params;
  const { useGHCR, registry, parsedTag, projectRoot, resolveImage } = imageConfig;

  if (!networkConfig.cliProxyIp || !config.difcProxyHost) {
    throw new Error('buildCliProxyService: cliProxyIp and difcProxyHost are required');
  }

  const cliProxyIp = networkConfig.cliProxyIp;

  const {
    difcProxyHost,
    difcProxyPort,
    needsEgressRelay,
    cliProxyUpstreamHost,
  } = resolveCliProxyUpstream(config.difcProxyHost, config.networkIsolation, networkConfig.subnet);

  // --- CLI proxy HTTP server (Node.js + gh CLI) ---
  // Connects to external DIFC proxy via TCP tunnel for TLS hostname matching.
  // The TCP tunnel forwards localhost:${difcProxyPort} → ${cliProxyUpstreamHost}:${difcProxyPort}
  // so that gh CLI's GH_HOST=localhost:${difcProxyPort} matches the cert's SAN.
  const cliProxyService: any = {
    container_name: CLI_PROXY_CONTAINER_NAME,
    user: `${getSafeHostUid()}:${getSafeHostGid()}`,
    networks: {
      'awf-net': {
        ipv4_address: cliProxyIp,
      },
    },
    // Enable host.docker.internal resolution for connecting to host DIFC proxy
    extra_hosts: { 'host.docker.internal': 'host-gateway' },
    dns_search: [], // Disable inherited DNS search domains so Docker peer names resolve directly
    volumes: applyHostPathPrefixToVolumes(
      [
        // Log directory for HTTP server logs
        `${cliProxyLogsPath}:/var/log/cli-proxy:rw`,
        // Mount host CA cert for TLS verification
        ...(config.difcProxyCaCert ? [`${config.difcProxyCaCert}:/tmp/proxy-tls/ca.crt:ro`] : []),
      ],
      config.dockerHostPathPrefix,
    ),
    environment: {
      // In topology mode an external endpoint is reached only through the
      // credential-free fixed-target relay on awf-net.
      AWF_DIFC_PROXY_HOST: cliProxyUpstreamHost,
      AWF_DIFC_PROXY_PORT: difcProxyPort,
      // Route redirects returned by GitHub (including artifact downloads) through
      // Squid; cli-proxy remains isolated from the external bridge.
      HTTP_PROXY: `http://${networkConfig.squidIp}:${SQUID_PORT}`,
      HTTPS_PROXY: `http://${networkConfig.squidIp}:${SQUID_PORT}`,
      https_proxy: `http://${networkConfig.squidIp}:${SQUID_PORT}`,
      // Pass GITHUB_REPOSITORY for GH_REPO default in entrypoint
      ...(process.env.GITHUB_REPOSITORY && { GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY }),
      // gh requires a token to construct requests, but the local HTTP shim strips
      // this non-secret placeholder so the external DIFC proxy uses its own token.
      GH_TOKEN: CLI_PROXY_AUTH_PLACEHOLDER,
      ...(config.maxGithubApiPointsRest !== undefined && {
        AWF_MAX_GITHUB_API_POINTS_REST: String(config.maxGithubApiPointsRest),
      }),
      ...(config.maxGithubApiPointsGraphql !== undefined && {
        AWF_MAX_GITHUB_API_POINTS_GRAPHQL: String(config.maxGithubApiPointsGraphql),
      }),
      // Prevent curl/node from routing localhost or host.docker.internal through Squid
      ...buildNoProxyEnv(['host.docker.internal']),
    },
    healthcheck: {
      test: ['CMD', 'curl', '-f', `http://127.0.0.1:${CLI_PROXY_PORT}/health`],
      interval: '5s',
      timeout: '3s',
      retries: 5,
      start_period: '30s',
    },
    depends_on: {
      'squid-proxy': {
        condition: 'service_healthy',
      },
      ...(needsEgressRelay
        ? {
            [CLI_PROXY_EGRESS_SERVICE_NAME]: {
              condition: 'service_healthy',
            },
          }
        : {}),
    },
    // Security hardening and resource limits to prevent DoS attacks
    // Go's gh CLI uses multiple OS threads per call; leave headroom for parallel calls.
    ...buildContainerSecurityHardening({ memLimit: '256m', pidsLimit: 256, cpuShares: 256 }),
    stop_grace_period: '2s',
  };

  // Use GHCR image or build locally for the Node.js HTTP server container
  assignImageSource(cliProxyService, {
    useGHCR, registry, imageName: 'cli-proxy', parsedTag, projectRoot, containerDir: 'cli-proxy',
  });
  if (useGHCR && resolveImage) cliProxyService.image = resolveImage('cli-proxy');

  const relayService = needsEgressRelay
    ? buildCliProxyEgressRelayService({ difcProxyHost, difcProxyPort, imageConfig })
    : undefined;

  // Tell the agent how to reach the CLI proxy (use cli-proxy's own IP)
  const agentEnvAdditions: Record<string, string> = {
    AWF_CLI_PROXY_URL: `http://${cliProxyIp}:${CLI_PROXY_PORT}`,
    AWF_CLI_PROXY_IP: cliProxyIp,
  };

  logger.info(`CLI proxy sidecar enabled - connecting to external DIFC proxy at ${config.difcProxyHost}`);

  return { service: cliProxyService, relayService, agentEnvAdditions };
}
