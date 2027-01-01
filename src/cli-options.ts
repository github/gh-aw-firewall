import { Command, Option } from 'commander';
import { version } from '../package.json';
import { collectRulesetFile, collectStringArray, formatItem } from './option-parsers';
import {
  CLOUD_HYPERVISOR_RELEASE_VERSION,
} from './types/runtime-options';

// Option group markers used by the custom help formatter to insert section headers.
// Each key is the long flag name of the first option in a group.
const optionGroupHeaders: Record<string, string> = {
  'config': 'Configuration:',
  'allow-domains': 'Domain Filtering:',
  'build-local': 'Image Management:',
  'cloud-hypervisor-preview': 'Cloud Hypervisor Preview (Ubuntu x86_64 KVM):',
  'nvx-preview': 'NVX Preview (Linux x86_64 KVM only):',
  'env': 'Container Configuration:',
  'dns-servers': 'Network & Security:',
  'upstream-proxy': 'Network & Security:',
  'copilot-api-target': 'API Proxy:',
  'log-level': 'Logging & Debug:',
};

export const program = new Command();

program
  .name('awf')
  .description('Network firewall for agentic workflows with domain whitelisting')
  .version(version)
  .configureHelp({
    formatHelp(cmd, helper): string {
      const termWidth = helper.padWidth(cmd, helper);
      const helpWidth = (helper as unknown as { helpWidth?: number }).helpWidth ?? 80;
      const itemIndent = 2;
      const itemSep = 2;

      const output: string[] = [];

      // Usage line
      const usage = helper.commandUsage(cmd);
      output.push(`Usage: ${usage}`);

      const desc = helper.commandDescription(cmd);
      if (desc) {
        output.push('');
        output.push(desc);
      }

      // Arguments
      const args = helper.visibleArguments(cmd);
      if (args.length > 0) {
        output.push('');
        output.push('Arguments:');
        for (const arg of args) {
          const term = helper.argumentTerm(arg);
          const argDesc = helper.argumentDescription(arg);
          output.push(formatItem(term, argDesc, termWidth, itemIndent, itemSep, helpWidth));
        }
      }

      // Options with group headers
      const options = helper.visibleOptions(cmd);
      if (options.length > 0) {
        output.push('');
        output.push('Options:');
        for (const opt of options) {
          const flags = helper.optionTerm(opt);
          const optDesc = helper.optionDescription(opt);
          const longFlag = opt.long?.replace(/^--/, '');
          if (longFlag && optionGroupHeaders[longFlag]) {
            output.push('');
            output.push(`  ${optionGroupHeaders[longFlag]}`);
          }
          output.push(formatItem(flags, optDesc, termWidth, itemIndent + 2, itemSep, helpWidth));
        }
      }

      return output.join('\n') + '\n';
    }
  })

  .option(
    '--config <path>',
    'Path to AWF JSON/YAML config file (use "-" for stdin; overrides AWF_CONFIG JSON environment variable)'
  )

  // -- Domain Filtering --
  .option(
    '-d, --allow-domains <domains>',
    'Comma-separated list of allowed domains. Supports wildcards and protocol prefixes:\n' +
    '                                       github.com         - exact domain + subdomains (HTTP & HTTPS)\n' +
    '                                       *.github.com       - any subdomain of github.com\n' +
    '                                       api-*.example.com  - api-* subdomains\n' +
    '                                       https://secure.com - HTTPS only\n' +
    '                                       http://legacy.com  - HTTP only\n' +
    '                                       localhost          - auto-configure for local testing (Playwright, etc.)'
  )
  .option(
    '--allow-domains-file <path>',
    'Path to file with allowed domains (one per line, supports # comments)'
  )
  .option(
    '--ruleset-file <path>',
    'YAML rule file for domain allowlisting (repeatable). Schema: version: 1, rules: [{domain, subdomains}]',
    collectRulesetFile,
    []
  )
  .option(
    '--block-domains <domains>',
    'Comma-separated blocked domains (overrides allow list). Supports wildcards.'
  )
  .option(
    '--block-domains-file <path>',
    'Path to file with blocked domains (one per line, supports # comments)'
  )
  .option(
    '--ssl-bump',
    'Enable SSL Bump for HTTPS content inspection (allows URL path filtering)',
    false
  )
  .option(
    '--allow-urls <urls>',
    'Comma-separated allowed URL patterns for HTTPS (requires --ssl-bump).\n' +
    '                                       Supports wildcards: https://github.com/myorg/*'
  )

  // -- Image Management --
  .option(
    '-b, --build-local',
    'Build containers locally instead of using GHCR images',
    false
  )
  .option(
    '--agent-image <value>',
    'Agent container image (default: "default")\n' +
    '                                       Presets (pre-built, fast):\n' +
    '                                         default  - Minimal ubuntu:22.04 (~200MB)\n' +
    '                                         act      - GitHub Actions parity (~2GB)\n' +
    '                                       Custom base images (requires --build-local):\n' +
    '                                         ubuntu:XX.XX\n' +
    '                                         ghcr.io/catthehacker/ubuntu:runner-XX.XX\n' +
    '                                         ghcr.io/catthehacker/ubuntu:full-XX.XX'
  )
  .option(
    '--image-registry <registry>',
    'Container image registry',
    'ghcr.io/github/gh-aw-firewall'
  )
  .option(
    '--image-tag <tag>',
    'Container image tag (applies to squid, agent/agent-act, api-proxy, and cli-proxy when enabled)\n' +
    '                                       Optional digest metadata format:\n' +
    '                                         <tag>,squid=sha256:...,agent=sha256:...,agent-act=sha256:...,api-proxy=sha256:...,cli-proxy=sha256:...\n' +
    '                                       Image name varies by --agent-image preset:\n' +
    '                                         default → agent:<tag>\n' +
    '                                         act     → agent-act:<tag>',
    'latest'
  )
  .option(
    '--skip-pull',
    'Use local images without pulling from registry (requires pre-downloaded images)',
    false
  )
  .option(
    '--docker-host <socket>',
    'Docker socket for AWF\'s own containers (default: auto-detect from DOCKER_HOST env).\n' +
    '                                       Use when Docker is at a non-standard path.\n' +
    '                                       Example: unix:///run/user/1000/docker.sock'
  )
  .option(
    '--docker-host-path-prefix <prefix>',
    'Prefix bind-mount source paths so Docker daemon can resolve runner filesystem paths.\n' +
    '                                       Useful for split runner/daemon filesystems (e.g. ARC DinD).\n' +
    '                                       Example: /host'
  )
  .option(
    '--container-runtime <runtime>',
   'Container runtime for the agent container.\n' +
   '                                       "gvisor" — OCI runtime via Docker Compose (translates to runsc).\n' +
   '                                       "sbx" — Docker sbx microVM with hypervisor isolation.\n' +
   '                                       "cloud-hypervisor" — explicit Cloud Hypervisor v53.0 microVM preview.\n' +
   '                                       "nvx" — explicit Linux x86_64 KVM NVX one-shot microVM preview.\n' +
   '                                       Unknown values are passed through as raw Docker runtime names.'
  )
  // -- Cloud Hypervisor Preview --
  .option(
   '--cloud-hypervisor-preview',
   `Enable the Cloud Hypervisor v${CLOUD_HYPERVISOR_RELEASE_VERSION} workload-execution preview.\n` +
   '                                       Requires Ubuntu x86_64 KVM, local Docker and pinned guest artifacts.\n' +
   '                                       Self-hosted Actions runners use a strict profile automatically.',
   false
  )
  .option(
    '--cloud-hypervisor-self-hosted',
    'Require a self-hosted Ubuntu 24.04 x86_64 Actions runner for the primary microVM\n' +
    '                                       (auto-selected on self-hosted runners). Attested artifacts, no enclaves, no Docker fallback.',
    false,
  )
  .option(
    '--cloud-hypervisor-mount-policy <policy>',
    'Host directory exposure policy: "workspace-only" (secure default; also keeps narrow gh-aw\n' +
    '                                       runtime directories) or "workspace-and-tool-cache" (explicitly mounts\n' +
    '                                       RUNNER_TOOL_CACHE/AGENT_TOOLSDIRECTORY read-only).',
  )
  .option('--cloud-hypervisor-binary <path>', `Path to the Cloud Hypervisor v${CLOUD_HYPERVISOR_RELEASE_VERSION} binary.`)
  .option('--cloud-hypervisor-kernel <path>', 'Path to the PCI-capable guest Linux kernel image.')
  .option('--cloud-hypervisor-rootfs <path>', 'Path to the guest root filesystem image.')
  .option('--cloud-hypervisor-custom-rootfs <path>', 'Absolute path to an attested custom guest root filesystem image.')
  .option('--cloud-hypervisor-custom-rootfs-sha256 <digest>', 'Expected SHA-256 digest of the custom rootfs.')
  .option('--cloud-hypervisor-custom-rootfs-attestation-repo <owner/repo>', 'Repository hosting the custom rootfs attestation.')
  .option('--cloud-hypervisor-custom-rootfs-signer-workflow <workflow>', 'Expected signing workflow for the custom rootfs.')
  .option('--cloud-hypervisor-supervisor <path>', 'Path to the built AWF guest supervisor.')
  .option('--cloud-hypervisor-artifact-manifest <path>', 'Path to the release-pinned Cloud Hypervisor artifact manifest.')
  .option('--cloud-hypervisor-artifact-manifest-bundle <path>', 'Path to the manifest GitHub artifact-attestation bundle for offline verification.')
  .option('--cloud-hypervisor-artifact-release-tag <tag>', 'Expected AWF release tag recorded by the attested artifact manifest.')
  .option(
    '--cloud-hypervisor-development-allow-unattested-artifacts',
    'DEVELOPMENT ONLY: allow legacy caller-supplied hashes when the matching\n' +
    '                                       AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS=1\n' +
    '                                       environment variable is also set.',
    false,
  )
  .option('--cloud-hypervisor-vcpus <count>', 'Guest virtual CPU count (default: 2).')
  .option('--cloud-hypervisor-memory-mib <mib>', 'Guest memory in MiB (default: 512).')
  .option('--cloud-hypervisor-scratch-mib <mib>', 'Primary guest /tmp tmpfs capacity in MiB (positive integer; default: unchanged rootfs storage).')
  .option('--cloud-hypervisor-enclave-debug-public', 'Retain bounded enclave logs in protected host-only artifacts (default for eligible verified public-only enclaves).')
  .option('--cloud-hypervisor-api-timeout-ms <ms>', 'Bounded API socket readiness timeout in milliseconds (default: 5000).')
  .option('--cloud-hypervisor-binary-sha256 <digest>', 'Expected SHA-256 digest of the Cloud Hypervisor binary.')
  .option('--cloud-hypervisor-virtiofsd-sha256 <digest>', 'Expected SHA-256 digest of the sibling virtiofsd binary.')
  .option('--cloud-hypervisor-kernel-sha256 <digest>', 'Expected SHA-256 digest of the guest kernel.')
  .option('--cloud-hypervisor-rootfs-sha256 <digest>', 'Expected SHA-256 digest of the guest rootfs.')
  .option('--cloud-hypervisor-supervisor-sha256 <digest>', 'Expected SHA-256 digest of the AWF guest supervisor.')

  // -- NVX Preview --
  .option(
   '--nvx-preview',
   'Enable the NVX one-shot microVM workload-execution preview.\n' +
   '                                       Linux x86_64 KVM hosts only. Requires pinned, attested guest artifacts.',
   false
  )
  .option(
    '--nvx-mount-policy <policy>',
    'Host directory exposure policy for the live guest workspace export: "workspace-only"\n' +
    '                                       (secure default) or "workspace-and-tool-cache" (additionally exports\n' +
    '                                       RUNNER_TOOL_CACHE/AGENT_TOOLSDIRECTORY read-only).',
  )
  .option('--nvx-layer <path>', 'Path to the prebuilt guest distro layer directory used as the NVX filesystem base layer.')
  .option('--nvx-artifact-manifest <path>', 'Path to the release-pinned NVX artifact manifest.')
  .option('--nvx-artifact-manifest-bundle <path>', 'Path to the manifest GitHub artifact-attestation bundle for offline verification.')
  .option('--nvx-signer-workflow <workflow>', 'Expected GitHub Actions workflow identity that signed the artifact manifest.')
  .option('--nvx-openvmm <path>', 'Path to the trusted, attested OpenVMM binary; the attested nvx executable must be beside it.')
  .option('--nvx-kernel <path>', 'Path to the trusted, attested guest Linux kernel image.')
  .option('--nvx-initramfs <path>', 'Path to the trusted, attested guest initramfs image.')
  .option('--nvx-memory-mib <mib>', 'Guest memory in MiB (default: 512).')
  .option('--nvx-memory-max-bytes <bytes>', 'Guest cgroup memory ceiling in bytes (default: 536870912).')
  .option('--nvx-pids-max <count>', 'Guest cgroup pids ceiling (default: 128).')
  .option('--nvx-scratch-bytes <bytes>', 'Bounded per-run guest-writable scratch overlay size in bytes.')

  // -- Container Configuration --
  .option('--copilot-token-broker', 'Use host GitHub Actions OIDC to obtain renewable Copilot credentials from the token broker')
  .option(
    '-e, --env <KEY=VALUE>',
    'Environment variable for the container (repeatable)',
    (value: string, previous: string[] = []) => [...previous, value],
    []
  )
  .option(
    '--env-all',
    'Pass all host environment variables to container (excludes system vars like PATH)',
    false
  )
  .option(
    '--exclude-env <name>',
    'Exclude a specific environment variable from --env-all passthrough (repeatable)',
    (value: string, previous: string[] = []) => [...previous, value],
    []
  )
  .option(
    '--env-file <path>',
    'Read environment variables from a file (KEY=VALUE format, one per line)'
  )
  .option(
    '-v, --mount <host_path:container_path[:mode]>',
    'Volume mount (repeatable). Format: host_path:container_path[:ro|rw]',
    (value: string, previous: string[] = []) => [...previous, value],
    []
  )
  .option(
    '--private-host-socket-dir <path>',
    'Trusted host socket directory that must be isolated from the agent (repeatable; local Linux Docker/runc only)',
    collectStringArray,
    []
  )
  .option(
    '--input-dir <path>',
    'Require a non-empty, readable sandbox-visible input directory before running the command (repeatable; does not grant engine scope)',
    collectStringArray
  )
  .option(
    '--home <path>',
    'Use an existing local job-scoped home instead of the runner home (Compose agents only)'
  )
  .option(
    '--container-workdir <dir>',
    'Working directory inside the container'
  )
  .option(
    '--memory-limit <limit>',
    'Memory limit for the agent container (e.g., 4g, 6g, 8g, 512m). Default: 6g with unlimited swap. Setting a limit disables swap.'
  )
  .option(
    '--pids-limit <limit>',
    'Process/thread ceiling for the agent container (e.g., 1000, 2000). Default: 1000',
    '1000'
  )
  .option(
    '--tty',
    'Allocate a pseudo-TTY (required for interactive tools like Claude Code)',
    false
  )
  .option(
    '--capture-command-output <directory>',
    'Capture raw stdout/stderr into protected host-only storage (non-TTY Compose runtimes only)',
  )
  .option(
    '--capture-command-output-max-bytes <bytes>',
    'Maximum total bytes retained across command output capture (default: 67108864; max: 67108864)',
  )

  // -- Network & Security --
  .option(
    '--dns-servers <servers>',
    'Comma-separated trusted DNS servers (auto-detected from host if omitted)'
  )
  .option(
    '--dns-over-https [resolver-url]',
    'Enable DNS-over-HTTPS via sidecar proxy (default: https://dns.google/dns-query)'
  )
  .option(
    '--upstream-proxy <url>',
    'Upstream (corporate) proxy URL for Squid to chain through.\n' +
    '                                       Auto-detected from host https_proxy/http_proxy if not set.\n' +
    '                                       Example: http://proxy.corp.com:3128'
  )
  .option(
    '--enable-host-access',
    'Enable access to host services via host.docker.internal',
    false
  )
  .option(
    '--network-isolation',
    'Enforce egress via Docker network topology (internal network +\n' +
    '                                       dual-homed proxy) instead of iptables. Requires no sudo/NET_ADMIN.\n' +
    '                                       Host HTTP(S) access uses Squid; no direct host route is provided.\n' +
    '                                       Not yet supported with --dns-over-https.\n' +
    '                                       Enabled by default (strict security).'
  )
  .option(
    '--no-network-isolation',
    'Disable network-isolation mode (requires --legacy-security).'
  )
  .option(
    '--network-subnet <cidr>',
    'IPv4 CIDR for the awf-net Docker network (default: 172.30.0.0/24).\n' +
    '                                       Use this when the default collides with the host or cluster\n' +
    '                                       network (e.g. the OpenShift service CIDR 172.30.0.0/16).\n' +
    '                                       Example: 10.88.0.0/24'
  )
  .option(
    '--verify-sbx-egress',
    'Fail before agent startup unless Docker sbx blocks direct non-proxy egress.',
    false
  )
  .option(
    '--topology-attach <name>',
    'With --network-isolation, attach an externally-launched trusted container\n' +
    '                                       (by name) to the internal network so the agent can reach it.\n' +
    '                                       Repeatable. Example: --topology-attach mcp-gateway --topology-attach difc-proxy',
    collectStringArray,
    []
  )
  .option(
    '--allow-host-ports <ports>',
    'Ports/ranges to allow with --enable-host-access (default: 80,443).\n' +
    '                                       Example: 3000,8080 or 3000-3010,8000-8090'
  )
  .option(
    '--allow-host-service-ports <ports>',
    'Ports to allow ONLY to host gateway (for GitHub Actions services).\n' +
    '                                       Bypasses dangerous port restrictions. Auto-enables host access.\n' +
    '                                       WARNING: Allowing port 22 grants SSH access to the host.\n' +
    '                                       Example: 5432,6379'
  )

  .option(
    '--enable-dind',
    'Enable Docker-in-Docker by exposing host Docker socket.\n' +
    '                                       WARNING: allows firewall bypass via docker run',
    false
  )
  .addOption(
    new Option(
      '--legacy-security',
      'Enable legacy security mode (sudo, host-access, iptables).\n' +
      '                                       Default behavior is strict security (network-isolation + api-proxy).',
    )
  )
  .addOption(
    new Option(
      '--security-mode <mode>',
      '[DEPRECATED] Use --legacy-security instead.',
    ).choices(['strict', 'compat']).hideHelp()
  )
  .option(
    '--enable-dlp',
    'Enable DLP (Data Loss Prevention) scanning to block credential\n' +
    '                                       exfiltration in outbound request URLs.',
    false
  )

  // -- API Proxy (always enabled, flags retained for backward compatibility) --
  .addOption(
    new Option(
      '--enable-api-proxy',
      '[DEPRECATED] The API proxy is always enabled. This flag is ignored.'
    ).hideHelp()
  )
  .addOption(
    new Option(
      '--no-enable-api-proxy',
      '[REMOVED] The API proxy cannot be disabled. Passing this flag is an error.'
    ).hideHelp()
  )
  .option(
    '--copilot-api-target <host>',
    'Target hostname for Copilot API requests (default: api.githubcopilot.com)',
  )
  .option(
    '--openai-api-target <host>',
    'Target hostname for OpenAI API requests (default: api.openai.com)',
  )
  .option(
    '--openai-base-url-env <name>',
    'Name of a runner environment variable holding a secret OpenAI-compatible base URL',
  )
  .option(
    '--openai-api-base-path <path>',
    'Base path prefix for OpenAI API requests (e.g. /serving-endpoints for Databricks)',
  )
  .option(
    '--anthropic-api-target <host>',
    'Target hostname for Anthropic API requests (default: api.anthropic.com)',
  )
  .option(
    '--anthropic-api-base-path <path>',
    'Base path prefix for Anthropic API requests (e.g. /anthropic)',
  )
  .option(
    '--openai-api-auth-header <name>',
    'Custom auth header name for OpenAI requests (default: Authorization with Bearer prefix)',
  )
  .option(
    '--anthropic-api-auth-header <name>',
    'Custom auth header name for Anthropic requests (default: x-api-key)',
  )
  .option(
    '--openai-api-auth-scheme <scheme>',
    'HTTP auth scheme for OpenAI credentials (e.g. Bearer); omit to preserve default behavior',
  )
  .option(
    '--anthropic-api-auth-scheme <scheme>',
    'HTTP auth scheme for Anthropic credentials (e.g. Bearer); omit to preserve default behavior',
  )
  .option(
    '--gemini-api-target <host>',
    'Target hostname for Gemini API requests (default: generativelanguage.googleapis.com)',
  )
  .option(
    '--gemini-api-base-path <path>',
    'Base path prefix for Gemini API requests',
  )
  .option(
    '--vertex-api-target <host>',
    'Target hostname for Vertex API requests (default: aiplatform.googleapis.com)',
  )
  .option(
    '--vertex-api-base-path <path>',
    'Base path prefix for Vertex API requests',
  )
  .option(
    '--api-proxy-ca-cert <path>',
    'Path to an additional CA certificate for api-proxy upstream TLS verification',
  )
  .option(
    '--anthropic-auto-cache',
    'Enable Anthropic prompt-cache optimizations in the API proxy (requires --enable-api-proxy).\n' +
    '                                       Injects cache breakpoints on tools/system/messages, upgrades TTL to 1h,\n' +
    '                                       and strips ANSI codes — typically saves ~90% on Anthropic API input costs.',
    false
  )
  .option(
    '--anthropic-cache-tail-ttl <5m|1h>',
    'TTL for the rolling-tail cache breakpoint when --anthropic-auto-cache is enabled.\n' +
    '                                       Use "5m" (default) for fast interactive sessions, "1h" for long agentic tasks.',
  )
  .option(
    '--rate-limit-rpm <n>',
    'Max requests per minute per provider (requires --enable-api-proxy)',
  )
  .option(
    '--rate-limit-rph <n>',
    'Max requests per hour per provider (requires --enable-api-proxy)',
  )
  .option(
    '--rate-limit-bytes-pm <n>',
    'Max request bytes per minute per provider (requires --enable-api-proxy)',
  )
  .option(
    '--no-rate-limit',
    'Disable rate limiting in the API proxy (requires --enable-api-proxy)',
  )
  .option(
    '--max-ai-credits <number>',
    'Maximum cumulative AI credits per run; K/M suffixes are supported. -1 or 0 disables the configured budget.\n' +
    '                                       The non-overridable 10,000-credit hard cap still applies.',
  )
  .option(
    '--max-model-multiplier <model:multiplier,...>',
    'Per-model cost multipliers used by --max-model-multiplier-cap (requires --enable-api-proxy).\n' +
    '                                       Format: comma-separated model:multiplier pairs, e.g.\n' +
    '                                       claude-opus-4-5-1m:10,claude-opus-4-5-200k:2.5\n' +
    '                                       Multipliers must be positive numbers. Models without\n' +
    '                                       a multiplier default to 1×.',
  )
  .option(
    '--max-model-multiplier-cap <number>',
    'Maximum allowed model cost multiplier (requires --enable-api-proxy).\n' +
    '                                       Requests for models whose resolved multiplier exceeds this cap\n' +
    '                                       are rejected with HTTP 400 and error type model_multiplier_cap_exceeded.\n' +
    '                                       Must be a positive number.',
  )
  .option(
    '--max-permission-denied <number>',
    'Maximum number of upstream 401/403 responses allowed per run (requires --enable-api-proxy).\n' +
    '                                       When reached, the API proxy rejects all subsequent requests with HTTP 403\n' +
    '                                       and error type permission_denied_limit_exceeded, stopping the run to avoid\n' +
    '                                       wasting tokens on misconfigured credentials.\n' +
    '                                       Must be a positive integer.',
  )
  .option(
    '--max-cache-misses <number>',
    'Maximum consecutive cache misses allowed per run (requires --enable-api-proxy).\n' +
    '                                       A miss counts only when input_tokens > 0 and cache_read_tokens === 0.\n' +
    '                                       Responses with cache_read_tokens > 0 reset the miss streak.\n' +
    '                                       Must be a positive integer.',
  )
  .option(
    '--steering-budget',
    'Enable AI-credit and time budget notices in the API proxy (default: on).\n' +
    '                                       Credit notices use --max-ai-credits (or the hard cap); time notices use --agent-timeout.\n' +
    '                                       Injects advisory notices at 80%, 90%, 95%, and 99% of each limit into the next\n' +
    '                                       eligible request; it does not interrupt work or guarantee completion.',
  )
  .option(
    '--no-steering-budget',
    'Disable AI-credit and time budget notices (they are on by default).',
  )
  .option(
    '--enable-token-steering',
    'Alias for --steering-budget (config: apiProxy.enableTokenSteering).',
  )

  // -- CLI Proxy (external DIFC proxy) --
  .option(
    '--difc-proxy-host <host:port>',
    'Connect to an external DIFC proxy (mcpg) at host:port.\n' +
    '                                       Enables the CLI proxy sidecar that routes gh commands through the DIFC proxy.\n' +
    '                                       The DIFC proxy must be started externally (e.g., by the gh-aw compiler).',
  )
  .option(
    '--difc-proxy-ca-cert <path>',
    'Path to TLS CA cert written by the external DIFC proxy.\n' +
    '                                       Recommended when --difc-proxy-host is set for TLS verification.',
  )
  .option(
    '--max-github-api-points-rest <points>',
    'Maximum GitHub REST API secondary-rate-limit points allowed per AWF run.\n' +
    '                                       Requires --difc-proxy-host. Must be a positive integer.',
  )
  .option(
    '--max-github-api-points-graphql <points>',
    'Maximum GitHub GraphQL API secondary-rate-limit points allowed per AWF run.\n' +
    '                                       Requires --difc-proxy-host. Must be a positive integer.',
  )
  .option(
    '--max-num-tool-calls <n>',
    'Maximum number of enclave tool calls (enclave_run_script, enclave_run_agent) allowed per AWF run.\n' +
    '                                       Every attempted call counts; further calls are denied in-band.\n' +
    '                                       Requires enclaves. Must be a positive integer. Default: unlimited.',
  )
  // -- Logging & Debug --
  .option(
    '--log-level <level>',
    'Log level: debug, info, warn, error',
    'info'
  )
  .option(
    '-k, --keep-containers',
    'Keep containers running after command exits',
    false
  )
  .option(
    '--agent-timeout <minutes>',
    'Maximum time in minutes for the agent command to run (default: no limit; NVX preview defaults to 24 hours)',
  )
  .option(
    '--work-dir <dir>',
    'Working directory for temporary files'
  )
  .option(
    '--proxy-logs-dir <path>',
    'Directory to save Squid proxy access.log'
  )
  .option(
    '--audit-dir <path>',
    'Directory for firewall audit artifacts (configs, policy manifest, iptables state)'
  )
  .option(
    '--session-state-dir <path>',
    'Directory to save Copilot CLI session state (events.jsonl, session data)'
  )
  .option(
    '--diagnostic-logs',
    'Collect container logs, exit state, and sanitized config on non-zero exit.\n' +
    '                                       Useful for debugging container startup failures (e.g. Squid crashes in DinD).\n' +
    '                                       Written to <workDir>/diagnostics/ (or <audit-dir>/diagnostics/ when set).',
    false
  )
  .option(
    '--reflect',
    'Start AWF, query the API proxy /reflect endpoint, and print its JSON response',
    false
  )
  .argument('[args...]', 'Command and arguments to execute (use -- to separate from options)');
