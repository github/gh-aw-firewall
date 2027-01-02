import { SQUID_PORT, SQUID_CONTAINER_NAME } from '../constants';
import { SslConfig } from '../host-env';
import { parseImageTag, assignImageSource } from '../image-tag';
import type { RuntimeImageName } from '../image-resolver';
import { logger } from '../logger';
import { WrapperConfig } from '../types';
import { applyHostPathPrefixToVolumes } from './host-path-prefix';
import { buildSquidEntrypoint, SQUID_CA_KEY_DIR, SQUID_CA_KEY_SOURCE } from './squid-entrypoint';

/** Network configuration passed to service builders */
export interface NetworkConfig {
  subnet: string;
  squidIp: string;
  agentIp: string;
  proxyIp?: string;
  dohProxyIp?: string;
  cliProxyIp?: string;
}

/** Image source configuration shared across service builders */
export interface ImageBuildConfig {
  useGHCR: boolean;
  registry: string;
  parsedTag: ReturnType<typeof parseImageTag>;
  projectRoot: string;
  resolveImage?: (name: RuntimeImageName) => string;
}

interface SquidServiceParams {
  config: WrapperConfig;
  networkConfig: NetworkConfig;
  sslConfig?: SslConfig;
  squidConfigContent?: string;
  squidLogsPath: string;
  imageConfig: ImageBuildConfig;
}

/**
 * AWF-owned top-level Squid log files repaired during container preflight.
 * Keep this explicit instead of globbing or recursive chowning so startup does
 * not traverse user-provided proxy log directories.
 */
export const SQUID_LOG_FILES = [
  '/var/log/squid/access.log',
  '/var/log/squid/audit.jsonl',
  '/var/log/squid/cache.log',
] as const;

/**
 * Builds the Squid proxy service configuration for Docker Compose.
 */
export function buildSquidService(params: SquidServiceParams): any {
  const { config, networkConfig, sslConfig, squidConfigContent, squidLogsPath, imageConfig } = params;
  const { useGHCR, registry, parsedTag, projectRoot, resolveImage } = imageConfig;

  // Build Squid volumes list
  // Note: squid.conf is NOT bind-mounted. Instead, it's passed as a base64-encoded
  // environment variable (AWF_SQUID_CONFIG_B64) and decoded by the entrypoint override.
  // This supports Docker-in-Docker (DinD) environments where the Docker daemon runs
  // in a separate container and cannot access files on the host filesystem.
  // See: https://github.com/github/gh-aw/issues/18385
  const squidVolumes = [
    `${squidLogsPath}:/var/log/squid:rw`,
  ];

  // Add SSL-related volumes if SSL Bump is enabled
  if (sslConfig) {
    squidVolumes.push(`${sslConfig.caFiles.certPath}:${sslConfig.caFiles.certPath}:ro`);
    squidVolumes.push(`${sslConfig.caFiles.keyPath}:${SQUID_CA_KEY_SOURCE}:ro`);
    // Mount SSL database at /var/spool/squid_ssl_db (Squid's expected location)
    squidVolumes.push(`${sslConfig.sslDbPath}:/var/spool/squid_ssl_db:rw`);
  }

  // Apply --docker-host-path-prefix to all bind-mount sources so the daemon
  // can resolve them on split runner/Docker daemon filesystems (e.g. ARC + DinD).
  const translatedSquidVolumes = applyHostPathPrefixToVolumes(squidVolumes, config.dockerHostPathPrefix);

  // Squid service configuration
  const squidService: any = {
    container_name: SQUID_CONTAINER_NAME,
    networks: {
      'awf-net': {
        ipv4_address: networkConfig.squidIp,
      },
    },
    volumes: translatedSquidVolumes,
    healthcheck: {
      test: ['CMD', 'nc', '-z', 'localhost', '3128'],
      interval: '2s',
      timeout: '2s',
      retries: 10,
      start_period: '5s',
    },
    ports: [`${SQUID_PORT}:${SQUID_PORT}`],
    // Squid sizes its descriptor table from RLIMIT_NOFILE, which can exceed a billion on DinD.
    ulimits: { nofile: { soft: 65536, hard: 65536 } },
    // Squid runs as PID 1 in the foreground (`exec squid -N`); if the process
    // itself crashes (e.g. transient resource pressure from many concurrent
    // proxied builds), the container exits and its network endpoint is torn
    // down. Without a restart policy, peers that already resolved Squid's IP
    // (e.g. the agent, via HTTP_PROXY/HTTPS_PROXY) see a bare `EHOSTUNREACH`
    // on their next connection attempt instead of a quick self-heal. Bound the
    // retry count so persistent startup failures (bad config, missing certs)
    // still surface promptly via the existing exited/unhealthy detection in
    // didContainerFailStartup() once retries are exhausted.
    restart: 'on-failure:3',
    // Security hardening: Drop unnecessary capabilities
    // Squid only needs network capabilities, not system administration capabilities
    cap_drop: [
      'NET_RAW',      // No raw socket access needed
      'SYS_ADMIN',    // No system administration needed
      'SYS_PTRACE',   // No process tracing needed
      'SYS_MODULE',   // No kernel module loading
      'MKNOD',        // No device node creation
      'AUDIT_WRITE',  // No audit log writing
      'SETFCAP',      // No setting file capabilities
    ],
    stop_grace_period: '2s',
  };

  // Inject squid.conf via environment variable instead of bind mount.
  // In Docker-in-Docker (DinD) environments, the Docker daemon runs in a separate
  // container and cannot access files on the host filesystem. Bind-mounting
  // squid.conf fails because the daemon creates a directory at the missing path.
  // Passing the config as a base64-encoded env var works universally because
  // env vars are part of the container spec sent via the Docker API.
  squidService.user = '0:0';
  if (sslConfig) {
    squidService.tmpfs = [`${SQUID_CA_KEY_DIR}:mode=0711`];
  }
  if (squidConfigContent) {
    const configB64 = Buffer.from(squidConfigContent).toString('base64');
    squidService.environment = {
      ...squidService.environment,
      AWF_SQUID_CONFIG_B64: configB64,
    };
  }
  squidService.entrypoint = [
    '/bin/bash', '-c',
    buildSquidEntrypoint(SQUID_LOG_FILES, Boolean(squidConfigContent), Boolean(sslConfig)),
  ];

  // Only enable host.docker.internal when explicitly requested via --enable-host-access
  // This allows containers to reach services on the host machine (e.g., MCP gateways)
  // Security note: When combined with allowing host.docker.internal domain,
  // containers can access any port on the host
  if (config.enableHostAccess) {
    squidService.extra_hosts = { 'host.docker.internal': 'host-gateway' };
    logger.debug('Host access enabled: host.docker.internal will resolve to host gateway');
  }

  // Use GHCR image or build locally. The published image already includes
  // OpenSSL and security_file_certgen, so SSL Bump does not force a local build.
  assignImageSource(squidService, {
    useGHCR,
    registry, imageName: 'squid', parsedTag, projectRoot, containerDir: 'squid',
  });
  if (useGHCR && resolveImage) squidService.image = resolveImage('squid');

  return squidService;
}
