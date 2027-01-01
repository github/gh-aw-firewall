import { AGENT_CONTAINER_NAME } from '../constants';
import { getSafeHostUid, getSafeHostGid } from '../host-identity';
import { resolveAgentImageConfig } from './agent-image-config';
import { resolveDockerRuntime, runtimeNeedsStaticDns, runtimeUsesComposeAgent } from '../container-runtime';
import { buildInternalServiceHosts } from './internal-service-hosts';
import { logger } from '../logger';
import { dockerSensitiveTmpfs } from '../sensitive-paths';
import { WrapperConfig } from '../types';
import { NetworkConfig, ImageBuildConfig } from './squid-service';
import { withInputPreflight } from '../input-preflight';
import { harnessContext } from '../harness-observation';
import {
  supportsDockerHarnessObservation, withDockerHarnessObservation, dockerHarnessTmpfs,
  DOCKER_HARNESS_ENVIRONMENT_LABEL,
} from '../docker-harness-observation';

// Re-export functions for backwards compatibility
export { buildAgentEnvironment } from './agent-environment/environment-builder';
export { buildAgentVolumes } from './agent-volumes';
export { buildIptablesInitService } from './iptables-init-service';

// ─── Agent Service ────────────────────────────────────────────────────────────

interface AgentServiceParams {
  config: WrapperConfig;
  networkConfig: NetworkConfig;
  environment: Record<string, string>;
  agentVolumes: string[];
  dnsServers: string[];
  imageConfig: ImageBuildConfig;
}

/**
 * Builds the security and capability configuration for the agent container.
 *
 * Extracts all security-critical fields so they can be audited and tested in
 * isolation, independently of the full agent service configuration.
 */
function buildAgentSecurityConfig(config: WrapperConfig): any {
  return {
    // SECURITY: /tmp and the chroot-visible /host/tmp must be private filesystems.
    // Binding the runner's /tmp exposes host IPC endpoints, including unauthenticated
    // CoreCLR debug pipes created by GitHub Runner processes.
    //
    // /host/dev/shm: /dev is bind-mounted read-only (/dev:/host/dev:ro), which makes
    // /dev/shm read-only after chroot /host. POSIX semaphores and shared memory
    // (used by python/black's blackd server and other tools) require a writable /dev/shm.
    // A tmpfs overlay at /host/dev/shm provides a writable, isolated in-memory filesystem.
    // Security: Docker containers use their own IPC namespace (no --ipc=host), so shared
    // memory is fully isolated from the host and other containers. Size is capped at 64MB
    // (Docker's default). Private tmpfs mounts retain nosuid; sensitive overlays are noexec.
    tmpfs: [
      // Never share the host temporary root: same-UID host runtime IPC (including
      // endpoints created after startup) must remain outside the agent mount tree.
      // Executable temporary files are required by compilers and setup tools.
      '/tmp:rw,exec,nosuid,nodev,size=2097152k',
      '/host/tmp:rw,exec,nosuid,nodev,size=2097152k',
      ...(config.runnerTopology === 'arc-dind' && config.chrootRuntimeHome
        ? [`/host${config.chrootRuntimeHome}:rw,exec,nosuid,nodev,size=1g,uid=${config.chrootIdentity?.uid ?? getSafeHostUid()},gid=${config.chrootIdentity?.gid ?? getSafeHostGid()},mode=0700`]
        : []),
      ...dockerSensitiveTmpfs(config.workDir),
      '/host/dev/shm:rw,noexec,nosuid,nodev,size=65536k',
    ],
    // SECURITY: NET_ADMIN is NOT granted to the agent container.
    // iptables setup is performed by the awf-iptables-init service which shares
    // the agent's network namespace via network_mode: "service:agent".
    // SYS_CHROOT is required for chroot operations.
    // SYS_ADMIN is required to mount procfs at /host/proc (required for
    // dynamic /proc/self/exe resolution needed by .NET CLR and other runtimes).
    // Security: SYS_CHROOT and SYS_ADMIN are dropped before running user commands
    // via 'capsh --drop=cap_sys_chroot,cap_sys_admin' in entrypoint.sh.
    cap_add: ['SYS_CHROOT', 'SYS_ADMIN'],
    // Drop capabilities to reduce attack surface (security hardening)
    cap_drop: [
      'NET_RAW',      // Prevents raw socket creation (iptables bypass attempts)
      'SYS_PTRACE',   // Prevents process inspection/debugging (container escape vector)
      'SYS_MODULE',   // Prevents kernel module loading
      'SYS_RAWIO',    // Prevents raw I/O access
      'MKNOD',        // Prevents device node creation
    ],
    // Apply seccomp profile and no-new-privileges to restrict dangerous syscalls and prevent privilege escalation
    // AppArmor is set to unconfined to allow mounting procfs at /host/proc
    // (Docker's default AppArmor profile blocks mount). This is safe because SYS_ADMIN is
    // dropped via capsh before user code runs, so user code cannot mount anything.
    security_opt: [
      'no-new-privileges:true',
      `seccomp=${config.workDir}/seccomp-profile.json`,
      'apparmor:unconfined',
    ],
    // Resource limits to prevent DoS attacks
    // Default 6g matches ~85% of GitHub Actions runner RAM (7GB),
    // with swap unlimited so the kernel can use swap as a pressure valve
    // instead of immediately OOM-killing the agent process.
    mem_limit: config.memoryLimit || '6g',
    // Compose requires the unlimited-swap sentinel to be a YAML integer.
    memswap_limit: config.memoryLimit ?? -1,
    // Default 1000 matches the historical hardcoded ceiling; configurable via
    // --pids-limit / container.pidsLimit for JVM-heavy builds (javac, Android
    // manifest merger) that spawn many threads and hit "unable to create native
    // thread" errors under concurrent load. See github/gh-aw-firewall#7148.
    pids_limit: config.pidsLimit || 1000,
    cpu_shares: 1024,          // Default CPU share
  };
}

/**
 * Builds the agent container service configuration for Docker Compose.
 */
export function buildAgentService(params: AgentServiceParams): any {
  const { config, networkConfig, environment, agentVolumes, dnsServers, imageConfig } = params;
  // Agent service configuration
  const agentService: any = {
    container_name: AGENT_CONTAINER_NAME,
    networks: {
      'awf-net': {
        ipv4_address: networkConfig.agentIp,
      },
    },
    // When DoH is enabled, route DNS through the DoH proxy sidecar instead of external DNS
    dns: config.dnsOverHttps && networkConfig.dohProxyIp
      ? [networkConfig.dohProxyIp, '127.0.0.11']
      : dnsServers, // Use configured DNS servers (prevents DNS exfiltration)
    dns_search: [], // Disable DNS search domains to prevent embedded DNS fallback
    volumes: agentVolumes,
    environment,
    depends_on: {
      'squid-proxy': {
        condition: 'service_healthy',
      },
    },
    ...buildAgentSecurityConfig(config),
    stdin_open: true,
    tty: config.tty || false, // Use --tty flag, default to false for clean logs
    // Healthcheck ensures the agent process is alive and its PID is visible in /proc
    // before the iptables-init container tries to join via network_mode: service:agent.
    // Without this, there's a race where the init container tries to look up the agent's
    // PID in /proc/PID/ns/net before the kernel has made it visible.
    healthcheck: {
      test: ['CMD-SHELL', 'true'],
      interval: '1s',
      timeout: '1s',
      retries: 3,
      start_period: '1s',
    },
    // Escape $ with $$ for Docker Compose variable interpolation
    command: ['/bin/bash', '-c', withDockerHarnessObservation(
      config, harnessContext(config), withInputPreflight(config.agentCommand, config.inputDirs),
    ).replace(/\$/g, '$$$$')],
  };
  if (supportsDockerHarnessObservation(config)) {
    agentService.tmpfs.push(...dockerHarnessTmpfs(
      environment.AWF_CHROOT_IDENTITY_UID || environment.AWF_USER_UID,
      environment.AWF_CHROOT_IDENTITY_GID || environment.AWF_USER_GID,
    ));
    agentService.labels = { [DOCKER_HARNESS_ENVIRONMENT_LABEL]: harnessContext(config).environment };
  }

  // Set working directory if specified (overrides Dockerfile WORKDIR)
  if (config.containerWorkDir) {
    agentService.working_dir = config.containerWorkDir;
    logger.debug(`Set container working directory to: ${config.containerWorkDir}`);
  }

  // Enable host.docker.internal for agent when --enable-host-access is set
  const shouldInjectHostGateway = config.enableHostAccess &&
    !(config.networkIsolation && runtimeUsesComposeAgent(config.containerRuntime));
  if (shouldInjectHostGateway) {
    agentService.extra_hosts = { 'host.docker.internal': 'host-gateway' };
    environment.AWF_ENABLE_HOST_ACCESS = '1';
  }

  Object.assign(agentService, resolveAgentImageConfig(config, imageConfig));

  // Set container runtime if specified (e.g., "gvisor" → Docker runtime "runsc")
  if (config.containerRuntime) {
    const dockerRuntime = resolveDockerRuntime(config.containerRuntime);
    if (dockerRuntime) {
      agentService.runtime = dockerRuntime;
      logger.debug(`Set agent container runtime to: ${dockerRuntime} (from config: ${config.containerRuntime})`);
    }

    // Some runtimes (e.g. gVisor) have a userspace netstack with an isolated
    // sandbox loopback that cannot reach Docker's embedded DNS at 127.0.0.11.
    // For these runtimes, inject static /etc/hosts entries for all
    // compose-internal services the agent may need to reach by hostname.
    // See: https://github.com/google/gvisor/issues/7469
    if (runtimeNeedsStaticDns(config.containerRuntime)) {
      agentService.extra_hosts = {
        ...agentService.extra_hosts,
        ...buildInternalServiceHosts({
          squidIp: networkConfig.squidIp,
          apiProxyIp: networkConfig.proxyIp,
          cliProxyIp: networkConfig.cliProxyIp,
        }),
      };
      logger.debug('Injected compose-internal service hosts for static DNS compatibility');
    }
  }

  return agentService;
}

// ts-prune-ignore-next
/** @internal Exported for unit testing only */
export const testHelpers = { resolveAgentImageConfig, buildAgentSecurityConfig };
