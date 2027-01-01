---
name: diagnose-awf
description: Diagnose AWF failures from symptoms, workflow runs, or errors using the canonical diagnostics registry.
---

# AWF Diagnosis Agent Playbook

Use this playbook to diagnose a GitHub Agentic Workflow Firewall (AWF) failure
from an error string, a workflow run URL, or a described symptom.

This playbook is **authored**; the finding catalog below it is **generated**
from the canonical registry in `docs/diagnostics/findings/`. Never edit the
generated section by hand.

## Procedure

1. **Fingerprint** — establish AWF version (`awf --version`), runner type
   (GitHub-hosted / self-hosted / ARC+DinD / GHES / GHEC), `DOCKER_HOST`,
   `GITHUB_SERVER_URL`, container runtime, provider, and auth mode. Record
   `unknown` for anything you cannot establish; do not guess.
2. **Classify the failing boundary** — `runner`, `runtime`, `network`, `auth`,
   `ci`, or `security`. Use the phase at which the run failed (container
   create, egress, credential exchange, post-agent safe output).
3. **Match the narrowest finding** — use the symptom lookup table, then confirm
   the discriminating conditions. Prefer one specific ID over several loose
   matches. Check the finding's version scope against the fingerprint.
4. **Probe** — if the match is ambiguous, ask for the finding's read-only probe
   output. One probe at a time.
5. **Report** — always answer in this shape:
   - Observed symptom
   - Matched finding ID (or "no match") and the evidence that selected it
   - Affected version / topology scope
   - Safe next probe
   - Fix or workaround
   - Citations (finding provenance links)

## Safety rules

- Never ask for API keys, tokens, JWTs, `Authorization` headers, full
  environment dumps, or any token exchange or inference probe. Configuration
  **presence and shape**, route/health status, and redacted error classes only.
- Never recommend `--env-all`, disabling isolation or the firewall, or
  broadening the domain allowlist as a default remedy.
- A suspected isolation or credential-boundary regression routes to `SEC-001`
  and the repository security review process, not to a bypass.
- If no finding matches, say so, name the smallest missing evidence, and stop.
  Never invent a fix.

## Auth routing

Distinguish these three auth surfaces before matching:

1. **AWF api-proxy sidecar / provider token exchange** — provider credentials
   and OIDC exchange live in the sidecar (`AUTH-001`, `AUTH-002`).
2. **GitHub / Copilot enterprise and BYOK routing** — target host selection and
   Authorization prefix rules (`AUTH-001`, see `docs/auth-matrix.md`).
3. **gh-aw-launched mcpg HTTP MCP GitHub OIDC** — runner-to-gateway OIDC
   propagation (`AUTH-003`).

## Specialist references

Reuse these instead of duplicating their commands:

- `docs/diagnostics/README.md` — registry index and boundary routing
- `.github/workflows/shared/self-hosted-failure-modes.md` — full runner catalog
- `.github/skills/debug-firewall/SKILL.md` — Squid/iptables/container inspection
- `.github/skills/awf-debug-tools/SKILL.md` — log parsing helpers
- `.github/skills/debugging-workflows/SKILL.md` — GitHub Actions log retrieval
- `docs/auth-matrix.md` — supported auth combinations (authoritative)
- `docs/compatibility.md` — supported platforms (authoritative)
- `docs/troubleshooting.md` — broad troubleshooting guide

<!-- BEGIN GENERATED: docs/diagnostics/findings -->

<!-- Generated from docs/diagnostics/findings by scripts/diagnostics/cli.ts render. Do not edit by hand. -->

## Symptom lookup

| Observable symptom | Finding | Boundary | Status |
|---|---|---|---|
| Bind-mounted workspace or config files are empty or missing inside the agent container | A1 | runner | workaround |
| docker compose starts but the mounted path resolves to an empty directory | A1 | runner | workaround |
| no such file or directory for a path that exists on the runner | A1 | runner | workaround |
| Streaming log write fails with read-only file system | A28 | runner | workaround |
| tee: /tmp/gh-aw/pi-streaming.jsonl: Read-only file system | A28 | runner | workaround |
| A successful engine run becomes a failure under arc-dind | A28 | runner | workaround |
| Safe outputs are missing after a streaming engine run | A28 | runner | workaround |
| token-usage.jsonl is missing for post-run consumers on arc-dind | A29 | runner | workaround |
| gh-aw.aic / gen_ai.usage.* telemetry is absent on arc-dind | A29 | runner | workaround |
| The run succeeds but token-usage telemetry is missing | A29 | runner | workaround |
| AWF trust policy: missing CA input | A30 | runner | fixed |
| Startup aborts before the agent runs | A30 | runner | fixed |
| EACCES writing Copilot session state | A31 | runner | fixed |
| Host TMPDIR is not forwarded by --env-all | A31 | runner | fixed |
| runner.actions.arcDindChroot requires a non-root invoking user, UID and GID | A32 | runner | workaround |
| runner.actions.runtimeDirectory must name an existing, absolute, non-root directory without symlinks | A32 | runner | workaround |
| Actions runtime bin directory must name an existing, absolute, non-root directory without symlinks | A32 | runner | workaround |
| runner.actions.runtimeDirectory must not overlap the writable /tmp/gh-aw handoff | A32 | runner | workaround |
| Actions runtime home must be a directory, not a file or symlink | A32 | runner | workaround |
| runner.actions requires a Compose agent | A32 | runner | workaround |
| FATAL: xcalloc: Unable to allocate | A33 | runner | fixed |
| Found fresh instance PID file (/var/run/squid/squid.pid) | A33 | runner | fixed |
| container awf-squid is unhealthy | A33 | runner | fixed |
| capsh: not found | A4 | runner | workaround |
| /bin/bash: no such file or directory during chroot startup | A4 | runner | workaround |
| node: not found when the harness binary starts | A4 | runner | workaround |
| uv Permission denied under UV_CACHE_DIR | B36 | runner | fixed |
| uv Permission denied under UV_PYTHON_INSTALL_DIR | B36 | runner | fixed |
| The agent repeatedly chooses its own uv cache directory | B36 | runner | fixed |
| sudo -n fails removing root-owned /tmp/gh-aw during setup or cleanup | B37 | runner | unresolved |
| Copilot or threat-detect installer calls sudo because the compiled command lacks --rootless | B37 | runner | unresolved |
| MCP gateway or safeoutputs container cannot read runner-owned mode 0600 config | B37 | runner | unresolved |
| apiKeyHelper failed: exited 127: /bin/sh: line 1: /usr/local/bin/get-claude-key.sh: No such file or directory | B38 | runner | fixed |
| apiKeyHelper failed: exited 127 | B38 | runner | fixed |
| Claude config files retain the host-only apiKeyHelper path even though the helper was copied to /run/awf-lib | B38 | runner | fixed |
| Claude authentication fails in chroot on a self-hosted runner whose UID is already used by a container user | B38 | runner | fixed |
| EACCES reading mcp-config/mcp-servers.json | B39 | runner | needs-evidence |
| EACCES during redaction of token-tracker-audit.jsonl | B39 | runner | needs-evidence |
| Failed to transfer safeoutputs ownership to chroot user | B39 | runner | needs-evidence |
| domain "::1": | B40 | runner | fixed |
| domain ::1: | B40 | runner | fixed |
| Cannot safely protect host executables through stacked mounts: /usr/lib/wsl/drivers | B41 | runner | fixed |
| Cannot safely protect host executables through stacked mounts | B41 | runner | fixed |
| Cannot safely protect host executables through recursive mount: /snapshot/gh-aw-firewall/dist/agent-runtime | B42 | runner | fixed |
| recursive mount: /snapshot/ | B42 | runner | fixed |
| /usr/local/bin/<tool> missing after Copilot overlay | B43 | runner | fixed |
| ENOENT: /usr/local/bin/runner-env | B43 | runner | fixed |
| diagnostics/awf-agent.log missing from --audit-dir | B44 | runner | fixed |
| Could not move diagnostic awf-agent.log to audit dir: EXDEV: cross-device link not permitted | B44 | runner | fixed |
| cat: /etc/hosts: Permission denied | B45 | runner | fixed |
| Pre-resolved allowlisted domains or internal service hosts do not resolve inside the agent | B45 | runner | fixed |
| 401 from api.github.com release or attestation lookups | C11 | runner | fixed |
| Release provenance lookup failed | C11 | runner | fixed |
| Self-hosted Cloud Hypervisor requires Ubuntu 24.04 | D17 | runner | workaround |
| Self-hosted NVX requires Ubuntu 24.04 | D17 | runner | workaround |
| Self-hosted NVX requires cgroup v2 CPU, memory, and PID controllers | D17 | runner | workaround |
| /dev/kvm or /dev/net/tun must be a character device or cannot be opened | D17 | runner | workaround |
| Self-hosted Cloud Hypervisor requires a local Docker Unix socket without DOCKER_CONTEXT | D17 | runner | workaround |
| Self-hosted NVX requires a rootful Docker Engine without userns-remap and with valid security options | D17 | runner | workaround |
| Self-hosted Cloud Hypervisor requires enabled Landlock | D17 | runner | workaround |
| Self-hosted microVM runtimes do not support a split runner/Docker filesystem | D17 | runner | workaround |
| Self-hosted microVM runtimes could not verify the shared runner/Docker filesystem | D17 | runner | workaround |
| Cloud Hypervisor stale cleanup is incomplete; retained recovery records: | D18 | runner | fixed |
| ENOENT reading or unlinking a pending-cleanup record | D18 | runner | fixed |
| Cloud Hypervisor VMM identity cleanup failed | D19 | runner | fixed |
| final ACL restoration also failed | D19 | runner | fixed |
| Later Cloud Hypervisor starts fail /dev/kvm access checks after interrupted recovery | D19 | runner | fixed |
| Recovery directory identity changed | D20 | runner | fixed |
| Cloud Hypervisor enclave startup fails after a reboot and the old resource record stays pending | D20 | runner | fixed |
| OCI runtime create failed | RT-001 | runtime | needs-evidence |
| unknown capability reported by the container runtime at start | RT-001 | runtime | needs-evidence |
| unsupported mount reported by the container runtime at start | RT-001 | runtime | needs-evidence |
| The agent container never starts while Squid is healthy | RT-001 | runtime | needs-evidence |
| storage-mount-multiple during artifact-snapshot | RT-002 | runtime | fixed |
| storage-verification/invocation-state fails with storage-mount-propagation | RT-002 | runtime | fixed |
| bounded-artifacts/rootfs-copy fails with ENOSPC | RT-003 | runtime | fixed |
| Cloud Hypervisor enclave stops before rootfs-digest and rootfs-attestation | RT-003 | runtime | fixed |
| preflight-session-log permission-denied | RT-004 | runtime | fixed |
| session-log preflight fails before the enclave engine launches | RT-004 | runtime | fixed |
| trustAnchors parameter must be non-empty | RT-005 | runtime | fixed |
| JDK cacerts symlink target is missing inside the agent chroot | RT-005 | runtime | fixed |
| AWF trust policy: missing CA input | RT-006 | runtime | fixed |
| `[entrypoint][WARN] NODE_EXTRA_CA_CERTS=<path>` is not visible in the agent chroot | RT-006 | runtime | fixed |
| EACCES while a tool writes temporary or session state | RT-007 | runtime | workaround |
| Host TMPDIR is not forwarded by --env-all | RT-007 | runtime | workaround |
| the sandbox uses private temporary storage | RT-007 | runtime | workaround |
| Private host socket isolation could not be established: requires privileged host inspection with local Linux Docker/runc | RT-008 | runtime | unresolved |
| Private host socket isolation could not be established: host access could expose Docker control endpoints | RT-008 | runtime | unresolved |
| Private host socket isolation could not be established: agent image does not support the pre-PATH chroot gate | RT-008 | runtime | unresolved |
| Private host socket isolation was not established; agent not started. | RT-008 | runtime | unresolved |
| The agent container never runs its command while --private-host-socket-dir is set | RT-008 | runtime | unresolved |
| Gradle wrapper cannot create its lock file under ~/.gradle/wrapper/dists | RT-009 | runtime | fixed |
| ./gradlew --version fails before downloading the Gradle distribution | RT-009 | runtime | fixed |
| pnpm: command not found inside the agent after pnpm/action-setup ran in pre-agent steps | RT-010 | runtime | workaround |
| corepack pnpm fails to download pnpm through the sandbox proxy | RT-010 | runtime | workaround |
| Playwright or Chromium exits during startup before a page loads, with a Crashpad or database initialization error | RT-011 | runtime | fixed |
| Chromium cannot create its default config database even though a temporary --user-data-dir was supplied | RT-011 | runtime | fixed |
| Claude Code fails with 'apiKeyHelper failed: exited 127' and '/bin/sh: ... get-claude-key.sh: No such file or directory' inside chroot mode | RT-012 | runtime | needs-evidence |
| The entrypoint reports the helper copied to /run/awf-lib, yet Claude's config still references /usr/local/bin/get-claude-key.sh | RT-012 | runtime | needs-evidence |
| --cloud-hypervisor-self-hosted requires a self-hosted GitHub Actions runner | RT-013 | runtime | needs-evidence |
| Self-hosted Cloud Hypervisor requires Ubuntu 24.04 | RT-013 | runtime | needs-evidence |
| Self-hosted Cloud Hypervisor requires cgroup v2 CPU, memory, and PID controllers | RT-013 | runtime | needs-evidence |
| Self-hosted Cloud Hypervisor requires enabled Landlock | RT-013 | runtime | needs-evidence |
| Self-hosted Cloud Hypervisor requires a rootful Docker Engine without userns-remap and with valid security options | RT-013 | runtime | needs-evidence |
| Self-hosted Cloud Hypervisor requires an operator UID and GID that are not remapped | RT-013 | runtime | needs-evidence |
| Self-hosted Cloud Hypervisor requires a local Docker Unix socket without DOCKER_CONTEXT | RT-013 | runtime | needs-evidence |
| Self-hosted microVM runtimes do not support a split runner/Docker filesystem | RT-013 | runtime | needs-evidence |
| Self-hosted microVM runtimes could not verify the shared runner/Docker filesystem | RT-013 | runtime | needs-evidence |
| Self-hosted Cloud Hypervisor requires a Cloud Hypervisor primary agent without enclaves | RT-013 | runtime | needs-evidence |
| Self-hosted Cloud Hypervisor requires attested release artifacts | RT-013 | runtime | needs-evidence |
| /dev/kvm must be a character device | RT-013 | runtime | needs-evidence |
| /dev/net/tun must be a character device | RT-013 | runtime | needs-evidence |
| Node prints 'Unhandled error event' with 'Error: Server vsock transport failed' right after 'Starting HTTP server enclave...' | RT-014 | runtime | fixed |
| AWF exits abruptly during Cloud Hypervisor server enclave startup and the original startup or healthcheck error is not reported | RT-014 | runtime | fixed |
| Browser VM startup cleanup failed | RT-014 | runtime | fixed |
| Enclave server backend "cloud-hypervisor" differs from primary backend "docker"; one sandbox backend is required per run; no runtime fallback | RT-015 | runtime | workaround |
| Enclave <kind> backend "<runtime>" differs from primary backend "<backend>"; one sandbox backend is required per run; no runtime fallback | RT-015 | runtime | workaround |
| Cloud Hypervisor primary-agent execution with enclaves is reserved until the real end-to-end isolation acceptance completes; no runtime fallback is permitted | RT-015 | runtime | workaround |
| Protecting host executable path <home>/.docker/cli-plugins makes bind <source>:<target> read-only; sibling tool data may no longer be writable. | RT-016 | runtime | fixed |
| Copilot CLI fails at startup with ENOENT: no such file or directory, mkdir '<home>/.cache/copilot' | RT-016 | runtime | fixed |
| Tools cannot create any file under the agent HOME on a freshly created home directory | RT-016 | runtime | fixed |
| mktemp: failed to create directory via template '/tmp/awf-chromium.XXXXXX' in the agent entrypoint output, followed by the agent command never starting | RT-017 | runtime | fixed |
| The agent harness never starts on a self-hosted ARC/DinD runner, including for workflows that never use Chromium | RT-017 | runtime | fixed |
| validating <workDir>/docker-compose.yml: services.agent.volumes array items[N,M] must be unique | RT-018 | runtime | fixed |
| docker compose up and the following docker compose down -v both fail with exit code 15 before any container starts | RT-018 | runtime | fixed |
| enclaves[].testcontainers.builds requires a disposable per-run builder; the runner's Docker daemon cannot isolate build cache. Set builds to false. | RT-019 | runtime | workaround |
| AWF testcontainers broker denied: image builds and BuildKit sessions require an isolated per-run builder | RT-019 | runtime | workaround |
| docker build or a Testcontainers ImageFromDockerfile call inside the agent fails with HTTP 403 from the scoped broker at /run/awf-docker/docker.sock | RT-019 | runtime | workaround |
| AWF testcontainers broker denied: endpoint <METHOD> <path> is not permitted | RT-019 | runtime | workaround |
| Suspected credential disclosure detected in agent output; stopping the agent container | RT-020 | runtime | workaround |
| The Docker agent container exits with code 143 mid-run although the model never chose to print a secret | RT-020 | runtime | workaround |
| The run dies after a tool result containing a signed upload URL (for example a ?signature=eyJ... link in a PR comment) is printed to agent stdout or stderr | RT-020 | runtime | workaround |
| TCP_DENIED | NET-001 | network | workaround |
| 403 Forbidden returned by the proxy for an outbound request | NET-001 | network | workaround |
| curl: (56) Received HTTP code 403 from proxy after CONNECT | NET-001 | network | workaround |
| Could not resolve host | NET-002 | network | workaround |
| Temporary failure in name resolution | NET-002 | network | workaround |
| getaddrinfo EAI_AGAIN inside the agent container | NET-002 | network | workaround |
| Configured Ollama port 11434 is routed to port 80 | NET-003 | network | fixed |
| Trusted API-proxy custom-port request is rejected as an unsafe port | NET-003 | network | fixed |
| TLS handshake fails when the client ignores HTTPS_PROXY | NET-004 | network | workaround |
| Raw ClientHello reaches Squid instead of an HTTP CONNECT request | NET-004 | network | workaround |
| Connection to a host-published service (for example Redis or PostgreSQL) through the host gateway is rejected or times out | NET-005 | network | fixed |
| The port is listed in --allow-host-service-ports but a connectivity check still fails | NET-005 | network | fixed |
| Every CONNECT fails with 503 HIER_NONE after startup on OpenShift or ARO | NET-006 | network | workaround |
| The awf-net subnet contains the DNS resolver(s) | NET-006 | network | workaround |
| The awf-net subnet overlaps existing host route(s) | NET-006 | network | workaround |
| a network with name awf-net exists but was not created for project "awf-<timestamp>" | NET-007 | network | fixed |
| Compose fails before the agent or Squid starts, after a previous run was killed or timed out | NET-007 | network | fixed |
| Resolver or DNS-policy logs show lookups for a hostname the agent was denied (TCP_DENIED / 403) in default mode | NET-008 | network | fixed |
| A hostname is refused by Squid but its name still appears in DNS telemetry | NET-008 | network | fixed |
| Every CONNECT to an allowlisted API host fails with 503 TCP_TUNNEL:HIER_NONE and an empty server field (-:-) in network-isolation (topology) mode | NET-009 | network | workaround |
| The same workflow succeeds in host-access mode, or in isolation mode when no Tailscale step runs | NET-009 | network | workaround |
| Agent retries report 503 Service Unavailable from the model endpoint while the allowlist already contains the host | NET-009 | network | workaround |
| ports are not supported in domain entries | NET-010 | network | workaround |
| URL paths and queries are not supported in domain entries | NET-010 | network | workaround |
| unsupported scheme | NET-010 | network | workaround |
| user information is not supported | NET-010 | network | workaround |
| AWF resources remain (network:awf-net). Lease retained | NET-011 | network | fixed |
| docker compose down cannot remove awf-net because the network is still in use after the agent, detection and safe outputs succeeded | NET-011 | network | fixed |
| An empty awf-net is left on a self-hosted runner after the MCP gateway container was stopped | NET-011 | network | fixed |
| curl or wget plain HTTP request fails before reaching Squid in a network-isolated agent | NET-012 | network | fixed |
| No Squid access.log entry exists for the failing plain-HTTP request while HTTPS through HTTPS_PROXY works | NET-012 | network | fixed |
| CONNECT tunnel to a host on a non-443 port returns 403 from the proxy | NET-013 | network | workaround |
| TCP_DENIED for a CONNECT request to a port outside the configured TLS ports | NET-013 | network | workaround |
| Could not resolve host | NET-014 | network | fixed |
| Temporary failure in name resolution | NET-014 | network | fixed |
| getaddrinfo EAI_AGAIN inside the agent container with --legacy-security --dns-over-https | NET-014 | network | fixed |
| TLS handshake or connection reset to a domain allowed with an https:// prefix when --ssl-bump is enabled, even though the CONNECT was accepted | NET-015 | network | fixed |
| A URL allowed by --allow-urls on an https://-prefixed domain is refused after decryption while the same unprefixed domain works | NET-015 | network | fixed |
| 400 Bad Request: Authorization header is badly formatted | AUTH-001 | auth | fixed |
| Copilot requests fail immediately against api.enterprise.githubcopilot.com or api.business.githubcopilot.com | AUTH-001 | auth | fixed |
| api-proxy reports that no OIDC token could be minted | AUTH-002 | auth | workaround |
| Provider requests fail with 401 while AWF_AUTH_TYPE=github-oidc is set | AUTH-002 | auth | workaround |
| ACTIONS_ID_TOKEN_REQUEST_URL is not available to the sidecar | AUTH-002 | auth | workaround |
| mcpg / HTTP MCP GitHub server returns 401 for github-oidc authentication | AUTH-003 | auth | workaround |
| Gateway configuration contains no OIDC auth metadata | AUTH-003 | auth | workaround |
| MCP GitHub tool calls fail while provider inference still works | AUTH-003 | auth | workaround |
| Anthropic OIDC initialization fails until the API-proxy token retry | AUTH-004 | auth | fixed |
| Agent exhausts early 503 retries while the API proxy has no token | AUTH-004 | auth | fixed |
| Client receives 502 with error "Upstream response could not be safely inspected" | AUTH-005 | auth | workaround |
| Client message "Unsupported upstream response content encoding" | AUTH-005 | auth | workaround |
| Upstream response is aborted mid-stream with a request_error log event while the provider is healthy | AUTH-005 | auth | workaround |
| Copilot Decisions (evals) request using the reported fine-grained PAT returns HTTP 400 with a plain-text body containing "Personal Access Tokens are not supported for this endpoint" | AUTH-006 | auth | workaround |
| A standalone gh-aw evals judge fails as an opaque "Decisions request failed (HTTP 400)" and the run stays green | AUTH-006 | auth | workaround |
| The same 400 occurs for every model name, including invalid ones, because the token is rejected before model validation | AUTH-006 | auth | workaround |
| awf config validation reports that config.apiProxy.auth.provider must be one of azure, aws, gcp, anthropic, databricks (openai is absent from the list) | AUTH-007 | auth | unresolved |
| OpenAI native WIF works when AWF_AUTH_PROVIDER=openai is set in the environment but fails when the same value is set through the AWF config file | AUTH-007 | auth | unresolved |
| Provider requests fail with 404 "OpenAI proxy not configured" (or the equivalent not-configured response) although AWF_AUTH_TYPE=github-oidc and AWF_AUTH_PROVIDER=azure, aws, gcp or databricks are set | AUTH-008 | auth | workaround |
| The api-proxy logs cloud_oidc_not_bound (info) for an unselected adapter or a target that does not match the selected origin, or cloud_oidc_target_refused (warn) for a selected target refused by first-party or Databricks workspace-origin checks | AUTH-008 | auth | workaround |
| Bedrock Runtime responds HTTP 403 with "Credential should be scoped to correct service: 'bedrock'" while the STS AssumeRoleWithWebIdentity exchange succeeds | AUTH-009 | auth | fixed |
| Every signed request to bedrock-runtime.<region>.amazonaws.com fails with 403 when AWF_AUTH_TYPE=github-oidc and AWF_AUTH_PROVIDER=aws are set | AUTH-009 | auth | fixed |
| safe output validation failed in the workflow run | CI-001 | ci | workaround |
| The agent job succeeds but the safe-output collection step exits non-zero | CI-001 | ci | workaround |
| create-pull-request rejected: file not in allowed-files | CI-001 | ci | workaround |
| Enclave initialize returns 503 backend_unavailable | CI-002 | ci | workaround |
| AWF host gateway readiness fails before primary-agent startup | CI-002 | ci | workaround |
| cloud-hypervisor-enclave-admission-token-acquisition | CI-003 | ci | fixed |
| Cloud Hypervisor regression profiles reject before broker startup | CI-003 | ci | fixed |
| AWF_ENCLAVE_REGRESSION_FINALIZATION | CI-004 | ci | fixed |
| Enclave agent regression fails although the invocation result validated | CI-004 | ci | fixed |
| AWF-REGRESSION-COMPLETE not found although the agent exited 0 | CI-005 | ci | fixed |
| Codex routing evidence rejected after successful inference | CI-005 | ci | fixed |
| Claude enclave agent exit 1 before stream initialization | CI-006 | ci | fixed |
| classification unknown-option or invalid-option-value in enclave startup diagnostics | CI-006 | ci | fixed |
| Enclave regression stops at gateway attachment before the agent starts | CI-007 | ci | fixed |
| Smoke enclave job times out because the gateway cannot resolve awf-enclave-mcp | CI-007 | ci | fixed |
| Host preflight gateway-attachment fails at network-membership | CI-007 | ci | fixed |
| Agentic workflow reports an engine crash or incomplete result although the agent never started | CI-008 | ci | fixed |
| Install GitHub Copilot CLI step fails after repeated HTTP 504 responses while downloading the checksum manifest | CI-008 | ci | fixed |
| Smoke workflow exhausts its execution timeout during a cold local Docker image build | CI-008 | ci | fixed |
| AWF invocation combines a compiler-pinned image manifest with --build-local | CI-008 | ci | fixed |
| Maintenance workflow npm ci fails certificate verification against a blocked package mirror | CI-008 | ci | fixed |
| Supply Chain Scan image-scans job cancelled after exhausting its 40-minute timeout | CI-009 | ci | workaround |
| PR-image scan stops during a container image build rather than at a Grype High/Critical finding | CI-009 | ci | workaround |
| Slow apt index or package downloads dominate a build-tools image layer | CI-009 | ci | workaround |
| bwrap: Failed to make / slave: Operation not permitted | CI-010 | ci | fixed |
| Codex enclave agent exit 0 with failure category result-empty | CI-010 | ci | fixed |
| Codex inference succeeds but the diagnostic shell command never runs | CI-010 | ci | fixed |
| Copilot credential is not isolated | CI-011 | ci | fixed |
| Copilot placeholder contract is unavailable | CI-011 | ci | fixed |
| Codex regression stalls on inherited stdin | CI-011 | ci | fixed |
| Codex attempts direct OpenAI inference with a placeholder credential under Cloud Hypervisor or NVX | CI-011 | ci | fixed |
| Failure classification: missing_terminal_safe_output with driver exit code 0 | CI-012 | ci | fixed |
| Safe-output MCP calls observed: 0 although the agent finished with a text response | CI-012 | ci | fixed |
| Scheduled optimizer run finishes with no issue, no noop and no report_incomplete | CI-012 | ci | fixed |
| EROFS: read-only file system, rmdir <workspace>/node_modules/.bin during npm ci in an agent step | CI-013 | ci | fixed |
| Smoke Codex agent reports incomplete after the Build AWF step fails, and the conclusion job fails the run | CI-013 | ci | fixed |
| An agent-run npm ci or npm run build in the workspace cannot replace dist, node_modules, package.json or containers | CI-013 | ci | fixed |
| stale; run npm run models:generate | CI-014 | ci | workaround |
| Publish model catalogue fails during offline validation before producing a snapshot | CI-014 | ci | workaround |
| The agent container can reach a domain that is not allowlisted | SEC-001 | security | needs-evidence |
| A provider credential is observable inside the agent environment while the api-proxy is enabled | SEC-001 | security | needs-evidence |
| Egress succeeds without a corresponding Squid access-log entry | SEC-001 | security | needs-evidence |

## Boundary: runner

### A1 — Bind-mounted files are missing inside containers on ARC / DinD split filesystems

- **Boundary:** runner · **Status:** workaround
- **Affects:** runner=arc-dind, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Bind-mounted workspace or config files are empty or missing inside the agent container · docker compose starts but the mounted path resolves to an empty directory · no such file or directory for a path that exists on the runner
- **Discriminating conditions:** Runner and Docker daemon do not share a filesystem (ARC with a DinD sidecar) · DOCKER_HOST points at the sidecar daemon rather than the runner's own socket · No --docker-host-path-prefix / container.dockerHostPathPrefix is configured
- **Root cause:** Bind-mount sources are runner filesystem paths that the DinD Docker daemon cannot resolve, so the daemon creates empty directories instead of mounting the runner's content.
- **Safe probe:** `docker -H "$DOCKER_HOST" run --rm -v /tmp:/tmp alpine ls /tmp` → The listing is missing a sentinel file created on the runner under /tmp, confirming a split filesystem.
- **Action:** Set --docker-host-path-prefix (for example /tmp/gh-aw) or container.dockerHostPathPrefix so bind-mount sources are rewritten to paths the daemon can resolve. Kernel virtual filesystems (/dev, /sys, /proc) are intentionally not prefixed.
- **Related:** A4
- **Provenance:** issue: ARC split-filesystem bind mounts (https://github.com/github/gh-aw-firewall/issues/5753) · doc: ARC / DinD split filesystem support (docs/arc-dind.md) · code: translateBindMountHostPath() (src/services/host-path-prefix.ts) · test: src/services/agent-volumes-arc-dind-staging.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### A28 — ARC/DinD streaming logs target a read-only parent mount

- **Boundary:** runner · **Status:** workaround
- **Affects:** runner=arc-dind, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Streaming log write fails with read-only file system · tee: /tmp/gh-aw/pi-streaming.jsonl: Read-only file system · A successful engine run becomes a failure under arc-dind · Safe outputs are missing after a streaming engine run
- **Discriminating conditions:** runner.topology is arc-dind · Pi writes its streaming log directly beneath ${RUNNER_TEMP}/gh-aw · The parent ${RUNNER_TEMP}/gh-aw mount is read-only
- **Root cause:** Pi's tee targets a streaming log beneath a read-only parent mount; pipefail turns an otherwise successful Pi run into a failure.
- **Safe probe:** `findmnt -T "${RUNNER_TEMP}/gh-aw" -o TARGET,OPTIONS; findmnt -T "${RUNNER_TEMP}/gh-aw/sandbox/agent" -o TARGET,OPTIONS` → The parent mount is read-only and the sandbox/agent mount is writable; no files are created or modified.
- **Action:** The gh-aw compiler must place Pi's log at /tmp/gh-aw/sandbox/agent/logs/pi-streaming.jsonl and update the step-summary parser, session exporters, and artifact paths to match the runner-visible mount source. Until then, create the real log file at the runner-side sandbox/agent/logs path in a pre-step, symlink the compiled tee path to that file, and add an explicit :rw sandbox.agent.mounts file entry whose destination is /tmp/gh-aw/sandbox/agent/logs/pi-streaming.jsonl. Keep the compatibility symlink separate from the mount destination: AWF rejects a symlink as a bind-mount target. Do not make the parent mount writable. AWF's writable child mount is available since github/gh-aw-firewall#9188.
- **Provenance:** issue: ARC/DinD streaming log write failure (https://github.com/github/gh-aw-firewall/issues/9183) · issue: Pi streaming log on ARC/DinD (https://github.com/github/gh-aw/issues/69406) · pull-request: Retain writable sandbox/agent mount (https://github.com/github/gh-aw-firewall/pull/9188) · doc: ARC / DinD documentation (docs/arc-dind.md) · test: src/services/agent-volumes-arc-dind-staging.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### A29 — ARC/DinD api-proxy token-usage log not found at /tmp/gh-aw

- **Boundary:** runner · **Status:** workaround
- **Affects:** runner=arc-dind, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** token-usage.jsonl is missing for post-run consumers on arc-dind · gh-aw.aic / gen_ai.usage.* telemetry is absent on arc-dind · The run succeeds but token-usage telemetry is missing
- **Discriminating conditions:** runner.topology is arc-dind · The compiler passes ${RUNNER_TEMP}/gh-aw log directories but the consumer hardcodes /tmp/gh-aw · A second sub-case uses --docker-host-path-prefix /tmp with --proxy-logs-dir outside /tmp, rewriting the bind source to /tmp<dir>
- **Root cause:** The token-usage file lives under the runner/daemon-visible log directory, not a fixed /tmp/gh-aw path. Consumers cannot predict that path. With a shared /tmp prefix and a log directory outside /tmp, AWF also reported and repaired the original, empty directory rather than the rewritten bind source.
- **Safe probe:** `printf '%s\n' "${AWF_TOKEN_USAGE_LOG:-unset}"; ls -l "${AWF_TOKEN_USAGE_LOG:-/dev/null}"` → After a patched AWF run that writes token usage, AWF_TOKEN_USAGE_LOG is set in a later job step and the file exists; no file contents or credentials are printed.
- **Action:** Upgrade AWF to v0.28.31 or newer, which includes github/gh-aw-firewall#9357. Read $AWF_TOKEN_USAGE_LOG (or the 'Token usage log available at:' log line) instead of hardcoding /tmp/gh-aw. AWF exports the path to $GITHUB_ENV only when the file exists and pre-creates the rewritten api-proxy log directory with mode 0777 and a warning. gh-aw's parse_token_usage.cjs must still adopt AWF_TOKEN_USAGE_LOG; the end-to-end fix remains unresolved.
- **Provenance:** issue: Missing token-usage telemetry on ARC/DinD (https://github.com/github/gh-aw-firewall/issues/9352) · pull-request: Report and export the api-proxy token-usage log path (released in v0.28.31) (https://github.com/github/gh-aw-firewall/pull/9357) · doc: Locating API proxy token-usage logs (docs/arc-dind.md#locating-api-proxy-token-usage-logs) · test: src/artifact-preservation-token-usage.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### A30 — ARC/DinD startup aborts on an optional NODE_EXTRA_CA_CERTS path not staged in the chroot

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=arc-dind, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** AWF trust policy: missing CA input · Startup aborts before the agent runs
- **Discriminating conditions:** runner.topology is arc-dind · Inherited NODE_EXTRA_CA_CERTS names a runner-only file that is not visible in the chroot · AWF_CA_CHROOT is unset · SSL-bump is not enabled
- **Root cause:** The raw-path fallback passed an inaccessible optional NODE_EXTRA_CA_CERTS input to the trust filter, which exits on missing CA input. The fixed staging code warns and skips the optional input instead.
- **Safe probe:** `if [ -z "${AWF_DIAG_ORIGINAL_NODE_EXTRA_CA_CERTS:-}" ]; then echo extra-CA-unset; elif [ -f "$AWF_DIAG_ORIGINAL_NODE_EXTRA_CA_CERTS" ]; then echo visible; else echo not-visible; fi` → Before AWF startup, capture the original runner NODE_EXTRA_CA_CERTS value and explicitly pass it to the agent as AWF_DIAG_ORIGINAL_NODE_EXTRA_CA_CERTS; run this probe inside the agent to test that original path in the sandbox/chroot, not AWF's generated NODE_EXTRA_CA_CERTS bundle. extra-CA-unset means the original path was not supplied.
- **Action:** Upgrade to an AWF build containing github/gh-aw-firewall#12189. If private CA trust is required, stage and mount the bundle at a chroot-visible path. Mandatory SSL-bump still fails closed when the AWF CA is unstaged.
- **Provenance:** issue: Closed: optional runner-only CA path aborts ARC/DinD startup (https://github.com/github/gh-aw-firewall/issues/12185) · pull-request: Skip optional CA input that is not staged in the chroot (https://github.com/github/gh-aw-firewall/pull/12189) · code: containers/agent/lib/chroot-staging.sh · code: containers/agent/trust/filter-ca-store.sh
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### A31 — Host TMPDIR discarded by --env-all can redirect Copilot session state outside /tmp/gh-aw on ARC/DinD

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** EACCES writing Copilot session state · Host TMPDIR is not forwarded by --env-all
- **Discriminating conditions:** AWF is invoked with --env-all · Host TMPDIR is set to a path other than /tmp · ARC/DinD or private sandbox temp storage makes the host path unwritable or inaccessible
- **Root cause:** An inherited host TMPDIR can be unwritable in the sandbox, causing os.tmpdir()-derived Copilot session paths to fail. AWF already excludes inherited TMPDIR, but the fallback to /tmp was silent and could move session state away from the expected /tmp/gh-aw tree.
- **Safe probe:** `test -w "${TMPDIR:-/tmp}" && echo writable || echo not-writable` → Inside the agent, writable is expected; TMPDIR defaults to /tmp unless explicitly overridden. A runner-side writable result does not prove sandbox writability.
- **Action:** Pass --env TMPDIR=<sandbox-writable-path> or use --env-file for an explicit override when a different temp path is needed. Keep Copilot session state under /tmp/gh-aw. Upgrade to a build containing github/gh-aw-firewall#12227 for the warning; github/gh-aw-firewall#12210 adds tests only.
- **Provenance:** issue: Closed: make the host TMPDIR fallback visible (https://github.com/github/gh-aw-firewall/issues/12203) · issue: Closed: Copilot session-state permission failures (https://github.com/github/gh-aw-firewall/issues/12194) · pull-request: Warn when inherited host TMPDIR is discarded (https://github.com/github/gh-aw-firewall/pull/12227) · pull-request: Test-only TMPDIR forwarding coverage (https://github.com/github/gh-aw-firewall/pull/12210) · code: src/services/agent-environment/environment-builder.ts · test: src/services/agent-environment/environment-builder.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### A32 — Launch aborts validating opt-in runner.actions defaults

- **Boundary:** runner · **Status:** workaround
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** runner.actions.arcDindChroot requires a non-root invoking user, UID and GID · runner.actions.runtimeDirectory must name an existing, absolute, non-root directory without symlinks · Actions runtime bin directory must name an existing, absolute, non-root directory without symlinks · runner.actions.runtimeDirectory must not overlap the writable /tmp/gh-aw handoff · Actions runtime home must be a directory, not a file or symlink · runner.actions requires a Compose agent
- **Discriminating conditions:** The opt-in runner.actions block selects workspaceAsWorkdir, requireToolCache, runtimeDirectory or arcDindChroot. Directory errors can also name GITHUB_WORKSPACE, RUNNER_TOOL_CACHE or RUNNER_TEMP. · arcDindChroot requires runtimeDirectory. Identity discovery runs only with runner.topology: arc-dind, not from a TCP DOCKER_HOST alone.
- **Root cause:** AWF requires a Compose agent and validates selected paths before launch. A configured runtime directory must be an existing canonical child of RUNNER_TEMP without symlinks, colons, $ or control characters. With arcDindChroot on ARC/DinD, AWF also validates the invoking identity, runtime bin and any existing runtime home.
- **Safe probe:** `test -d "$RUNNER_TEMP/gh-aw/bin" && test ! -L "$RUNNER_TEMP/gh-aw" && id -u` → For runtimeDirectory: gh-aw with arcDindChroot on ARC/DinD, run before sudo. Expect an existing bin directory, a non-symlink gh-aw and a non-zero UID. This does not check every path component or the sudo identity. Do not print environment files or the process environment.
- **Action:** Use a Compose agent or remove runner.actions for a non-Compose runtime. Correct only the selected directory defaults; for runtimeDirectory: gh-aw, prepare $RUNNER_TEMP/gh-aw outside /tmp/gh-aw. For arcDindChroot on ARC/DinD, set runner.topology: arc-dind explicitly, provide bin, invoke from a non-root account and preserve SUDO_USER, SUDO_UID and SUDO_GID under sudo. Share selected paths with the Docker daemon, using container.dockerHostPathPrefix if needed.
- **Related:** A4, A28
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/13277 · issue: https://github.com/github/gh-aw-firewall/issues/13257 · doc: Actions launch defaults (docs/arc-dind.md) · code: src/commands/actions-defaults.ts · test: src/commands/actions-defaults.test.ts · test: src/compose-generator-arc-dind.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### A33 — Squid runs out of memory at startup on DinD with a very high open-files limit

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=arc-dind, runtime=docker, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** FATAL: xcalloc: Unable to allocate · Found fresh instance PID file (/var/run/squid/squid.pid) · container awf-squid is unhealthy
- **Discriminating conditions:** On ARC/DinD the Docker daemon gives containers an unusually high RLIMIT_NOFILE (reported 1073741816). · The same squid.conf works with bounded limits of 1048576 or 65536.
- **Root cause:** Squid sizes its descriptor table from the soft nofile limit. A limit near one billion leads to an allocation of hundreds of GiB. On restart, Squid runs as PID 1 again and mistakes the stale squid.pid for a running instance.
- **Safe probe:** `docker logs --tail 50 awf-squid 2>&1 | grep -Fo -e 'FATAL: xcalloc: Unable to allocate' -e 'Found fresh instance PID file' -e 'Squid is already running with PID 1'` → On a retained awf-squid container, look for the xcalloc failure with the high limit, optionally followed by PID errors. An unhealthy container or PID error alone is inconclusive.
- **Action:** Upgrade to a build containing github/gh-aw-firewall#13765 (merged on main 2026-12-23; release not verified). AWF sets both nofile limits to 65536 only for squid-proxy and removes the stale PID file before startup. Until then, ask the runner administrator to lower the Docker daemon default, for example dockerd --default-ulimit nofile=1048576:1048576.
- **Provenance:** issue: https://github.com/github/gh-aw-firewall/issues/13755 · pull-request: https://github.com/github/gh-aw-firewall/pull/13765 · doc: docs/arc-dind.md · code: src/services/squid-service.ts · code: src/services/squid-entrypoint.ts · test: src/services/squid-service.test.ts · test: src/services/squid-entrypoint.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### A4 — capsh, /bin/bash, or node missing inside the DinD chroot

- **Boundary:** runner · **Status:** workaround
- **Affects:** runner=arc-dind, runtime=chroot, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** capsh: not found · /bin/bash: no such file or directory during chroot startup · node: not found when the harness binary starts
- **Discriminating conditions:** The Docker daemon host image is Alpine/musl based · Chroot mode is active (default agent execution mode)
- **Root cause:** The musl-based daemon host lacks the glibc tooling that chroot mode expects to bind into the agent container.
- **Safe probe:** `docker info --format '{{.OperatingSystem}}'` → Read the configured daemon's OS label and compare with the operator-managed DinD image. A generic label is inconclusive; starting an Alpine probe container would describe that container, not prove the daemon host's libc.
- **Action:** Use a glibc DinD image such as ghcr.io/github/gh-aw-firewall/dind-ubuntu:latest for the Docker-in-Docker sidecar.
- **Related:** A1
- **Provenance:** doc: DinD image requirements (docs/arc-dind.md) · doc: Runner failure-mode catalog (A4) (.github/workflows/shared/self-hosted-failure-modes.md) · code: run_chroot_command capsh chain (reviewed at b95840e) (containers/agent/lib/execution.sh) · test: tests/integration/chroot-capsh-chain.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### B36 — setup-uv paths under RUNNER_TEMP are unwritable with --env-all

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** uv Permission denied under UV_CACHE_DIR · uv Permission denied under UV_PYTHON_INSTALL_DIR · The agent repeatedly chooses its own uv cache directory
- **Discriminating conditions:** The workflow uses runtimes: uv and AWF is invoked with --env-all · setup-uv sets UV_CACHE_DIR or UV_PYTHON_INSTALL_DIR beneath RUNNER_TEMP outside the mounted gh-aw subtree
- **Root cause:** --env-all forwarded setup-uv cache and Python-install paths beneath RUNNER_TEMP into the agent, but only RUNNER_TEMP/gh-aw is mounted and that mount is read-only, leaving those paths unwritable.
- **Safe probe:** `printf '%s\n' "${UV_CACHE_DIR:-unset}" "${UV_PYTHON_INSTALL_DIR:-unset}"` → On unpatched AWF, the variables point beneath RUNNER_TEMP outside the mounted gh-aw subtree; on patched AWF they are unset unless explicitly overridden. When unset on Linux without XDG overrides, UV_CACHE_DIR defaults to $HOME/.cache/uv and UV_PYTHON_INSTALL_DIR defaults to $HOME/.local/share/uv/python. No files are written.
- **Action:** Upgrade AWF to include github/gh-aw-firewall#9705. AWF drops unmounted absolute paths beneath RUNNER_TEMP when forwarding host variables; explicit --env values still override the filter. Keep these cache directories unwritable so setup-uv cannot save agent-written files into the repository-wide Actions cache. Disabling setup-uv caching is tracked on the gh-aw compiler side.
- **Provenance:** issue: setup-uv cache paths are unwritable inside AWF (https://github.com/github/gh-aw-firewall/issues/9701) · pull-request: Drop unmounted RUNNER_TEMP paths from --env-all (https://github.com/github/gh-aw-firewall/pull/9705) · code: Filter unmounted runner-temp environment paths (src/services/agent-environment/env-passthrough.ts) · test: Covers setup-uv paths and --env-all filtering (src/services/agent-environment/env-passthrough.test.ts)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### B37 — No-sudo self-hosted VM blocked by gh-aw compiler and setup commands

- **Boundary:** runner · **Status:** unresolved
- **Affects:** runner=self-hosted, runtime=runc|chroot, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** sudo -n fails removing root-owned /tmp/gh-aw during setup or cleanup · Copilot or threat-detect installer calls sudo because the compiled command lacks --rootless · MCP gateway or safeoutputs container cannot read runner-owned mode 0600 config
- **Discriminating conditions:** Shared self-hosted Linux VM without passwordless sudo; not ARC/DinD and runner.topology is unset · Concurrent runners have separate work directories but share /tmp/gh-aw · Compiled install_copilot_cli.sh or install_threat_detect_binary.sh commands lack --rootless · Reported with gh-aw 1.0.1 and AWF v0.29.0; AWF already preserves the runner primary GID
- **Root cause:** These are gh-aw compiler/setup behaviors, not AWF runtime defects. Merged gh-aw#75443 fixes the confirmed safeoutputs child-container identity omission while preserving owner-only config permissions; #75445 adds runner.installation and #75446 adds automatic rootless fallback when passwordless sudo is unavailable. The reported gateway failure remains unverified because the v1.0.1 gateway generator already emits --user ${MCP_GATEWAY_UID}:${MCP_GATEWAY_GID}; reconcile it with the original lock and compiler metadata. Merged #75444 improves unprivileged cleanup but leaves legacy /tmp/gh-aw cleanup and full per-run private runtime-root isolation unresolved. Keep release bounds unknown.
- **Safe probe:** `for installer in install_copilot_cli.sh install_threat_detect_binary.sh; do printf '%s total/rootless:\n' "$installer"; grep -h -F -- "$installer" .github/workflows/*.lock.yml | awk 'BEGIN { total = 0; rootless = 0 } { total++; if (index($0, "--rootless")) rootless++ } END { print total, rootless }'; done` → For each installer, compare total matching command lines with those carrying --rootless. A smaller rootless count identifies commands to inspect on a no-sudo runner, not proof of a cleanup or container-identity defect. Only names and counts are printed; no files are changed. The 2026-11-08 scan reported 81 Copilot and 17 threat-detect installs with zero --rootless matches; counts are snapshot evidence, not invariants.
- **Action:** On gh-aw revisions containing PRs #75445 and #75446, set runner.installation: rootless when rootless installation is required; #75446 also falls back to rootless installation when passwordless sudo is unavailable. PR #75443 fixes the confirmed safeoutputs child identity omission; retain mode 0600 config permissions. These changes do not establish that shared /tmp/gh-aw cleanup or full per-run private runtime-root isolation is resolved: #75444 leaves legacy cleanup and runtime-path migration incomplete. Verify the compiled lock and compiler metadata, keep release bounds unknown, and reconcile any reported gateway identity failure with the original artifact because the v1.0.1 generator already emits --user. Do not add passwordless sudo or widen permissions, and do not treat a renamed shared directory as run-scoped isolation.
- **Provenance:** issue: Self-hosted VM without sudo still needs four post-compile workarounds (https://github.com/github/gh-aw-firewall/issues/11130) · issue: MCP container identity and owner-only config access (https://github.com/github/gh-aw/issues/75439) · issue: Rootless threat-detect installation on native self-hosted runners (https://github.com/github/gh-aw/issues/75440) · issue: Private runtime root and run-scoped cleanup without sudo (https://github.com/github/gh-aw/issues/75441) · issue: No-sudo Copilot installation in agent and detection jobs (https://github.com/github/gh-aw/issues/75442) · pull-request: Use effective runner identity for safeoutputs child containers (https://github.com/github/gh-aw/pull/75443) · pull-request: Improve unprivileged cleanup; full runtime isolation remains incomplete (https://github.com/github/gh-aw/pull/75444) · pull-request: Add runner.installation rootless option (https://github.com/github/gh-aw/pull/75445) · pull-request: Automatically fall back to rootless installation without sudo (https://github.com/github/gh-aw/pull/75446) · doc: ARC/DinD topology differs from native self-hosted runners (docs/arc-dind.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### B38 — Claude Code apiKeyHelper exits 127 in chroot because config references the host path

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=self-hosted, runtime=chroot, provider=anthropic, auth=api-key-helper
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** apiKeyHelper failed: exited 127: /bin/sh: line 1: /usr/local/bin/get-claude-key.sh: No such file or directory · apiKeyHelper failed: exited 127 · Claude config files retain the host-only apiKeyHelper path even though the helper was copied to /run/awf-lib · Claude authentication fails in chroot on a self-hosted runner whose UID is already used by a container user
- **Discriminating conditions:** Claude Code runs in chroot mode with CLAUDE_CODE_API_KEY_HELPER set to a host path · On the affected self-hosted runner, the entrypoint skips UID/GID remapping because another container user owns the target UID · AWF builds predating github/gh-aw-firewall#12879 write Claude config before staging the helper
- **Root cause:** The entrypoint wrote ~/.claude.json and ~/.claude/settings.json before copy_claude_key_helper() staged the helper. A later rewrite after privilege drop could fail silently because stderr was discarded. Claude then looked for /usr/local/bin/get-claude-key.sh under the host-mounted /usr instead of /run/awf-lib, and the shell exited 127.
- **Safe probe:** `docker logs awf-agent 2>&1 | grep -oE 'apiKeyHelper failed: exited 127|Claude key helper copied to chroot at /run/awf-lib/|Could not copy Claude Code API key helper'` → Requires a retained awf-agent container (for example, --keep-containers). With the helper configured in chroot mode, expect the copy confirmation and no exit 127. A copy warning indicates staging failed. Exit 127 despite a copy confirmation can indicate a stale config path on an older build.
- **Action:** Upgrade to AWF containing github/gh-aw-firewall#12879, which stages the helper in /run/awf-lib before configure_claude_api_key writes the config. Remove any host placeholder created solely as a workaround at /usr/local/bin/get-claude-key.sh. If staging warns, verify the helper exists and the entrypoint can read it. Do not widen mounts or add passwordless sudo.
- **Related:** RT-005
- **Provenance:** issue: apiKeyHelper path not rewritten when the host runner UID is 1000 (https://github.com/github/gh-aw-firewall/issues/12654) · pull-request: Fix Claude API key helper path in chroot (https://github.com/github/gh-aw-firewall/pull/12879) · code: Stage the helper before configuring Claude (containers/agent/entrypoint.sh) · code: copy_claude_key_helper() (containers/agent/lib/chroot-staging.sh) · code: configure_claude_api_key() (containers/agent/lib/agent-config.sh) · test: Claude helper staging with fresh and existing configs and on copy failure (tests/entrypoint-phase-functions.test.sh)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-12

### B39 — Rootless Docker sub-UID mapping may block agent input access and audit redaction

- **Boundary:** runner · **Status:** needs-evidence
- **Affects:** runner=self-hosted|arc-dind, runtime=docker-rootless, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** EACCES reading mcp-config/mcp-servers.json · EACCES during redaction of token-tracker-audit.jsonl · Failed to transfer safeoutputs ownership to chroot user
- **Discriminating conditions:** A self-hosted or ARC runner runs a rootless Docker daemon as the runner user · AWF runs api-proxy, cli-proxy and the agent with the runner's nonzero UID inside the containers · Runner inputs under ${RUNNER_TEMP}/gh-aw or sidecar outputs are mode 0600 or otherwise private to their owner
- **Root cause:** Suspected, not reproduced by maintainers: rootless Docker maps container root to the runner but maps the nonzero UID returned by getSafeHostUid() to a subordinate host UID. The agent may then be unable to read runner-owned inputs, and the runner may be unable to read sidecar-owned audit files. The reporter in github/gh-aw-firewall#13075 measured container UID 1001 mapping to host UID 101000 on rootless Docker 29.
- **Safe probe:** `docker info --format '{{json .SecurityOptions}}'` → Look for name=rootless on the daemon AWF uses. A successful list without it points away from B39; check B24 for native root without SUDO_UID. A failed probe is inconclusive.
- **Action:** No upstream fix has shipped. Use an approved rootful Docker daemon if available. Track github/gh-aw-firewall#13075 rather than relying on the fork. After upgrading, repeat the probe and record the released version and whether input access and redaction succeed.
- **Provenance:** issue: Run the sidecars and the agent as container root under a rootless Docker daemon (https://github.com/github/gh-aw-firewall/issues/13075) · code: getSafeHostUid() resolves the runner UID without checking the daemon's UID mapping (src/host-identity.ts)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### B40 — Explicit network isolation rejects an IPv6-loopback DIFC proxy host before the agent starts

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=any, runtime=docker|gvisor|runsc, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** domain "::1": · domain ::1:
- **Discriminating conditions:** --network-isolation together with --difc-proxy-host '[::1]:<port>' · The DIFC proxy upstream is on host loopback. IPv4 127.0.0.1 and hostname spellings are unaffected.
- **Root cause:** resolveTopologyPeerHosts added the parsed DIFC host ::1 to Squid's trusted-peer allowlist. During validateAllowedDomains, checkDomainSyntax rejected the colons as port separators. The CLI proxy already maps ::1 to host.docker.internal through normalizeLoopbackDifcHost, so neither belongs in the ACL.
- **Safe probe:** `grep -nFo -e '--network-isolation' -e '--difc-proxy-host' -e '[::1]:' .github/workflows/*.lock.yml` → Look for both flags in the same AWF invocation with [::1]:<port>. Missing flags or config-file values are inconclusive. Do not print environment files or the process environment.
- **Action:** Upgrade to a build containing github/gh-aw-firewall#13646 (merged on main 2026-12-21; release not verified). Confirm src/topology-peers.ts skips ::1. Until then use a hostname or 127.0.0.1:<port> for --difc-proxy-host. For failures after domain validation, see runner modes B13, B5/B12 and C7.
- **Provenance:** issue: https://github.com/github/gh-aw-firewall/issues/13620 · pull-request: https://github.com/github/gh-aw-firewall/pull/13646 · code: src/topology-peers.ts · code: src/domain-validation.ts · test: src/topology-peers.test.ts · test: src/services/cli-proxy-service.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### B41 — WSL2 startup rejects duplicate identical host mounts under /usr/lib/wsl/drivers

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=self-hosted, runtime=docker, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Cannot safely protect host executables through stacked mounts: /usr/lib/wsl/drivers · Cannot safely protect host executables through stacked mounts
- **Discriminating conditions:** Reported on self-hosted WSL2 with Docker Desktop integration (AWF v0.29.21 and v0.30.2). · Docker Desktop reattachment or a driver refresh can duplicate the read-only 9p drivers mount without changing its device, root or mountpoint.
- **Root cause:** The host-executable preflight rejected every mountpoint with multiple mountinfo entries. AWF now accepts identical duplicates but still rejects a different device or root, or ambiguous child mounts.
- **Safe probe:** `awk '$5 == "/usr/lib/wsl/drivers" || index($5, "/usr/lib/wsl/drivers/") == 1 {print $3, $4, $5, $6}' /proc/self/mountinfo` → On the host, look for two read-only entries with matching device, root and mountpoint and no child mounts. A different device or root or ambiguous child mounts indicate an unsafe stack, not this false positive.
- **Action:** Upgrade to a build containing github/gh-aw-firewall#13789 (merged on main 2026-12-24; release not verified). Only after confirming exactly two identical read-only mounts with no child mounts, a host administrator can run sudo umount /usr/lib/wsl/drivers once to leave the lower mount in place. Docker Desktop may recreate the duplicate. Never unmount a differing or ambiguous stack as a workaround.
- **Provenance:** issue: https://github.com/github/gh-aw-firewall/issues/13776 · pull-request: https://github.com/github/gh-aw-firewall/pull/13789 · code: src/services/agent-volumes/executable-aliases.ts · test: src/services/agent-volumes/executable-aliases.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### B42 — Packaged AWF mistakes its snapshot for a recursive mount

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=any, runtime=docker, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Cannot safely protect host executables through recursive mount: /snapshot/gh-aw-firewall/dist/agent-runtime · recursive mount: /snapshot/
- **Discriminating conditions:** Packaged awf-linux-x64 (pkg), reported on v0.29.30 including GitHub-hosted runners. · A writable bind mount such as filesystem.allowWrite contains a file with nlink >= 2, for example from a local Git clone or a same-filesystem pnpm store.
- **Root cause:** Hard links trigger an executable alias scan. pkg reports dev:ino 0:0 for every snapshot path, so files() mistakes a nested snapshot directory for a loop. This is not the stacked mount case (B41).
- **Safe probe:** `find <writable-dir> -xdev -type f -links +1 -print -quit` → Substitute the writable host directory. One path confirms a hard-linked file; a failed scan is inconclusive.
- **Action:** Upgrade to a build containing github/gh-aw-firewall#13892 (merged 2026-12-25; release not verified). AWF skips /snapshot roots only when 'pkg' in process; plain Node still inspects them. Otherwise use copies instead of hard links with git clone --no-hardlinks or pnpm package-import-method=copy.
- **Related:** B41
- **Provenance:** issue: https://github.com/github/gh-aw-firewall/issues/13861 · pull-request: https://github.com/github/gh-aw-firewall/pull/13892 · code: src/services/agent-volumes/executable-aliases.ts#L117-L118 · test: src/services/agent-volumes/executable-aliases.test.ts#L125-L139
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### B43 — Copilot shim overlay drops existing absolute symlinks

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=self-hosted, runtime=docker, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** /usr/local/bin/<tool> missing after Copilot overlay · ENOENT: /usr/local/bin/runner-env
- **Discriminating conditions:** Missing /usr/local/bin/copilot causes AWF to use the tool cache and activate the read-only shim overlay. · A previously working link such as /usr/local/bin/runner-env -> /usr/bin/env has an absolute target. Static trace only, not reproduced in a container.
- **Root cause:** populate_usr_local_bin_farm used readlink -f against the container root instead of /host and skipped absolute-target links.
- **Safe probe:** `find /usr/local/bin -maxdepth 1 -type l -lname '/*' -print` → Look for the missing tool among the host's absolute symlinks. With retained containers, compare against docker exec awf-agent ls -l /host/usr/local/bin.
- **Action:** Upgrade to a build containing github/gh-aw-firewall#13894 (merged 2026-12-25; release not verified). The shim farm copies links with cp -P so the chroot resolves their targets.
- **Provenance:** issue: https://github.com/github/gh-aw-firewall/issues/13873 · pull-request: https://github.com/github/gh-aw-firewall/pull/13894 · code: containers/agent/lib/chroot-shims.sh#L103 · test: tests/usr-local-bin-shim.test.sh#L220-L245 · doc: docs/troubleshooting.md#harness-binary-resolution-issues
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### B44 — Diagnostic logs lost when --audit-dir is on a different filesystem

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=self-hosted, runtime=docker, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** diagnostics/awf-agent.log missing from --audit-dir · Could not move diagnostic awf-agent.log to audit dir: EXDEV: cross-device link not permitted
- **Discriminating conditions:** AWF collected diagnostics after a command failed with --diagnostic-logs and --audit-dir <path>. · The audit directory is on a different filesystem or mount from the AWF work directory, for example a separately mounted workspace.
- **Root cause:** AWF used rename alone to preserve diagnostics. Cross-filesystem renames failed with EXDEV, which AWF logged only at debug level. Cleanup then deleted the work directory containing the original logs.
- **Safe probe:** `stat -c '%d %n' "<audit-dir>" "<awf-work-dir-parent>"` → Different device numbers confirm different filesystems. Matching numbers do not rule out separate bind mounts.
- **Action:** Upgrade to a build containing github/gh-aw-firewall#14129 (merged 2026-12-29; release not verified). On EXDEV, moveDiagnostic copies to a private staging directory on the destination filesystem, atomically renames the copy, then removes the source. AWF now warns on preservation failures. Until then, use an audit directory on the same mount as the AWF work directory or use --keep-containers and copy diagnostics out before cleanup.
- **Provenance:** issue: https://github.com/github/gh-aw-firewall/issues/14112 · pull-request: https://github.com/github/gh-aw-firewall/pull/14129 · code: src/artifact-preservation/audit.ts#L39-L58 · test: src/docker-manager-cleanup.test.ts#L282
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### B45 — Generated chroot hosts file unreadable by the agent under restrictive umask

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=self-hosted, runtime=docker, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** cat: /etc/hosts: Permission denied · Pre-resolved allowlisted domains or internal service hosts do not resolve inside the agent
- **Discriminating conditions:** Non-sysroot Docker Compose chroot. Root or a wrapper user launches AWF with umask 0177 or similar; the non-root agent (default UID 1000) cannot read the owner's files. Static trace only; no container run.
- **Root cause:** generateHostsFileMount requested 0644 at creation, but umask 0177 reduced it to 0600. AWF reset permissions only on the staging directory, leaving the read-only hosts bind mount unreadable by the agent.
- **Safe probe:** `umask` → Check the AWF launcher's mask. A mask such as 0177 removes group and other read access. With --keep-containers, stat -c '%a %U' <workDir>/chroot-*/hosts should show 644 on a fixed build.
- **Action:** Upgrade to a build containing github/gh-aw-firewall#14169 (merged 2026-12-30; release not verified). Until then, use umask 022 for the AWF invocation only. Do not loosen the DNS allowlist.
- **Provenance:** issue: https://github.com/github/gh-aw-firewall/issues/14148 · pull-request: https://github.com/github/gh-aw-firewall/pull/14169 · code: src/services/agent-volumes/hosts-file.ts#L139 · test: src/services/agent-volumes/hosts-file-branches.test.ts#L226
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### C11 — GHE.com installs fail with 401 when public github.com release and attestation lookups carry an enterprise token

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** 401 from api.github.com release or attestation lookups · Release provenance lookup failed
- **Discriminating conditions:** GITHUB_SERVER_URL is a *.ghe.com host · The installer or composite action is running · An enterprise-issued workflow token is present · Public github.com release or attestation lookups return 401 and installation is refused
- **Root cause:** Enterprise-issued workflow tokens are rejected by public github.com release and attestation APIs. The installer reused the enterprise credential for these public lookups.
- **Safe probe:** `curl -q -sS -o /dev/null -w '%{http_code}\n' https://api.github.com/repos/github/gh-aw-firewall/releases/latest` → 200 anonymously, with no auth header. Anonymous rate limits or network restrictions can produce a different result and are not proof of an enterprise-token failure.
- **Action:** Use an AWF build containing github/gh-aw-firewall#12224. Public release and attestation lookups on GHE.com use anonymous requests; signer, issuer and checksum verification remain fail-closed. jq is required and anonymous GitHub API rate limits apply.
- **Provenance:** issue: Closed: enterprise token rejected by public release APIs (https://github.com/github/gh-aw-firewall/issues/12193) · pull-request: Fetch public releases and attestations anonymously on GHE.com (https://github.com/github/gh-aw-firewall/pull/12224) · code: install.sh#verify_provenance · code: action.yml · test: scripts/ci/release-bootstrap-provenance.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### D17 — Self-hosted Cloud Hypervisor / NVX run stops at the shared host preflight

- **Boundary:** runner · **Status:** workaround
- **Affects:** runner=self-hosted, runtime=cloud-hypervisor|nvx, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Self-hosted Cloud Hypervisor requires Ubuntu 24.04 · Self-hosted NVX requires Ubuntu 24.04 · Self-hosted NVX requires cgroup v2 CPU, memory, and PID controllers · /dev/kvm or /dev/net/tun must be a character device or cannot be opened · Self-hosted Cloud Hypervisor requires a local Docker Unix socket without DOCKER_CONTEXT · Self-hosted NVX requires a rootful Docker Engine without userns-remap and with valid security options · Self-hosted Cloud Hypervisor requires enabled Landlock · Self-hosted microVM runtimes do not support a split runner/Docker filesystem · Self-hosted microVM runtimes could not verify the shared runner/Docker filesystem
- **Discriminating conditions:** GITHUB_ACTIONS=true and RUNNER_ENVIRONMENT=self-hosted with --container-runtime cloud-hypervisor or nvx. · --cloud-hypervisor-self-hosted only makes the self-hosted profile mandatory.
- **Root cause:** The host failed selfHostedHostChecks(), assertRootfulDockerSecurityOptions(), the shared runner/Docker filesystem check, or a runtime requirement (Landlock for Cloud Hypervisor, seccomp kill_process for NVX). Both runtimes fail closed without Docker fallback. Containerized and ARC/DinD runners are outside the target profile.
- **Safe probe:** `test -c /dev/kvm && test -c /dev/net/tun && docker info --format '{{json .SecurityOptions}}'` → Both devices are character devices and security options contain neither name=rootless nor name=userns. Failure is inconclusive; success does not prove device access, Ubuntu 24.04, cgroups, Landlock, seccomp or a shared filesystem.
- **Action:** Follow docs/cloud-hypervisor-runner-guide.md on a dedicated Ubuntu 24.04 x86_64 runner with KVM, a rootful local Docker Unix socket and writable cgroup v2. Preload busybox:latest for --skip-pull. Use the primary agent only (no enclaves). Invoke AWF directly for Cloud Hypervisor because gh-aw generated setup rejects self-hosted runners. Treat the profile as unqualified until acceptance checks pass. For adjacent runtime failures see shared runner catalog D14, D15 and D16.
- **Related:** B39
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/13064 · pull-request: https://github.com/github/gh-aw-firewall/pull/13094 · doc: docs/cloud-hypervisor-runner-guide.md · code: src/microvm/self-hosted-runner.ts · code: src/commands/main-action/docker-host-setup.ts · code: src/cloud-hypervisor/preflight-host-policy.ts · test: src/commands/main-action/startup-phases.test.ts · test: src/microvm/self-hosted-runner.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### D18 — Concurrent Cloud Hypervisor startups race to recover a vanished record

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=self-hosted, runtime=cloud-hypervisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Cloud Hypervisor stale cleanup is incomplete; retained recovery records: · ENOENT reading or unlinking a pending-cleanup record
- **Discriminating conditions:** Concurrent startups on one self-hosted runner recover the same abandoned namespace-only run. Another startup already removed the cited record. Static trace only. · Related cleanup case: after rootfs removal failed, a later stop() could complete the record with the image directory still on disk. The fix retains rootfsPreparer until removal succeeds.
- **Root cause:** reapPending treated a vanished record on read as a failure and passed a stale pre-claim snapshot to reapRecord, which could attempt a second unlink.
- **Safe probe:** `find /run/awf-cloud-hypervisor/pending-cleanup -maxdepth 1 -type f -name '*.json' -print` → Inconclusive: listing filenames under the default runtime state root cannot prove a race. Do not read or delete records.
- **Action:** Retry startup once without concurrent starts. Upgrade to a build containing github/gh-aw-firewall#13932 (merged 2026-12-26; release not verified). Recovery treats ENOENT on record read as completed cleanup and rechecks the record and owner after claiming it.
- **Provenance:** issue: https://github.com/github/gh-aw-firewall/issues/13906 · pull-request: https://github.com/github/gh-aw-firewall/pull/13932 · pull-request: https://github.com/github/gh-aw-firewall/pull/14170 · code: src/cloud-hypervisor/manager-stop.ts#L96-L101 · code: src/cloud-hypervisor/cleanup-registry.ts · code: src/cloud-hypervisor/cleanup-record-store.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### D19 — Cloud Hypervisor stale VMM account deletion failure leaves the runner without /dev/kvm access

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=self-hosted, runtime=cloud-hypervisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Cloud Hypervisor VMM identity cleanup failed · final ACL restoration also failed · Later Cloud Hypervisor starts fail /dev/kvm access checks after interrupted recovery
- **Discriminating conditions:** Stale recovery removes the awfvmm-* account with userdel but groupdel fails. The runner's device ACL entry can remain missing until the next recovery attempt.
- **Root cause:** An account or group deletion error skipped final device ACL restoration. CloudHypervisorVmmManager now reapplies retained targets under the device lock even on failure, preserves the deletion error and retains the record for retry. The combined error means restoration also failed.
- **Safe probe:** `getfacl -p /dev/kvm` → Look for the runner user's ACL entry. A missing entry after failed recovery points to this finding.
- **Action:** Upgrade to a build containing github/gh-aw-firewall#14199 (merged 2026-12-30; release not verified), then retry startup to complete recovery. Do not edit recovery records or ACLs by hand.
- **Provenance:** issue: https://github.com/github/gh-aw-firewall/issues/14179 · pull-request: https://github.com/github/gh-aw-firewall/pull/14199 · code: src/cloud-hypervisor/vmm-identity.ts#L228-L259 · code: src/cloud-hypervisor/vmm-identity-locks.ts#L119-L139
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### D20 — Pending Cloud Hypervisor enclave journal blocks startup after a host reboot

- **Boundary:** runner · **Status:** fixed
- **Affects:** runner=self-hosted, runtime=cloud-hypervisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Recovery directory identity changed · Cloud Hypervisor enclave startup fails after a reboot and the old resource record stays pending
- **Discriminating conditions:** The host restarted after journaling storage but before VM creation. The allocation disappeared and the /run tmpfs storage parent is absent or has a new inode.
- **Root cause:** reapHostExecutorResources verified the old storage-parent inode even after a boot ID change. Recovery now skips that check only when storageAbsentAfterReboot confirms the recorded allocation is gone and no conflicting mounts remain.
- **Safe probe:** `ls -1 /run/awf-cloud-hypervisor /var/lib/awf-cloud-hypervisor/host-executor-journal` → Names only: a *.resources.json journal with an absent or recreated enclave-storage parent is consistent with this failure but inconclusive. Do not read the records.
- **Action:** Upgrade to a build containing github/gh-aw-firewall#14250 (merged 2026-12-31; release not verified) and retry startup. Do not delete journal or storage paths manually.
- **Provenance:** issue: https://github.com/github/gh-aw-firewall/issues/14243 · pull-request: https://github.com/github/gh-aw-firewall/pull/14250 · code: src/enclave/host-executor-resource-journal.ts#L291-L293 · code: src/enclave/host-executor-storage-records.ts#L172-L192 · test: src/enclave/host-executor-journal.test.ts#L553-L600
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

## Boundary: runtime

### RT-001 — Alternative container runtime rejects the AWF agent container configuration

- **Boundary:** runtime · **Status:** needs-evidence
- **Affects:** runner=self-hosted, runtime=gvisor|kata, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** OCI runtime create failed · unknown capability reported by the container runtime at start · unsupported mount reported by the container runtime at start · The agent container never starts while Squid is healthy
- **Discriminating conditions:** AWF explicitly selects an alternative OCI runtime, or the Docker daemon defaults to one; docker info alone does not prove a per-service selection · The failure happens at container create/start time, before any user command runs
- **Root cause:** unknown - alternative runtimes implement mounts, capabilities, and seccomp differently from runc; the specific unsupported feature must be identified from the runtime error before a fix is asserted.
- **Safe probe:** `docker info --format '{{.DefaultRuntime}} {{range $k,$v := .Runtimes}}{{$k}} {{end}}'` → Shows daemon runtime availability/default only. Compare the explicit containerRuntime setting and selected service runtime before attributing the error; a non-runc default alone is not proof.
- **Action:** Record the selected runtime, exact create/start error and runtime version, then consult docs/gvisor-integration.md and docs/compatibility.md. gVisor uses static service DNS and proxy-only egress rather than the iptables-init path; do not infer identical behavior for Kata or microVM backends. Collect evidence rather than disabling seccomp or capabilities.
- **Related:** A4
- **Provenance:** doc: gVisor integration (docs/gvisor-integration.md) · doc: Supported platforms (docs/compatibility.md) · code: Runtime detection (src/container-runtime.ts) · test: src/container-lifecycle-gvisor.test.ts · test: src/container-runtime.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-15

### RT-002 — Cloud Hypervisor enclave storage inherits shared mount propagation

- **Boundary:** runtime · **Status:** fixed
- **Affects:** runner=github-hosted, runtime=cloud-hypervisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** storage-mount-multiple during artifact-snapshot · storage-verification/invocation-state fails with storage-mount-propagation
- **Discriminating conditions:** Cloud Hypervisor host enclave storage is beneath a shared allocation parent or separate shared invocation destination · For the invocation case, sourceBeforeBind is private, destinationBeforeBind is shared, and invocationVerified is [1,1,1,0] while other verified roles are private · A generic storage-mount-propagation reason alone does not distinguish shared, missing or ambiguous entries
- **Root cause:** Nested binds in an overlapping shared allocation can propagate duplicate mounts. Independently, a private state source bound beneath a shared external destination inherits shared propagation; privatizing only the allocation does not privatize that destination bind.
- **Safe probe:** `jq '.enclaveStartup | {startupChecks, mountTopology, storagePropagation}' path/to/protected/awf-startup-error.json` → As the owning host operator, read only the bounded startup-error descriptor projection. One exact shared invocation entry distinguishes destination inheritance from missing or duplicate matches. Collected startup.json preserves the checklist but can omit topology/propagation; absence is unknown.
- **Action:** Use source containing both allocation-private and invocation-state-private fixes, with release-matched trusted artifacts. Current code verifies the journal, privatizes only the captured mount and rechecks exact identity/options. Never change host-wide propagation, choose a topmost duplicate, or relax cleanup. Fixed source does not prove a released version or guest acceptance.
- **Related:** RT-003
- **Provenance:** pull-request: Allocation propagation fix (https://github.com/github/gh-aw-firewall/pull/9530) · pull-request: Invocation destination fix and v0.28.44 evidence (https://github.com/github/gh-aw-firewall/pull/9536) · pull-request: Storage module extraction; preserves propagation and journal ordering (https://github.com/github/gh-aw-firewall/pull/12272) · code: Provider and preparation facade (src/cloud-hypervisor/trusted-enclave-storage.ts) · code: Allocation-private and captured invocation-private mounts (src/cloud-hypervisor/trusted-enclave-storage-mounts.ts) · code: Exact private propagation, mount options, capacity and device verification (src/cloud-hypervisor/trusted-enclave-storage-propagation.ts) · test: src/cloud-hypervisor/trusted-enclave-storage.test.ts · test: Mount journal ordering and failure-stop regressions (src/cloud-hypervisor/trusted-enclave-storage-mounts.test.ts) · test: Privileged Linux cases; not macOS acceptance (src/cloud-hypervisor/enclave-trusted-storage.integration.test.ts) · doc: docs/cloud-hypervisor-foundation.md#private-invocation-state-mount
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-15

### RT-003 — Shared enclave rootfs exceeds the host verification storage ceiling

- **Boundary:** runtime · **Status:** fixed
- **Affects:** runner=github-hosted, runtime=cloud-hypervisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** bounded-artifacts/rootfs-copy fails with ENOSPC · Cloud Hypervisor enclave stops before rootfs-digest and rootfs-attestation
- **Discriminating conditions:** The shared rootfs copy allocates more than the older 2 GiB host verification domain · The explicit rootfs-copy check reports ENOSPC; generic rsync failure or logical file size alone is insufficient
- **Root cause:** The shared toolchain rootfs required about 2.44 GiB of allocated copy storage, exceeding the previous 2 GiB host-only verification ceiling before digest or attestation could run.
- **Safe probe:** `jq '.diagnostic.enclaveStartup.startupChecks' path/to/protected/startup.json` → Find failed bounded-artifacts/rootfs-copy with ENOSPC and later not-attempted checks; read bounded-cleanup separately. EACCES, EIO or an absent copy check does not establish capacity exhaustion.
- **Action:** Use source with the 4 GiB host verification/image-staging ceiling and per-role temporary-copy release, keeping guest writable limits, immutable artifacts, digest/attestation checks and cleanup guards unchanged. Preserve startup and cleanup evidence even when verification fails; do not infer a fixed release tag.
- **Related:** RT-002
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/11239 · pull-request: Storage module extraction; preserves the host-only verification ceiling (https://github.com/github/gh-aw-firewall/pull/12272) · code: Provider facade re-exports the host verification storage profile (src/cloud-hypervisor/trusted-enclave-storage.ts) · code: 4 GiB host verification and separate image-staging allocations (src/cloud-hypervisor/trusted-enclave-storage-mounts.ts) · code: src/cloud-hypervisor/enclave-artifact-preflight.ts · test: Frozen profile re-export and host-cap mount regressions (src/cloud-hypervisor/trusted-enclave-storage-mounts.test.ts) · test: src/cloud-hypervisor/trusted-enclave-preflight.test.ts · test: src/cloud-hypervisor/host-enclave-executor.test.ts · doc: docs/cloud-hypervisor-foundation.md
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-15

### RT-004 — Cloud Hypervisor enclave transcript writer fails session-log preflight

- **Boundary:** runtime · **Status:** fixed
- **Affects:** runner=github-hosted, runtime=cloud-hypervisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** preflight-session-log permission-denied · session-log preflight fails before the enclave engine launches
- **Discriminating conditions:** A static public-only eligible Cloud Hypervisor invocation retains a protected operation-error for preflight-session-log · The legacy session-state ownership or virtio-fs mapping does not match the fixed trusted entrypoint writer identity
- **Root cause:** The trusted transcript writer previously encountered storage owned for a different identity, while virtio-fs squashed guest root into the non-root engine identity. Append-open preflight failed before any inference or engine exit.
- **Safe probe:** `jq '{primaryFailure: (.primaryFailure | {stage, status, operation, category, errno}), stages: [.stages[] | select(.operation == "preflight-session-log") | {stage, status, operation, category, errno}]}' path/to/protected/diagnostics.json` → Read only the protected projection's operation/category/errno fields for preflight-session-log. The protected diagnostics.json primaryFailure and stages remain useful when enclave-session.log is empty; missing projected evidence is not success and does not by itself prove a credential problem.
- **Action:** Use matching staging and guest code from the writer-identity fix: root-owned 0700 session-state, 0600 transcript, exact trusted transcript export and append-open validation. Engine children remain permanently non-root. Do not chmod arbitrary host paths, broaden exports or disable root squashing globally. Live VM/provider acceptance remains separate.
- **Related:** CI-003
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/11275 · code: src/cloud-hypervisor/enclave-invocation-staging.ts · code: containers/enclave/agent-entrypoint.py · code: guest/microvm-supervisor/runtime_linux.go · test: guest/microvm-supervisor/session_log_linux_test.go · test: src/enclave/invocation-staging.test.ts · doc: docs/cloud-hypervisor-foundation.md#public-fixture-enclave-debugging
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-15

### RT-005 — JVM HTTPS fails after the chroot CA overlay hides Adoptium or Debian JDK cacerts targets

- **Boundary:** runtime · **Status:** fixed
- **Affects:** runner=github-hosted, runtime=chroot, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** trustAnchors parameter must be non-empty · JDK cacerts symlink target is missing inside the agent chroot
- **Discriminating conditions:** The agent runs a JVM tool whose cacerts is a symlink into /etc/ssl/certs/<vendor>/cacerts (for example adoptium/cacerts from Temurin, or java/cacerts on Debian-family images) · The chroot CA overlay mounts /etc/ssl/certs over the host store, so the symlink target is hidden unless the trust staging copied that keystore
- **Root cause:** copy_system_ca_bundle() staged only /host/etc/ssl/certs/java/cacerts, so a JDK symlink into adoptium/cacerts (or another vendor directory) had no preserved target once the read-only overlay covered /etc/ssl/certs. Current main iterates /host/etc/ssl/certs/*/cacerts, copies symlink targets through the chroot with relative paths preserved, and skips a link whose target is not a regular file. The fix is on the default branch via #12066; release scope and live GitHub-hosted acceptance are not verified here.
- **Safe probe:** `docker exec awf-agent chroot /host /bin/sh -c 'ls -l /usr/lib/jvm/*/lib/security/cacerts; status=$?; ls -l /run/awf-lib/trust/certs/*/cacerts || status=$?; exit "$status"'` → Compare each JDK cacerts symlink target with the staged /run/awf-lib/trust/certs/<vendor>/cacerts files. A missing matching vendor store indicates the overlay gap. Listings alone do not prove that symlinks resolve, the files are readable, or the keystores contain trust anchors.
- **Action:** Use AWF source that includes the vendor-aware Java store preservation in containers/agent/lib/chroot-staging.sh copy_system_ca_bundle() (#12066; relocated from containers/agent/entrypoint.sh by #12521) and confirm the chroot-trust smoke fixture passes for both java and adoptium vendors. Do not widen the overlay, mount the host /tmp, or copy host keystores into a writable host path. If a JDK still reports empty trust anchors, collect the symlink target and the staged directory listing before asserting a cause, because a non-regular target is intentionally skipped.
- **Provenance:** pull-request: Preserve Adoptium Java trust stores in the CA overlay (https://github.com/github/gh-aw-firewall/pull/12066) · code: copy_system_ca_bundle() vendor-aware Java store staging (relocated by #12521) (containers/agent/lib/chroot-staging.sh) · test: Java and Adoptium fixture cases (tests/entrypoint-phase-functions.test.sh) · test: Adoptium keystore preservation smoke (scripts/security/chroot-trust-smoke.sh) · doc: Java keystore preservation in the CA overlay (docs/troubleshooting.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-15

### RT-006 — ARC DinD agent startup aborts on an inherited NODE_EXTRA_CA_CERTS path absent from the chroot

- **Boundary:** runtime · **Status:** fixed
- **Affects:** runner=arc-dind, runtime=chroot, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** AWF trust policy: missing CA input · `[entrypoint][WARN] NODE_EXTRA_CA_CERTS=<path>` is not visible in the agent chroot
- **Discriminating conditions:** The agent runs on an ARC or DinD runner where NODE_EXTRA_CA_CERTS is inherited from the runner and references a file that exists only on the runner filesystem · AWF_CA_CHROOT is unset and AWF_SSL_BUMP_ENABLED is not true, so the extra path is the only candidate for the optional extra CA input · Distinguish from an ssl-bump run: with AWF_SSL_BUMP_ENABLED=true an unstaged AWF CA fails closed with 'refusing to start ssl-bump without AWF trust' instead of skipping
- **Root cause:** The CA resolver previously fell back to the raw NODE_EXTRA_CA_CERTS path when it was absent under /host, passing a nonexistent input to the trust filter, which aborted startup with 'missing CA input'. Current source resolves a relative path against the chroot workdir, requires the candidate to resolve under /host, and skips an absent optional extra with a warning. Mandatory AWF CA trust is still staged and required.
- **Safe probe:** `docker exec awf-agent sh -c 'if [ "${AWF_SSL_BUMP_ENABLED:-}" = true ]; then echo ssl-bump-enabled-check-startup-logs; elif [ -z "${NODE_EXTRA_CA_CERTS:-}" ]; then echo extra-CA-unset; else workdir=${AWF_WORKDIR:-${HOME:-/}}; case "$workdir" in /host*) workdir=${workdir#/host}; workdir=${workdir:-/};; esac; case "$NODE_EXTRA_CA_CERTS" in /*) candidate=/host$NODE_EXTRA_CA_CERTS;; *) (cd "/host$workdir" 2>/dev/null) || workdir=/; candidate=$(realpath -e -- "/host$workdir/$NODE_EXTRA_CA_CERTS" 2>/dev/null) || candidate=; case "$candidate" in /host/*) ;; *) candidate=;; esac;; esac; if [ -f "$candidate" ]; then echo extra-CA-present; else echo extra-CA-not-visible; fi; fi'` → Run against a retained container with the affected configuration. The probe checks the container's initial environment and reproduces the optional resolver's workdir fallback and relative-path containment check, without printing paths or certificate contents. It does not reconstruct entrypoint environment changes or pre-start filesystem state; trust overlays may also change visibility after startup. For ssl-bump, inspect startup logs instead. A missing optional extra on fixed source is skipped with a warning; this probe alone cannot establish the cause of an abort.
- **Action:** Use source containing the #12189 copy_system_ca_bundle resolver (see containers/agent/lib/chroot-staging.sh). If the bundle is genuinely required for private trust, stage and mount it into the chroot rather than relaxing the filter; do not disable CA verification or distrust-policy checks. If the abort persists on current source, collect the NODE_EXTRA_CA_CERTS form (absolute or relative), CHROOT_WORKDIR, and whether AWF_CA_CHROOT or AWF_SSL_BUMP_ENABLED is set before asserting a cause.
- **Related:** RT-005, A1
- **Provenance:** pull-request: Fix ARC DinD startup failures from unresolved extra CA paths (https://github.com/github/gh-aw-firewall/pull/12189) · issue: ARC DinD: NODE_EXTRA_CA_CERTS not visible to the agent container aborts startup (https://github.com/github/gh-aw-firewall/issues/12185) · code: copy_system_ca_bundle() optional extra CA resolution (containers/agent/lib/chroot-staging.sh) · code: Fail-closed trust filter for absent mandatory inputs (containers/agent/trust/filter-ca-store.sh) · test: Optional runner-only extra CA warning and mandatory AWF CA cases (tests/entrypoint-phase-functions.test.sh) · doc: ARC/DinD corporate CA staging (docs/arc-dind.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-15

### RT-007 — Host TMPDIR is filtered when forwarding the environment into the sandbox

- **Boundary:** runtime · **Status:** workaround
- **Affects:** runner=arc-dind, runtime=chroot, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** EACCES while a tool writes temporary or session state · Host TMPDIR is not forwarded by --env-all · the sandbox uses private temporary storage
- **Discriminating conditions:** The host TMPDIR is non-empty and not /tmp, --env-all is enabled, and TMPDIR is neither explicitly set in the sandbox nor excluded with --exclude-env TMPDIR · The warning indicates normal filtering, not an EACCES failure · For an actual EACCES, identify the failing path and how the tool derived it before attributing the error to an inaccessible host-derived path; distinguish permission problems under the /tmp/gh-aw handoff
- **Root cause:** AWF deliberately filters an inherited host TMPDIR because that path may not exist or be writable in the sandbox's private filesystem. The agent defaults TMPDIR to /tmp unless explicitly overridden. The #12227 change adds a warning about this existing behavior without logging the value; the warning alone does not establish that a tool used the host path or that any EACCES occurred.
- **Safe probe:** `sh -c 'if [ "${TMPDIR:-/tmp}" = /tmp ]; then echo TMPDIR-default; else echo TMPDIR-override; fi; if [ -d "${TMPDIR:-/tmp}" ] && [ -w "${TMPDIR:-/tmp}" ]; then echo writable; else echo not-writable; fi'` → Run this command inside AWF in place of the affected command, with the same configuration, workdir and agent identity; do not run it via docker exec. The effective TMPDIR should be /tmp or an explicit sandbox-writable override. This read-only check does not prove a later write will succeed or identify a tool's failing path. Compare the observed EACCES path and derivation separately; the warning alone is not evidence of its cause.
- **Action:** No action is needed for the filtering warning alone. For a confirmed temporary-path failure, inspect the reported path and its derivation, and verify permissions on that path in the agent context. Keep the sandbox default private /tmp, or set an explicit sandbox-writable TMPDIR with --env TMPDIR=<sandbox-writable-path> or an env file. Do not forward the host TMPDIR or mount the host /tmp to satisfy the tool.
- **Related:** A29, RT-006
- **Provenance:** pull-request: Warn when --env-all discards host TMPDIR (https://github.com/github/gh-aw-firewall/pull/12227) · pull-request: Cover ARC/DinD Copilot path isolation with private TMPDIR (https://github.com/github/gh-aw-firewall/pull/12210) · code: Host TMPDIR discard warning and /tmp default (src/services/agent-environment/environment-builder.ts) · test: Host TMPDIR warning-condition cases (src/services/agent-environment/environment-builder.test.ts) · test: ARC/DinD handoff-path TMPDIR regression (src/compose-generator-arc-dind.test.ts) · doc: Temporary directory environment behavior (docs/environment.md) · doc: ARC/DinD runner guidance (docs/arc-dind.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-15

### RT-008 — Private host socket isolation fails closed on unsupported runtime topology

- **Boundary:** runtime · **Status:** unresolved
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Private host socket isolation could not be established: requires privileged host inspection with local Linux Docker/runc · Private host socket isolation could not be established: host access could expose Docker control endpoints · Private host socket isolation could not be established: agent image does not support the pre-PATH chroot gate · Private host socket isolation was not established; agent not started. · The agent container never runs its command while --private-host-socket-dir is set
- **Discriminating conditions:** At least one --private-host-socket-dir or filesystem.privateHostSocketDirs entry is configured · The run uses a non-root host process, a non-Linux host, a non-runc containerRuntime, --enable-dind, ARC/DinD, --enable-host-access, legacy security, a non-trivial --docker-host-path-prefix, a chroot binaries sysroot, or a custom mount that replaces trusted bootstrap paths · The failure occurs before the agent command gate is released, so no user command has run · The configured directory must be an existing trusted private directory on ext4, XFS or tmpfs; a directory on an unsupported filesystem or overlay backing fails the topology check instead of being mounted
- **Root cause:** Intentional fail-closed design (PR #12181). Same-UID agents can reach credential-bearing host sockets through read-only shares, so the feature verifies the complete generated and actual mount topology and rechecks it after setup. Alternate runtimes, split-filesystem Docker, host-path translation and unverifiable topologies are rejected rather than partially isolated. The error is expected for those topologies; it is not a fault in the socket directory itself. Whether a specific unsupported topology should gain support is an open product decision, not a defect.
- **Safe probe:** `sh -c 'id -u; test "$(uname -s)" = Linux && echo linux-host || echo non-linux-host; cat /proc/self/mountinfo >/dev/null && echo mountinfo-readable'` → Expect uid 0, linux-host and mountinfo-readable for the supported topology. A different result identifies an unmet prerequisite checked by this probe; passing does not establish that the topology is supported. Read-only; this does not start a container, exchange credentials, or prove the socket directory is safe. Compare the failing reason string with the fail-closed list in docs/mount-policy.md before attributing it to a defect.
- **Action:** Match the failure reason to the fail-closed list in docs/mount-policy.md. Keep the private socket directory declaration and use a supported local Linux Docker/runc topology with root host inspection. Confirm the socket directory is an existing absolute private directory on ext4, XFS or tmpfs and does not overlap another mount. Removing the declaration disables AWF's isolation checks; do not remove it to bypass the gate, widen mounts, enable host access, or chmod or bind host socket paths to satisfy the check.
- **Related:** RT-001, RT-006
- **Provenance:** pull-request: fix: isolate trusted host socket directories (https://github.com/github/gh-aw-firewall/pull/12181) · issue: Guarantee isolation of host socket directories (https://github.com/github/gh-aw-firewall/issues/12180) · doc: Private host socket isolation: supported and fail-closed topologies (docs/mount-policy.md) · doc: filesystem.privateHostSocketDirs (docs/awf-config-spec.md) · code: Startup gates and topology checks (src/private-host-sockets.ts) · code: Bootstrap and command gate scripts (fail-closed 'not established' exit; split by #12400/#12468) (src/private-host-socket-gate.ts) · code: Shared control directory and bootstrap environment constants (extracted by #12905) (src/private-host-socket-gate-constants.ts) · code: Runtime and topology fail-closed assertions (src/private-host-socket-runtime-assertions.ts) · test: Path and topology cases (src/private-host-sockets.test.ts) · test: Live same-UID socket checks (tests/integration/private-host-sockets.test.ts)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-15

### RT-009 — Root-owned ~/.gradle blocks the Gradle wrapper lock on fresh agent homes

- **Boundary:** runtime · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Gradle wrapper cannot create its lock file under ~/.gradle/wrapper/dists · ./gradlew --version fails before downloading the Gradle distribution
- **Discriminating conditions:** AWF proxy configuration is enabled so the entrypoint seeds ~/.gradle/gradle.properties for the agent · The agent home is fresh and has no cached Gradle distribution, so the entrypoint is the component that creates ~/.gradle · A pre-fix AWF release (for example the v0.29.21 entrypoint) created ~/.gradle as root:root 0755 while chowning only gradle.properties
- **Root cause:** configure_jvm_proxy() created ${JVM_HOME_PREFIX}/.gradle as root and changed ownership only of gradle.properties, leaving the directory root-owned so awfuser could not create wrapper lock files. The fix chowns the directory to awfuser only when this call created it (mkdir succeeded), then leaves existing directory ownership, permissions and an existing gradle.properties unchanged. The same rule applies in chroot and non-chroot modes. Source is on the default branch via #12469; release scope and live GitHub-hosted acceptance are not verified here.
- **Safe probe:** `sh -c 'd="${HOME:-/}/.gradle"; ls -ld "$d" 2>/dev/null || echo gradle-dir-absent; if [ -w "$d" ] 2>/dev/null; then echo gradle-dir-writable; else echo gradle-dir-not-writable; fi'` → Run inside the AWF agent in place of ./gradlew --version, with the same workdir and agent identity. On fixed source the directory is owned by awfuser (or left as it was when it already existed) and is writable. A root-owned, non-writable ~/.gradle created by AWF indicates a pre-fix entrypoint. This read-only check does not prove a wrapper download succeeds.
- **Action:** Use AWF source that includes the configure_jvm_proxy() ownership change for newly created ~/.gradle (see containers/agent/lib/agent-config.sh and tests/entrypoint-phase-functions.test.sh). Do not chown or chmod an existing ~/.gradle, overwrite an existing gradle.properties, or mount the host home to satisfy the wrapper. If the wrapper still cannot write on current source, collect the directory listing and the owner of the parent home before asserting a cause.
- **Related:** RT-005
- **Provenance:** pull-request: Make newly created Gradle directories writable by the agent (https://github.com/github/gh-aw-firewall/pull/12469) · issue: AWF creates a root-owned .gradle directory that the agent can't write to (https://github.com/github/gh-aw-firewall/issues/12415) · code: configure_jvm_proxy() Gradle directory ownership for newly created ~/.gradle (containers/agent/lib/agent-config.sh) · test: configure_jvm_proxy() owns only new Gradle paths (fresh, existing-dir, existing-config; chroot on and off) (tests/entrypoint-phase-functions.test.sh)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-15

### RT-010 — pnpm from pnpm/action-setup is not visible inside the Compose agent sandbox

- **Boundary:** runtime · **Status:** workaround
- **Affects:** runner=any, runtime=docker|gvisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** pnpm: command not found inside the agent after pnpm/action-setup ran in pre-agent steps · corepack pnpm fails to download pnpm through the sandbox proxy
- **Discriminating conditions:** pnpm/action-setup uses its default install directory (~/setup-pnpm) rather than a runner tool-cache destination · The agent runs in a Docker or gVisor Compose sandbox with the selective home-directory mount policy, so ~/setup-pnpm is not mounted even when its bin directory is on PATH
- **Root cause:** pnpm/action-setup installs to ~/setup-pnpm by default, a directory the Compose selective home mount policy does not expose. A $GITHUB_PATH entry is recovered on the sandbox PATH, but the target does not exist inside the sandbox. Installing into the runner tool cache's pnpm subdirectory ($RUNNER_TOOL_CACHE/pnpm) places the install under the RUNNER_TOOL_CACHE directory that AWF already mounts read-only at the same absolute path. The original corepack EAI_AGAIN cause remains unverified; a DNS or proxy failure does not by itself establish an explicit registry policy denial, and no allowlist change is recommended by this record.
- **Safe probe:** `sh -c 'p=$(command -v pnpm 2>/dev/null) || p=; if [ -n "$p" ]; then echo pnpm-on-path; case "$p" in */setup-pnpm/*) echo pnpm-from-home-setup-dir;; *) echo pnpm-from-other-path;; esac; else echo pnpm-not-on-path; fi; if [ -d "${RUNNER_TOOL_CACHE:-/__no_tool_cache__}" ]; then echo tool-cache-visible; else echo tool-cache-not-visible; fi'` → Run inside AWF in place of the failing command, with the same configuration. Workaround-confirming output is pnpm-on-path with pnpm-from-other-path and tool-cache-visible after the dest change. pnpm-from-home-setup-dir or pnpm-not-on-path indicates the default install location is still in use. This read-only check does not prove that a later pnpm invocation succeeds or that the corepack download path works.
- **Action:** Document and use the workaround in the existing pnpm/action-setup step: set with.dest using the runner.tool_cache expression context with /pnpm appended (see docs/troubleshooting.md for the exact YAML), and keep the action pin and other inputs. Do not install or update pnpm inside the read-only tool cache from the agent, and do not mount the host home or ~/setup-pnpm to satisfy the lookup. Do not relax the registry allowlist for corepack without separate evidence that a policy denial, rather than a DNS or proxy failure, is the cause.
- **Related:** RT-007
- **Provenance:** pull-request: Document pnpm tool-cache setup and cover sandbox visibility (https://github.com/github/gh-aw-firewall/pull/12463) · issue: [awf] agent sandbox: pnpm from pnpm/action-setup not visible to agent (https://github.com/github/gh-aw-firewall/issues/12441) · doc: pnpm / Corepack issues: pnpm/action-setup tool-cache workaround (docs/troubleshooting.md) · test: pnpm in the tool cache is exposed without exposing ~/setup-pnpm (src/services/agent-volumes-toolchain.test.ts)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-15

### RT-011 — Chromium Crashpad fails when the agent config home is read-only

- **Boundary:** runtime · **Status:** fixed
- **Affects:** runner=github-hosted, runtime=chroot|docker|gvisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Playwright or Chromium exits during startup before a page loads, with a Crashpad or database initialization error · Chromium cannot create its default config database even though a temporary --user-data-dir was supplied
- **Discriminating conditions:** The agent runs a Chromium-based browser (for example Playwright) inside the Compose Docker, chroot or gVisor runtime · Host-executable protection makes the covering home .config bind read-only, so the default Chromium config root under it is not writable · Chromium's Crashpad uses the default config root even when a temporary user-data-dir is passed, so the per-run profile does not avoid the failure
- **Root cause:** Chromium resolves its config root from the home-relative default, which sits under a home .config bind that executable protection can make read-only. The fix initializes CHROME_CONFIG_HOME after privilege drop in the command's filesystem view: it uses a unique mode-0700 directory under sandbox-private /tmp unless an explicit absolute override is supplied, and rejects an unusable override with an actionable diagnostic. XDG_CONFIG_HOME and executable protection are left unchanged. The fix is on the default branch via #12717; release scope and hosted browser acceptance are not verified here.
- **Safe probe:** `sh -c 'case "${CHROME_CONFIG_HOME:-}" in "") echo chrome-config-home-missing; exit 1 ;; /*) ;; *) echo chrome-config-home-not-absolute; exit 1 ;; esac; if [ ! -d "$CHROME_CONFIG_HOME" ] || [ ! -w "$CHROME_CONFIG_HOME" ] || [ ! -x "$CHROME_CONFIG_HOME" ]; then echo chrome-config-home-not-writable-directory; exit 1; fi; echo chrome-config-home-ready'` → Run this as the agent command or within its shell, after entrypoint initialization and privilege drop; a fresh docker exec does not inherit the command's initialized environment or necessarily its filesystem and identity. On fixed source the entrypoint supplies an absolute, writable directory when unset. Missing, relative, non-directory or inaccessible paths return nonzero. If startup fails before the probe runs, inspect the entrypoint diagnostic. This read-only permissions check cannot guarantee a write will succeed (for example, on a full filesystem) or prove Crashpad succeeds; confirm browser startup separately. It does not print credentials or inspect host Chrome state.
- **Action:** Use source containing configure_chromium_config() in containers/agent/lib/agent-config.sh, invoked after privilege drop in chroot-env.sh and execution.sh. Set CHROME_CONFIG_HOME to an absolute, sandbox-writable directory (for example --env CHROME_CONFIG_HOME=/tmp/browser-config) when browser state must persist for a run, or leave it unset to use the private default. Do not chmod or chown the host .config tree, do not widen executable protection to make .config writable, and do not map the host /tmp into the sandbox. If the failure persists on fixed source, collect the Chromium startup error and the CHROME_CONFIG_HOME value before asserting a cause.
- **Related:** RT-007, RT-009, RT-016, RT-017
- **Provenance:** pull-request: Give Chromium private writable config without weakening executable protection (https://github.com/github/gh-aw-firewall/pull/12717) · code: configure_chromium_config() post-privilege-drop initialization (containers/agent/lib/agent-config.sh) · code: Emits configure_chromium_config after chroot identity overrides (containers/agent/lib/chroot-env.sh) · code: Runs configure_chromium_config before the non-chroot user command (containers/agent/lib/execution.sh) · test: Private default, override preservation, relative and file rejection, write check and ordering (src/agent-chromium-config.test.ts) · test: Chromium against a read-only narrowed .config bind (integration; needs Docker) (tests/integration/chroot-browser.test.ts) · doc: CHROME_CONFIG_HOME precedence, storage lifetime and override failures (docs/environment.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-11

### RT-012 — Claude apiKeyHelper exits 127 in chroot when the config keeps a host-only helper path

- **Boundary:** runtime · **Status:** needs-evidence
- **Affects:** runner=self-hosted, runtime=chroot, provider=anthropic, auth=api-key-helper
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Claude Code fails with 'apiKeyHelper failed: exited 127' and '/bin/sh: ... get-claude-key.sh: No such file or directory' inside chroot mode · The entrypoint reports the helper copied to /run/awf-lib, yet Claude's config still references /usr/local/bin/get-claude-key.sh
- **Discriminating conditions:** The agent runs Claude Code (--engine claude or an equivalent Claude API key helper) with chroot mode enabled · CLAUDE_CODE_API_KEY_HELPER names a host-only path that is shadowed by the chroot's host /usr bind · The host runner UID differs from the container user, so the config is written before the privilege drop and the old post-copy rewrite could fail silently
- **Root cause:** The helper was copied to /run/awf-lib and config files were written before the privilege drop, but the path rewrite that pointed Claude's config at the chroot-visible copy ran after the drop and discarded its errors, so the config kept the host-only path that the chroot cannot resolve. The fix on the default branch (#12879) stages the helper before configure_claude_api_key writes either config file and keeps the rewritten path, with a warning when staging fails. The source is verified in copy_claude_key_helper() in containers/agent/lib/chroot-staging.sh and in its regression cases in tests/entrypoint-phase-functions.test.sh. Hosted or self-hosted acceptance and release scope are not verified here, so the status stays needs-evidence until a run confirms the helper resolves inside the chroot.
- **Safe probe:** `sh -c 'test -x /run/awf-lib/get-claude-key.sh && echo helper-staged-in-chroot || echo helper-not-staged'` → Run as the agent command after entrypoint initialization and privilege drop, inside the chroot. helper-staged-in-chroot means the staged helper is executable at its chroot-visible path. helper-not-staged means the entrypoint did not stage it, so check the entrypoint warning from copy_claude_key_helper(). The probe reads only file metadata: it never opens ~/.claude.json or any credential file, prints no helper output, and exchanges no token.
- **Action:** Use AWF source that includes copy_claude_key_helper() in containers/agent/lib/chroot-staging.sh (#12879), invoked before configure_claude_api_key in containers/agent/entrypoint.sh. If the failure persists on fixed source, collect the entrypoint line that reports whether the helper was staged and the exit message, and confirm the helper path in the Claude config is the /run/awf-lib path. Do not widen mounts, expose the host /usr to the agent, or hard-code a credential into a config file to work around the path.
- **Related:** RT-006
- **Provenance:** pull-request: Fix Claude API key helper path in chroot (https://github.com/github/gh-aw-firewall/pull/12879) · issue: apiKeyHelper path not rewritten to /run/awf-lib/get-claude-key.sh on UID 1000 self-hosted runners (closed by #12879) (https://github.com/github/gh-aw-firewall/issues/12654) · code: copy_claude_key_helper() stages the helper before Claude config is written (containers/agent/lib/chroot-staging.sh) · code: Calls copy_claude_key_helper before configure_claude_api_key in chroot mode (containers/agent/entrypoint.sh) · code: configure_claude_api_key() writes apiKeyHelper into ~/.claude.json and settings.json (containers/agent/lib/agent-config.sh) · test: Fresh and existing config cases, staging failure warning, and call ordering for copy_claude_key_helper (tests/entrypoint-phase-functions.test.sh)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-12

### RT-013 — Self-hosted Cloud Hypervisor run stops at host preflight instead of falling back to Docker

- **Boundary:** runtime · **Status:** needs-evidence
- **Affects:** runner=self-hosted, runtime=cloud-hypervisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** --cloud-hypervisor-self-hosted requires a self-hosted GitHub Actions runner · Self-hosted Cloud Hypervisor requires Ubuntu 24.04 · Self-hosted Cloud Hypervisor requires cgroup v2 CPU, memory, and PID controllers · Self-hosted Cloud Hypervisor requires enabled Landlock · Self-hosted Cloud Hypervisor requires a rootful Docker Engine without userns-remap and with valid security options · Self-hosted Cloud Hypervisor requires an operator UID and GID that are not remapped · Self-hosted Cloud Hypervisor requires a local Docker Unix socket without DOCKER_CONTEXT · Self-hosted microVM runtimes do not support a split runner/Docker filesystem · Self-hosted microVM runtimes could not verify the shared runner/Docker filesystem · Self-hosted Cloud Hypervisor requires a Cloud Hypervisor primary agent without enclaves · Self-hosted Cloud Hypervisor requires attested release artifacts · /dev/kvm must be a character device · /dev/net/tun must be a character device
- **Discriminating conditions:** GITHUB_ACTIONS=true and RUNNER_ENVIRONMENT=self-hosted, or --cloud-hypervisor-self-hosted / cloudHypervisor.selfHosted is set, with --container-runtime cloud-hypervisor · The failure is reported before any infrastructure or agent command starts, and no Docker fallback warning is logged · Possible causes include enabled enclaves, allowed development unattested artifacts, rootless or userns-remapped Docker, a set DOCKER_CONTEXT, or a split runner/Docker filesystem or configured --docker-host-path-prefix
- **Root cause:** Intentional fail-closed design (#13064; shared with NVX by #13094). On a self-hosted Actions runner the self-hosted profile is selected automatically (applyDetectedSelfHostedCloudHypervisorProfile) and, unlike the GitHub-hosted profile, the unsupported-host error is not converted into a Docker fallback in runtime-preflight.ts. The profile requires an Ubuntu 24.04 x86_64 runner, a character-device /dev/kvm and /dev/net/tun the AWF process can open, cgroup v2 CPU/memory/PID controllers with a writable subtree_control, enabled Landlock, a rootful local Docker Engine without userns-remap, a non-remapped operator UID/GID, attested release artifacts, a primary agent without enclaves, and no split runner/Docker filesystem. Which specific requirement a given host misses is identified by the single failing message; the failing reason is the signal, not a defect. Source and unit tests on the default branch verify the gates, but live acceptance on a self-hosted runner, shipped release scope and the guest compatibility pin are not verified here, and docs/cloud-hypervisor-runner-guide.md still treats the profile as unqualified until its acceptance checks pass on the target runner image.
- **Safe probe:** `sh -c 'test "${RUNNER_ENVIRONMENT:-}" = self-hosted && echo self-hosted-runner || echo not-self-hosted; test -c /dev/kvm && echo kvm-char-device || echo no-kvm; test -c /dev/net/tun && echo tun-char-device || echo no-tun; if fs=$(stat -fc %T /sys/fs/cgroup); then test "$fs" = cgroup2fs && echo cgroup2 || echo not-cgroup2; else echo cgroup-check-failed; fi; if lsms=$(sudo -n cat /sys/kernel/security/lsm); then case ",$lsms," in *,landlock,*) echo landlock ;; *) echo no-landlock ;; esac; else echo landlock-check-failed; fi'` → Run in the Actions job on the failing runner before AWF, with the same non-interactive sudo privileges used to run AWF. Expect self-hosted-runner, kvm-char-device, tun-char-device, cgroup2 and landlock. A failed check means the probe could not determine the prerequisite, not that it is absent; investigate the command error and permissions. Passing does not establish that every gate passes, KVM can be opened read/write, or that a microVM ran. Read-only: it reads one named variable, file metadata and the kernel LSM list, and does not dump the environment, start a VM or container, exchange credentials or read any credential file. Compare the exact failing message with the Minimum requirements table in docs/cloud-hypervisor-runner-guide.md before attributing it to a defect.
- **Action:** Match the exact failing message to the Minimum requirements table in docs/cloud-hypervisor-runner-guide.md and fix the runner, not the gate: use a dedicated Ubuntu 24.04 x86_64 self-hosted runner with usable KVM, /dev/net/tun, cgroup v2 controllers, Landlock and rootful local Docker without userns-remap, and attested release artifacts, without enclaves or ARC/DinD. Treat a job that succeeds as proof of a microVM only when the self-hosted detection log line, the guest smoke output and the Cloud Hypervisor ready stage are present and no Docker fallback warning appears. Do not spoof RUNNER_ENVIRONMENT, use unattested artifacts, drop the self-hosted profile to get a Docker fallback, or loosen the host checks to bypass a failure. Route ARC/DinD or remote Docker topology to the runner boundary instead.
- **Related:** RT-001, RT-008, D17
- **Provenance:** pull-request: Add opt-in Cloud Hypervisor support for self-hosted runners (https://github.com/github/gh-aw-firewall/pull/13064) · pull-request: Support self-hosted runners equally for NVX and Cloud Hypervisor (shared host profile; no Docker fallback) (https://github.com/github/gh-aw-firewall/pull/13094) · code: Self-hosted host checks, rootful Docker security options and local Docker socket resolution (src/microvm/self-hosted-runner.ts) · code: Split-filesystem and inconclusive shared-filesystem probe rejection on the self-hosted profile (src/commands/main-action/docker-host-setup.ts) · test: Self-hosted split and inconclusive filesystem probe cases (src/commands/main-action/startup-phases.test.ts) · code: Automatic self-hosted profile selection and primary-agent, attestation and Docker host gates (src/cloud-hypervisor/runtime-validation.ts) · code: assertSelfHostedRunnerEligibility() runner gate (src/cloud-hypervisor/host-eligibility.ts) · code: Self-hosted host policy, Landlock and Docker infrastructure preflight (src/cloud-hypervisor/preflight-host-policy.ts) · code: Docker fallback is skipped when the self-hosted profile is active (src/commands/main-action/runtime-preflight.ts) · test: Self-hosted attestation, device, capability, Docker security option and identity cases (src/cloud-hypervisor/preflight-self-hosted.test.ts) · test: Self-hosted runner eligibility cases (src/cloud-hypervisor/host-eligibility.test.ts) · test: Self-hosted gate and enclave/unattested rejection cases (src/cloud-hypervisor/runtime-validation.test.ts) · doc: Runner requirements, setup checklist and acceptance evidence (docs/cloud-hypervisor-runner-guide.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-15

### RT-014 — Cloud Hypervisor server or browser VM startup failure crashes AWF with an unhandled vsock stream error

- **Boundary:** runtime · **Status:** fixed
- **Affects:** runner=any, runtime=cloud-hypervisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Node prints 'Unhandled error event' with 'Error: Server vsock transport failed' right after 'Starting HTTP server enclave...' · AWF exits abruptly during Cloud Hypervisor server enclave startup and the original startup or healthcheck error is not reported · Browser VM startup cleanup failed
- **Discriminating conditions:** enclaves[].server.runtime is cloud-hypervisor and the server VM fails to start or fails its initial healthcheck · Error cleanup in startServerVm sends the SHUTDOWN request over the vsock while the vsock socket is absent or already closed · Before the fix the connectServerVsock stream emitted an error event that no listener handled, because shutdown awaited only the settled promise · The paired Cloud Hypervisor browser VM (enclaves[].server.browser) boots through the same shared startup and stop path, so a failed browser VM start exercises the same cleanup; its cleanup log prefix is 'Browser VM' instead of 'Server VM'
- **Root cause:** shutdownServerVsock in the server enclave stop path awaits settled without an error listener on the Duplex returned by connectServerVsock. When the vsock socket is missing, the socket error handler destroys the stream with an error, which Node emits as an unhandled error event and terminates the process before VMM and artifact cleanup finish, hiding the original startup failure. The fix registers a no-op error listener inside connectServerVsock so transport failures are observable only through settled, and startServerVm rethrows the original startup error while logging any cleanup failure that escapes stop. Shutdown failures themselves are suppressed in favor of the VMM shutdown fallback. The same guarded stop and cleanup now live in the shared startIsolatedEnclaveVm() used by both startServerVm() and startBrowserVm() (#13447), so the browser VM inherits the listener and cleanup behaviour through that shared code; no browser-specific test asserts it, and the startup cleanup log reads 'Browser VM startup cleanup failed' for that VM. The fix is on the default branch via #13264; the first release containing it is not verified here, and the underlying reason a given server VM failed to start is a separate cause.
- **Safe probe:** `grep -nE "Unhandled 'error' event|Server vsock transport failed|(Server|Browser) VM startup cleanup failed" path/to/awf-stderr.log` → Run against the saved AWF stderr or step log of the failing job. On affected source, 'Unhandled error event' with 'Server vsock transport failed' and a process exit with no further cleanup output indicates this finding. On fixed source the startup or healthcheck error is the reported failure. 'Server VM startup cleanup failed' or 'Browser VM startup cleanup failed' appears only if a cleanup failure escapes stop; a secondary vsock shutdown failure alone is suppressed. Finding this text identifies only the masking defect, not why the server VM failed to start; investigate the first reported startup or healthcheck error separately. Read-only: it searches one log file for four fixed strings and does not start a VM, dump the environment or read credentials.
- **Action:** Use source containing the connectServerVsock error listener in src/enclave/server-vsock.ts and the guarded cleanup in src/enclave/server-cloud-hypervisor.ts (shared by the server and browser VMs). After upgrading, diagnose the first startup or healthcheck error that is now reported, using the Cloud Hypervisor preview configuration, guest artifacts matching the VM being started (awf.server=1 for the server VM, awf.browser=1 for the browser VM) and the host requirements in docs/cloud-hypervisor-foundation.md. Do not skip the shutdown step, add network access to the server enclave, or relax its isolation to avoid the failure. If the crash persists on fixed source, collect the redacted stack frames and the startup log before asserting a cause.
- **Related:** RT-002, RT-004, RT-013
- **Provenance:** issue: Unhandled error event in Cloud Hypervisor server enclave vsock masks startup and healthcheck error (https://github.com/github/gh-aw-firewall/issues/13263) · pull-request: Prevent vsock shutdown errors from masking Cloud Hypervisor enclave startup failures (https://github.com/github/gh-aw-firewall/pull/13264) · pull-request: Run digest-pinned OCI server enclaves in networkless Cloud Hypervisor microVMs (https://github.com/github/gh-aw-firewall/pull/13175) · code: connectServerVsock registers a no-op error listener; transport failures surface through settled (src/enclave/server-vsock.ts) · code: shutdownServerVsock and startIsolatedEnclaveVm cleanup (shared by startServerVm and startBrowserVm) that logs an escaping cleanup failure and rethrows the original error (src/enclave/server-cloud-hypervisor.ts) · pull-request: Add Cloud Hypervisor browser enclave runtime; refactored startServerVm into the shared startIsolatedEnclaveVm and added startBrowserVm (https://github.com/github/gh-aw-firewall/pull/13447) · test: Missing shutdown socket reports through settled alone without crashing (src/enclave/server-vsock.test.ts) · doc: Cloud Hypervisor preview prerequisites (docs/cloud-hypervisor-foundation.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-17

### RT-015 — Enclave backend differs from the primary sandbox backend; a default HTTP server enclave rejects a Docker primary

- **Boundary:** runtime · **Status:** workaround
- **Affects:** runner=any, runtime=docker|gvisor|sbx|cloud-hypervisor|nvx, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Enclave server backend "cloud-hypervisor" differs from primary backend "docker"; one sandbox backend is required per run; no runtime fallback · Enclave <kind> backend "<runtime>" differs from primary backend "<backend>"; one sandbox backend is required per run; no runtime fallback · Cloud Hypervisor primary-agent execution with enclaves is reserved until the real end-to-end isolation acceptance completes; no runtime fallback is permitted
- **Discriminating conditions:** At least one enclave is enabled and its resolved runtime is a different sandbox backend from the primary (docker/runc, gvisor/runsc, sbx, cloud-hypervisor or nvx) · An enclaves[].server entry omits runtime, which defaults to cloud-hypervisor, while the primary is the default Docker backend · Outside the trusted script, agent, conformance and daily regression workflow exceptions, a Cloud Hypervisor primary with enclaves is rejected by the reserved gate unless a Cloud Hypervisor server is enabled, its browser is absent or uses Cloud Hypervisor, and both script and agent executors are disabled · The failure is reported during configuration or backend selection, before any enclave or primary infrastructure starts, and no runtime substitution is attempted
- **Root cause:** Intentional fail-closed design: validateRunSandboxBackend() in src/enclave/run-backend.ts requires every enabled executor, server, browser and testcontainers enclave to use the same sandbox backend as the primary, and never substitutes a runtime. Docker/runc and gVisor/runsc are separate backends. A server enclave without an explicit runtime defaults to cloud-hypervisor (normalizeServer in src/parsers/enclave-parser.ts), so pairing it with the default Docker primary is rejected. The merge of #13207 lifted the reserved-until-acceptance gate for a Cloud Hypervisor primary with a standalone Cloud Hypervisor HTTP server, including a Cloud Hypervisor browser, via isStandaloneCloudHypervisorServer. Outside the trusted script, agent, conformance and daily regression workflow exceptions, other Cloud Hypervisor primary enclave topologies remain reserved; mixed backends are rejected independently, including for trusted workflows. The static Docker-primary VM-agent exception was removed. Source and unit tests on the default branch verify the gates. Live two-VM isolation acceptance on the hosted KVM workflow, released version scope and the live behaviour of every topology are not verified here.
- **Safe probe:** `grep -nE "one sandbox backend is required per run|primary-agent execution with enclaves is reserved" path/to/awf-stderr.log` → Run against the saved AWF stderr or step log of the failing job. The first match names the enclave kind, its resolved backend and the primary backend; compare them with the configured container.containerRuntime and each enclaves[].runtime or enclaves[].server.runtime. A server entry that does not set runtime resolves to cloud-hypervisor. The second match identifies a Cloud Hypervisor primary combined with a non-standalone-server enclave. Finding either string identifies only the admission rejection, not a defect in the enclave or the primary. Read-only: it searches one log file for two fixed strings and does not start a container or VM, dump the environment or read credentials.
- **Action:** Select one sandbox backend for the whole run. For a Docker primary with an HTTP server enclave set enclaves[].server.runtime to docker. Outside the trusted workflow exceptions, a Cloud Hypervisor primary requires a standalone Cloud Hypervisor server with an absent or Cloud Hypervisor browser, disabled script and agent executors, and the cloudHypervisor preview configuration. Trusted workflows must still use matching backends and satisfy their own admission requirements. Use docs/awf-config-spec.md section 14.1b and docs/enclaves-architecture.md for the supported combinations. Do not mix a Docker primary with a Cloud Hypervisor enclave, spoof acceptance-workflow identity, or relax the backend consistency check to force a combination. If the message persists on a configuration that matches these rules, collect the full message and the redacted enclaves configuration before asserting a cause.
- **Related:** RT-013, RT-014
- **Provenance:** issue: Allow Cloud Hypervisor primary-agent execution with HTTP server enclaves (closed by #13207) (https://github.com/github/gh-aw-firewall/issues/13200) · pull-request: Allow Cloud Hypervisor primary agents with HTTP server enclaves and enforce backend consistency (https://github.com/github/gh-aw-firewall/pull/13207) · pull-request: Run digest-pinned OCI server enclaves in networkless Cloud Hypervisor microVMs (https://github.com/github/gh-aw-firewall/pull/13175) · code: validateRunSandboxBackend() and isStandaloneCloudHypervisorServer() (src/enclave/run-backend.ts) · code: assertCloudHypervisorPreSecurityCompatibility() checks the VM server topology and trusted workflow exceptions (src/cloud-hypervisor/runtime-validation.ts) · code: Server enclave runtime defaults to cloud-hypervisor (src/parsers/enclave-parser.ts) · test: Backend selection, mixed-backend rejection and no runtime substitution cases (src/enclave/run-backend.test.ts) · test: Standalone VM server admission and mixed-backend rejection cases (src/cloud-hypervisor/runtime-validation.test.ts) · doc: One workload backend per run and the standalone Cloud Hypervisor HTTP server (docs/enclaves-architecture.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-18

### RT-016 — Agent HOME bind becomes read-only when a protected executable directory is missing

- **Boundary:** runtime · **Status:** fixed
- **Affects:** runner=any, runtime=docker|chroot|gvisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Protecting host executable path <home>/.docker/cli-plugins makes bind <source>:<target> read-only; sibling tool data may no longer be writable. · Copilot CLI fails at startup with ENOENT: no such file or directory, mkdir '<home>/.cache/copilot' · Tools cannot create any file under the agent HOME on a freshly created home directory
- **Discriminating conditions:** The agent HOME (or a workspace or custom bind) is a writable bind that contains a protected executable path such as <home>/.docker/cli-plugins · The first child of that bind on the protected path (for example .docker) does not exist yet, as on a fresh per-job home such as RUNNER_TEMP/gh-aw/home on ARC/DinD · Before the fix a missing or symlinked first child made the whole containing bind read-only, so every sibling directory under HOME was unwritable
- **Root cause:** protectHostExecutables() in src/services/agent-volumes/host-executables.ts protects a root beneath a writable bind by overlaying the bind's first child read-only. When that child was absent (ENOENT) or a symlink it fell back to making the entire bind read-only, which blocked all writes under the agent HOME. The fix on the default branch (#13366) creates a missing intermediate child as a mode-0700 directory owned by the bind owner, anchored to an opened bind directory, then overlays it read-only so sibling directories such as .cache stay writable. The whole-bind read-only fallback is retained, fail-closed, for a symlinked child, a missing child that is itself the protected path (possibly a file), a bind not owned by the invoking user, a failed directory creation, an absent bind source, and any explicit --home or workspace/custom bind overlap (reservation is skipped so a reused --home does not gain a .docker directory that later credential validation would reject). The fix is on the default branch via #13366; release scope and hosted or self-hosted acceptance are not verified here. This is a different mechanism from RT-011, which concerned Chromium's default config root under a read-only covering .config bind.
- **Safe probe:** `grep -nE "Protecting host executable path .* makes bind .* read-only|ENOENT: no such file or directory, mkdir .*/\.cache/" path/to/awf-stderr.log` → Run against the saved AWF stderr or step log of the failing job. A 'Protecting host executable path ... makes bind <source>:<target> read-only' warning names the protected path and the downgraded bind; compare the bind with the agent HOME to confirm the home was made read-only. On fixed source the warning still appears for a symlinked child, a protected path that is itself missing, a non-owned bind, a failed directory creation or an explicit --home or workspace/custom bind, but not for a fresh owned home with a missing intermediate directory. The ENOENT mkdir line only shows the downstream tool failure and does not identify the cause by itself. Read-only: it searches one log file for two fixed patterns and does not start a container, dump the environment or read credentials.
- **Action:** Use source containing reserveExecutableParent() in src/services/agent-volumes/host-executables.ts (#13366). If the warning persists, check why the fallback applied: a symlinked or file-typed child, a bind not owned by the invoking user, an explicit --home or workspace/custom bind overlapping the home, or a failed mkdir. Pre-creating the missing directory as the bind owner (for example mkdir -p "$RUNNER_TEMP/gh-aw/home/.docker") lets AWF overlay only that directory. Do not chmod or chown host directories to bypass the ownership check, mount the host home read-write, or remove the executable protection to make HOME writable. If the failure persists on fixed source, collect the full warning line, the bind owner and whether --home is set before asserting a cause.
- **Related:** RT-011, RT-017
- **Provenance:** pull-request: fix: keep agent HOME writable when protected executable directories are missing (https://github.com/github/gh-aw-firewall/pull/13366) · issue: protectHostExecutables makes the whole agent HOME read-only when HOME/.docker does not exist (closed by #13366) (https://github.com/github/gh-aw-firewall/issues/13364) · pull-request: Protect host AWF installs and helper lookup from sandbox tampering (https://github.com/github/gh-aw-firewall/pull/12560) · code: reserveExecutableParent() and the fail-closed read-only fallback in protectHostExecutables() (src/services/agent-volumes/host-executables.ts) · code: finalizeTopology() skips reservation inside an explicit --home so a reused home stays valid (moved from volume-builder.ts by #13424) (src/services/agent-volumes/topology-finalize.ts) · pull-request: Refactor buildAgentVolumes into explicit mount pipeline phases (behavior-preserving; moved the --home exclusion) (https://github.com/github/gh-aw-firewall/pull/13424) · test: Reservation failure, missing bind source and root-owned sudo workspace stay fail-closed (src/services/agent-volumes/host-executables.test.ts) · test: Sysroot-stage home stays rw with a read-only .docker overlay; explicit --home stays read-only and unchanged (src/compose-generator-arc-dind.test.ts) · doc: Reserving missing protected-path parents and the read-only fallback cases (docs/filesystem-sharing-contract.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-21

### RT-017 — Agent entrypoint exits before the command when the sandbox /tmp is not writable

- **Boundary:** runtime · **Status:** fixed
- **Affects:** runner=self-hosted, runtime=docker|chroot|gvisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** mktemp: failed to create directory via template '/tmp/awf-chromium.XXXXXX' in the agent entrypoint output, followed by the agent command never starting · The agent harness never starts on a self-hosted ARC/DinD runner, including for workflows that never use Chromium
- **Discriminating conditions:** CHROME_CONFIG_HOME is unset so the entrypoint tries to create a private /tmp/awf-chromium.* directory · The container /tmp is not writable, as on an ARC/DinD runner where only /tmp/gh-aw and the agent home are writable mounts · Before the fix configure_chromium_config returned failure and the caller ran configure_chromium_config || exit 1, so the entrypoint aborted before the user command · Distinguish from an explicit CHROME_CONFIG_HOME: an unusable explicit override still fails startup with an actionable diagnostic by design
- **Root cause:** configure_chromium_config() in containers/agent/lib/agent-config.sh, added by #12717 for RT-011, treated failure of mktemp -d /tmp/awf-chromium.XXXXXX as fatal, and both execution.sh and chroot-env.sh run it as configure_chromium_config || exit 1 before the command. A non-writable /tmp therefore stopped every agent run, even those that never launch a browser. The fix on the default branch (#13367) makes the automatic default best-effort: if mktemp fails the function returns success with CHROME_CONFIG_HOME left unset. An explicit CHROME_CONFIG_HOME is still validated and an unusable value still fails startup. The caller-side exit-1 handling is unchanged. The fix is on the default branch via #13367; release scope and hosted or self-hosted acceptance are not verified here, and why the sandbox /tmp was unwritable is a separate cause.
- **Safe probe:** `grep -nF "/tmp/awf-chromium." path/to/awf-agent-or-step.log` → Run against the saved agent container or step log of the failing job. A mktemp failure naming /tmp/awf-chromium.XXXXXX immediately before the agent command should have started identifies the pre-fix abort. On fixed source the failure is suppressed and the command starts without CHROME_CONFIG_HOME. Finding the string identifies only the masking abort, not why /tmp was unwritable. Read-only: it searches one log file for one fixed string and does not start a container, dump the environment or read credentials.
- **Action:** Use source containing the best-effort default in configure_chromium_config() in containers/agent/lib/agent-config.sh (#13367). If a browser is needed on a runner whose /tmp is not writable, set CHROME_CONFIG_HOME to an absolute directory on a writable sandbox mount (for example a path under the writable /tmp/gh-aw handoff) rather than mapping the host /tmp or widening mounts. Do not remove the entrypoint check or the explicit-override validation. If the abort persists on fixed source, collect the first entrypoint error line and whether CHROME_CONFIG_HOME is set before asserting a cause.
- **Related:** RT-011, RT-016
- **Provenance:** pull-request: Make automatic Chromium configuration non-fatal when /tmp is unwritable (https://github.com/github/gh-aw-firewall/pull/13367) · issue: Agent entrypoint aborts when /tmp is not writable and CHROME_CONFIG_HOME is unset (closed by #13367) (https://github.com/github/gh-aw-firewall/issues/13363) · pull-request: Give Chromium private writable config without weakening executable protection (https://github.com/github/gh-aw-firewall/pull/12717) · code: configure_chromium_config() returns success when the automatic mktemp fails (containers/agent/lib/agent-config.sh) · code: Runs configure_chromium_config || exit 1 in the chroot command script (containers/agent/lib/chroot-env.sh) · code: Runs configure_chromium_config || exit 1 before the non-chroot user command (containers/agent/lib/execution.sh) · test: Starts without a Chrome override when private /tmp is unwritable; explicit overrides still validated (src/agent-chromium-config.test.ts) · doc: Chromium configuration: best-effort default and explicit CHROME_CONFIG_HOME (docs/environment.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-21

### RT-018 — Compose rejects the agent volumes as non-unique when a mount is passed with and without the /host prefix

- **Boundary:** runtime · **Status:** fixed
- **Affects:** runner=self-hosted, runtime=docker|chroot|gvisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** validating <workDir>/docker-compose.yml: services.agent.volumes array items[N,M] must be unique · docker compose up and the following docker compose down -v both fail with exit code 15 before any container starts
- **Discriminating conditions:** The same path is passed to --mount twice, once as <path>:<path>:ro and once as <path>:/host<path>:ro, as a caller may emit for RUNNER_TEMP/gh-aw · The Docker Compose version applies strict schema validation with uniqueItems on services.<name>.volumes · Before the fix both entries normalized to the identical /host-prefixed volume spec and were emitted twice
- **Root cause:** buildCustomVolumeMounts() in src/services/agent-volumes/workspace-mounts.ts normalizes an un-prefixed and a /host-prefixed target to the same chroot destination but returned one entry per input, so buildAgentVolumes() pushed duplicate volume specs into the agent service. Strict Compose validation rejects duplicate array items before startup and cleanup. The fix on the default branch (#13370) keys custom mounts by normalized destination and keeps the last source and access mode, applied identically to the daemon and runner-local lists so their index alignment on ARC/DinD is preserved; targetless entries are kept by index. The fix is on the default branch via #13370; release scope and hosted or self-hosted acceptance are not verified here. A Compose-version-specific validation difference is the reporter's observation and is not verified.
- **Safe probe:** `grep -nE "services\.agent\.volumes array items\[[0-9]+,[0-9]+\] must be unique" path/to/awf-stderr.log` → Run against the saved AWF stderr or step log of the failing job. A match identifies the duplicate-volume validation failure; the two item indexes refer to the generated docker-compose.yml. Then compare the --mount arguments for a path passed both with and without the /host prefix. On fixed source the paired entries collapse to one volume whose source and mode come from the last --mount. Finding the string does not identify which caller emitted the mounts. Read-only: it searches one log file for one fixed pattern and does not start a container, dump the environment or read credentials.
- **Action:** Use source containing the last-target-wins deduplication in buildCustomVolumeMounts() (#13370). When two --mount entries resolve to one destination, the last one sets both source and access mode, so order a read-write override after a read-only default deliberately. Do not hand-edit the generated docker-compose.yml or relax Compose validation. If the error persists on fixed source, collect the full validation line and the redacted --mount list before asserting a cause.
- **Related:** RT-016
- **Provenance:** pull-request: Deduplicate custom volume mounts after /host normalization (https://github.com/github/gh-aw-firewall/pull/13370) · issue: Deduplicate custom volume mounts after /host normalization to avoid Docker Compose uniqueItems validation failure (closed by #13370) (https://github.com/github/gh-aw-firewall/issues/13358) · code: buildCustomVolumeMounts() keys mounts by normalized target; last mount wins (src/services/agent-volumes/workspace-mounts.ts) · test: Paired plain and /host-prefixed mounts and conflicting overrides (src/services/agent-volumes/volume-builder.test.ts) · test: Config artifact coverage for the deduplicated mounts (src/commands/main-action-config-artifacts.test.ts) · doc: --mount and read-only vs. writable output paths: last mount wins for one destination (docs/environment.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-21

### RT-019 — Testcontainers enclave rejects image builds: builds:true fails preflight and /build is denied by the broker

- **Boundary:** runtime · **Status:** workaround
- **Affects:** runner=any, runtime=docker|cloud-hypervisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** enclaves[].testcontainers.builds requires a disposable per-run builder; the runner's Docker daemon cannot isolate build cache. Set builds to false. · AWF testcontainers broker denied: image builds and BuildKit sessions require an isolated per-run builder · docker build or a Testcontainers ImageFromDockerfile call inside the agent fails with HTTP 403 from the scoped broker at /run/awf-docker/docker.sock · AWF testcontainers broker denied: endpoint <METHOD> <path> is not permitted
- **Discriminating conditions:** The run declares an enclaves[].testcontainers entry (on-demand Testcontainers broker, which must be the only enclaves entry) · Either enclaves[].testcontainers.builds is set to true (rejected at preflight before the broker starts, on both runtimes) or agent code sends POST /build, /session or /grpc (including /build/prune) through DOCKER_HOST to the broker · The failure is an intentional fail-closed policy decision, not a Docker daemon or network error: builds default to false and no current Testcontainers runtime provides a disposable per-run builder
- **Root cause:** Intentional fail-closed design on the default branch (#13392). validateEnclaveTestcontainers() in src/enclave/preflight-testcontainers.ts rejects any builds value other than false before the broker starts, because the Docker runtime uses the runner daemon whose BuildKit cache cannot be isolated or cleaned per run and the cloud-hypervisor runtime for Testcontainers is not implemented (it is rejected with 'is not implemented yet; use "docker"'). handleRequest() in src/enclave/testcontainers-broker-routes.ts denies /build, /session and /grpc with 403 before forwarding any build context upstream, so there is no session-less or FROM scratch exception. The same change excludes run-labelled images from listings, refuses inspection or creation of images labelled with another run, and pins container creation to the inspected image ID. Starting containers from allowed images (allowed_images and allowed_registries) is unaffected. The broker introduced in #13328 never supported builds; this record documents the explicit policy rather than a regression. A release containing the policy, live Docker acceptance and any future per-run builder are not verified here.
- **Safe probe:** `grep -nE "testcontainers\.builds requires a disposable per-run builder|image builds and BuildKit sessions require an isolated per-run builder" path/to/awf-stderr.log path/to/agent-output.log` → Run against the saved AWF stderr and the agent step output of the failing job. The first pattern is the preflight rejection of builds:true and appears before any broker or container starts. The second is the broker 403 body returned to a Docker client that attempted /build, /session or /grpc. A match identifies the intentional build policy only, not a defect in the broker, the Docker daemon or egress. Also check the AWF config for enclaves[].testcontainers.builds. Read-only: it searches two log files for two fixed patterns and does not start a container, dump the environment or read credentials.
- **Action:** Set enclaves[].testcontainers.builds to false (or omit it) and use pre-built images listed in enclaves[].testcontainers.allowed_images from an allowed registry, publishing or pulling the image outside the sandboxed run. If using the unimplemented cloud-hypervisor Testcontainers runtime, switch to the supported docker runtime. Do not mount the host Docker socket, combine the enclave with --enable-dind, run a privileged buildx builder, relax the broker deny rule, or widen allowed registries or images to work around the denial. Use docs/awf-config-spec.md section 14.1c for the runtime restrictions and the disposable-daemon prerequisite for any future build support. If a 403 for a different endpoint appears ('endpoint <METHOD> <path> is not permitted'), collect the redacted full message and the Testcontainers client version before asserting a cause.
- **Related:** RT-015
- **Provenance:** issue: Support scoped image builds through the Testcontainers broker (closed by #13392) (https://github.com/github/gh-aw-firewall/issues/13372) · pull-request: Define fail-closed Testcontainers build policy and enforce image ownership (https://github.com/github/gh-aw-firewall/pull/13392) · pull-request: feat(docker): add Testcontainers enclave with scoped Docker API broker (https://github.com/github/gh-aw-firewall/pull/13328) · code: validateEnclaveTestcontainers() rejects builds other than false and the unimplemented cloud-hypervisor runtime (src/enclave/preflight-testcontainers.ts) · code: handleRequest() denies /build, /session and /grpc before forwarding (src/enclave/testcontainers-broker-routes.ts) · code: deny() returns 403 with the 'AWF testcontainers broker denied' message and records a receipt (src/enclave/testcontainers-broker-upstream.ts) · test: Fails closed for builds:true on both runtimes; refuses session-less builds, /session, /grpc and mid-upload cancellation without forwarding upstream (src/enclave/testcontainers-broker.test.ts) · doc: Section 14.1c Testcontainers image builds (docs/awf-config-spec.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-22

### RT-020 — Docker agent is stopped (exit 143) after JWT-shaped text such as a signed URL appears in its output

- **Boundary:** runtime · **Status:** workaround
- **Affects:** runner=any, runtime=docker|gvisor, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Suspected credential disclosure detected in agent output; stopping the agent container · The Docker agent container exits with code 143 mid-run although the model never chose to print a secret · The run dies after a tool result containing a signed upload URL (for example a ?signature=eyJ... link in a PR comment) is printed to agent stdout or stderr
- **Discriminating conditions:** The agent runs in the Docker/Compose runtime, including gVisor, where AWF streams the agent container's stdout and stderr through CredentialRedactingStream · The output contains a GitHub token shape (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` or `github_pat_` prefix) or a three-part JWT shape (eyJ... . ... . ...), including a short-lived read-only signed-URL JWT · The engine echoes tool results to stdout (for example a JSON event mode), so content fetched from untrusted PR comments reaches the scanner without the model emitting it · A GitHub token shape always stops the container; only JWT matches can be downgraded to mask-only, and only through the host opt-in AWF_JWT_MASK_ONLY=1
- **Root cause:** Intentional fail-closed credential containment, not a defect. createCredentialStop() in src/agent-run-credential-stop.ts pipes the agent's stdout and stderr through CredentialRedactingStream (src/credential-redactor.ts), which masks every match of the GitHub token and JWT patterns with a fixed-length marker and, on the first match, runs docker stop on the agent container. The scanner cannot tell a real credential from a signed URL's JWT, so any JWT-shaped string in output ends the run. The change on the default branch (#13311, closing issue #13295) adds an opt-in: when the host environment that launches AWF sets AWF_JWT_MASK_ONLY=1, JWT matches are still masked but no longer stop the container, while GitHub token matches still mask and stop, including when mixed with JWTs in the same chunk. Any value other than 1 keeps the default stop. The setting is read from the AWF host process environment, not the agent's --env options, and it applies to all JWT matches, including real credentials. The default is unchanged. Released version scope and acceptance on a hosted or self-hosted runner are not verified here. This is the runtime output-handling symptom; do not conflate it with credential isolation in the api-proxy or with SEC-001.
- **Safe probe:** `grep -anFo "Suspected credential disclosure detected in agent output" path/to/awf-stderr.log` → Run against the saved AWF stderr or step log of the failing job. A match means the phrase appears in the log; confirm it came from AWF rather than agent-supplied output before concluding AWF stopped the container because its output matched a GitHub token or JWT pattern. An agent exit code of 143 in the same log is consistent but not sufficient on its own. The probe prints only line numbers and the fixed phrase, not surrounding log content. Read-only: it searches one log file for one fixed string and does not start a container or dump the environment.
- **Action:** First determine whether the matched text is a real credential: stop and rotate it through the credential owner if so, and treat the stop as correct. If it is a short-lived signed URL printed from untrusted content, prefer preventing the engine from echoing that content to stdout. Only if maintainers accept the trade-off, set AWF_JWT_MASK_ONLY=1 in the host environment that launches AWF, preserving it through sudo with --preserve-env=AWF_JWT_MASK_ONLY, as documented in docs/environment.md. That opt-in masks all JWTs, including real credentials, without stopping the run, and GitHub tokens still stop it. Do not weaken the redactor or the stop for GitHub tokens, and do not paste the masked output or any token into an issue. If the stop persists with the opt-in set, collect whether the process that launched AWF exported it before asserting a cause.
- **Related:** SEC-001
- **Provenance:** issue: Credential check stops the agent on JWTs in signed URLs: allow mask-only or an allowlist (closed by #13311) (https://github.com/github/gh-aw-firewall/issues/13295) · pull-request: Add opt-in JWT redaction without stopping the agent (https://github.com/github/gh-aw-firewall/pull/13311) · code: Reads AWF_JWT_MASK_ONLY and stops the agent container on a detected disclosure (src/agent-run-credential-stop.ts) · code: Masks token and JWT matches; only non-mask-only matches request the stop (src/credential-redactor.ts) · code: Wires the redactor to the agent container stdout and stderr (src/agent-run-log-stream.ts) · test: Masks signed URLs with and without AWF_JWT_MASK_ONLY; GitHub tokens still stop the container (src/agent-run-credential-stop.test.ts) · doc: Docker agent output: AWF_JWT_MASK_ONLY (docs/environment.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-29

## Boundary: network

### NET-001 — Squid denies a request because the domain is not in the allowlist

- **Boundary:** network · **Status:** workaround
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** TCP_DENIED · 403 Forbidden returned by the proxy for an outbound request · curl: (56) Received HTTP code 403 from proxy after CONNECT
- **Discriminating conditions:** The destination host resolves but Squid logs TCP_DENIED:HIER_NONE for it · The domain (or its parent domain) is absent from --allow-domains / network.allowDomains
- **Root cause:** Egress filtering is working as designed: the requested domain is not covered by the generated Squid domain ACL.
- **Safe probe:** `docker exec awf-squid awk '/TCP_DENIED/ { print $1, $2, $3, $7, $8 }' /var/log/squid/access.log | tail -20` → Shows timestamp, client, host, status, and decision for denied traffic; the host is absent from the allowlist.
- **Action:** Add the specific required domain (not a broad wildcard) to the allowlist after confirming it is expected traffic. Keep egress filtering on; if the denial looks like exfiltration, route to SEC-001.
- **Related:** NET-002, SEC-001
- **Provenance:** doc: Domain allowlisting (docs/egress-filtering.md) · doc: Squid log queries (docs/logging_quickref.md) · code: generateSquidConfig() entry point (re-exports src/squid/config-generator.ts) (src/squid-config.ts) · code: generateAclSections() emits allowed_domains dstdomain and dstdom_regex ACLs (src/squid/acl-generator.ts) · pull-request: Split Squid configuration generation into focused modules (https://github.com/github/gh-aw-firewall/pull/12002) · test: src/squid-config-domains.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### NET-002 — DNS resolution fails because the resolver is not in the trusted DNS server list

- **Boundary:** network · **Status:** workaround
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Could not resolve host · Temporary failure in name resolution · getaddrinfo EAI_AGAIN inside the agent container
- **Discriminating conditions:** The configured resolver is not 127.0.0.11 and not listed in --dns-servers / AWF_DNS_SERVERS · HTTP/HTTPS to allowlisted domains also fails before any proxy log entry appears
- **Root cause:** Host and container iptables rules only permit DNS to the trusted resolvers configured through --dns-servers, so traffic to any other resolver is dropped to prevent DNS-based exfiltration.
- **Safe probe:** `docker exec awf-agent sh -c 'if [ -f /host/etc/resolv.conf ]; then cat /host/etc/resolv.conf; else cat /etc/resolv.conf; fi'` → Read the chroot-visible resolver file when present and compare with the explicit trusted DNS list. A matching resolver rules out this particular mismatch; EAI_AGAIN or SERVFAIL alone does not establish a filtering cause.
- **Action:** For a proven resolver-list mismatch, pass the environment's resolver explicitly with --dns-servers instead of disabling DNS filtering. If resolvers match, investigate reachability, daemon topology and upstream SERVFAIL separately. Current Squid config limits negative DNS caching to one second and DNS timeout to ten seconds; an allowlisted-domain failure is not automatically an ACL denial.
- **Related:** NET-001
- **Provenance:** doc: Network issues (docs/troubleshooting.md) · code: addDnsRules() UDP/TCP port-53 ACCEPT pair (src/host-iptables-shared.ts) · code: setupHostIptables() DNS allowlist for --dns-servers (src/host-iptables-rules.ts) · code: AWF_DNS_SERVERS handling (containers/agent/setup-iptables.sh) · test: addDnsRules() rule pairing and rollback (src/host-iptables-shared.test.ts) · test: Behavioral DNS allowlist: default and AWF_DNS_SERVERS exemptions, DoH mode, trusted-only filter ACCEPTs and trailing default-deny drops (scripts/ci/setup-iptables-phase-functions.test.ts) · pull-request: test(iptables): verify DNS allowlist rules behaviorally (https://github.com/github/gh-aw-firewall/pull/12830) · pull-request: test(iptables): assert default-deny drops follow every filter ACCEPT (https://github.com/github/gh-aw-firewall/pull/13018) · pull-request: https://github.com/github/gh-aw-firewall/pull/8171 · code: src/squid/config-sections.ts · test: src/squid/config-sections.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-06-10

### NET-003 — Custom provider upstream port is lost or rejected by Squid

- **Boundary:** network · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Configured Ollama port 11434 is routed to port 80 · Trusted API-proxy custom-port request is rejected as an unsafe port
- **Discriminating conditions:** An operator configures a provider URL with an explicit non-default HTTP or HTTPS port · The request originates from the trusted API-proxy sidecar and the exact configured host/port is authorized; agent-origin custom-port denial remains expected
- **Root cause:** Older provider target handling discarded explicit ports. Preserving the port also requires an exact trusted-sidecar Squid exception; broad Safe_ports changes would incorrectly change agent policy.
- **Safe probe:** `grep -E '^(acl api_upstream_[0-9]+_(host|port)|http_access allow api_upstream_source)' path/to/squid.conf` → Compare the generated exact destination/port ACLs with the redacted operator configuration; inspect no provider credentials, raw URLs or request headers.
- **Action:** Use source containing end-to-end scheme/port/base-path preservation and exact API-proxy-source host/port ACLs, then regenerate configuration. Keep Safe_ports, dangerous-port rejection, agent isolation, destination blocklists and DLP unchanged. A denial from an untrusted source or mismatched host/port is not this regression.
- **Related:** NET-001
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/10776 · code: src/squid/api-proxy-upstreams.ts · test: src/squid/api-proxy-upstreams.test.ts · test: containers/api-proxy/server.target-ports.test.js · doc: docs/awf-config-spec.md · pull-request: Trusted LLM service routing keeps the sidecar upstream exact and proxy-only (https://github.com/github/gh-aw-firewall/pull/11345) · pull-request: Azure Foundry target shares the exact custom-port sidecar upstream path (https://github.com/github/gh-aw-firewall/pull/11363) · code: resolveApiProxyUpstreams() emits custom-port and trusted-service proxyOnly upstreams (src/services/api-proxy-env-config.ts) · test: Trusted service admits only the proxy source to the exact HTTPS service (src/trusted-service.test.ts)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-06-10

### NET-004 — Proxy-unaware HTTPS client sends raw TLS to the forward proxy

- **Boundary:** network · **Status:** workaround
- **Affects:** runner=any, runtime=runc|chroot, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** TLS handshake fails when the client ignores HTTPS_PROXY · Raw ClientHello reaches Squid instead of an HTTP CONNECT request
- **Discriminating conditions:** The Compose runtime uses iptables DNAT for port 443 as defense in depth · The client does not use the configured forward proxy; this is not the gVisor proxy-only path · A TLS error alone does not prove a domain ACL denial or certificate failure
- **Root cause:** Squid's explicit forward-proxy listener expects HTTP CONNECT, not a raw TLS ClientHello. DNAT blocks bypass attempts but cannot translate TLS into CONNECT.
- **Safe probe:** `grep -nE 'HTTPS_PROXY|https_proxy|JAVA_TOOL_OPTIONS' containers/agent/lib/agent-config.sh src/services/agent-environment/core-environment.ts` → Review checked-in proxy setup and the client's documented proxy support without dumping its environment or sending traffic; verify whether the client uses CONNECT.
- **Action:** Configure the client to use AWF's explicit HTTPS forward proxy. JVM clients can use injected system properties, while Maven needs settings.xml proxy configuration. Do not treat raw-TLS rejection as a reason to bypass Squid, open direct egress or disable certificate checks.
- **Related:** NET-001, RT-001
- **Provenance:** code: containers/agent/setup-iptables.sh · code: containers/agent/entrypoint.sh · code: Java and sbt proxy setup (JAVA_TOOL_OPTIONS) (containers/agent/lib/agent-config.sh) · code: src/services/agent-environment/core-environment.ts · doc: docs/troubleshooting.md
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-06-10

### NET-005 — Published host-service port is rejected after Docker DNAT despite --allow-host-service-ports

- **Boundary:** network · **Status:** fixed
- **Affects:** runner=any, runtime=runc|chroot, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Connection to a host-published service (for example Redis or PostgreSQL) through the host gateway is rejected or times out · The port is listed in --allow-host-service-ports but a connectivity check still fails
- **Discriminating conditions:** Host access is enabled and the service port is allowed for the AWF gateway · Docker translates the published port before the DOCKER-USER chain, so the filter sees the container address and port rather than the gateway tuple · Observed on Ubuntu 26.04 / Docker 29 runners; other Docker versions are unknown · A rejection of a port that is not allowed, or of a direct container address, is expected policy rather than this defect
- **Root cause:** Gateway-destination ACCEPT rules matched the post-DNAT destination, so published-service traffic fell through to the default reject. Matching conntrack's original gateway IP and port restores access without allowing direct container destinations.
- **Safe probe:** `grep -n -- '--ctorigdst' src/host-iptables-rules.ts` → Confirm the checked-out source adds a conntrack DNAT rule scoped to the original gateway IP and allowed port; compare with the redacted operator port list without sending traffic or dumping environments.
- **Action:** Use source containing the original-gateway-tuple conntrack rule and re-run with the required ports in --allow-host-service-ports. Keep host access gateway-scoped and limited to the listed ports. A failure for a port outside the configured list is expected.
- **Related:** NET-001
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/11083 · code: src/host-iptables-rules.ts · test: src/host-iptables-host-access.test.ts · doc: docs/usage.md
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### NET-006 — awf-net subnet collides with host or cluster DNS resolver or routes

- **Boundary:** network · **Status:** workaround
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Every CONNECT fails with 503 HIER_NONE after startup on OpenShift or ARO · The awf-net subnet contains the DNS resolver(s) · The awf-net subnet overlaps existing host route(s)
- **Discriminating conditions:** The default awf-net subnet 172.30.0.0/24 sits inside a cluster service CIDR (for example 172.30.0.0/16) whose CoreDNS ClusterIP is 172.30.0.10, the address AWF assigns to Squid · A nameserver from --dns-servers or the host resolv.conf falls inside the awf-net subnet, or a non-Docker host route overlaps it · Routes owned by Docker bridges (br-, docker, veth, awf, fw-bridge) are ignored by the collision check; the default route is ignored
- **Root cause:** The awf-net subnet and Squid address were hardcoded to 172.30.0.0/24 and 172.30.0.10. Squid templated its DNS nameserver from the host resolver, so a resolver inside the subnet made Squid query its own peer address and every CONNECT failed. Relocation via --network-subnet and a fail-loud startup check remove the silent breakage.
- **Safe probe:** `grep -n nameserver /etc/resolv.conf; cat /proc/net/route; docker network inspect awf-net --format '{{json .IPAM.Config}}'` → Compare resolver addresses and any awf-net subnet with the chosen --network-subnet, and decode destination/mask entries in /proc/net/route to check for overlapping non-Docker host routes. Resolver and Docker network output alone cannot rule out a route conflict; Docker bridge routes and the default route are ignored by the collision check. These reads expose no credentials.
- **Action:** Relocate the network to a free RFC1918 block with --network-subnet (config key network.subnet), for example --network-subnet 10.88.0.0/24, and re-run. Do not disable the collision check or switch off DNS filtering. The check reports a collision as a startup error, so an error is the expected signal rather than a defect in the current code.
- **Related:** NET-002, NET-001
- **Provenance:** issue: awf-net hardcoded subnet collides with OpenShift service CIDR, breaking Squid DNS (https://github.com/github/gh-aw-firewall/issues/8390) · pull-request: Add --network-subnet to relocate awf-net off colliding host/cluster subnets (https://github.com/github/gh-aw-firewall/pull/8398) · code: assertNetworkSubnetUsable() resolver and route collision check (src/network-subnet.ts) · code: Startup call site for the subnet check (src/commands/validators/network-options.ts) · test: Subnet collision and override tests (src/network-subnet.test.ts)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-11-16

### NET-007 — Compose refuses to start because a leftover awf-net belongs to another project

- **Boundary:** network · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** a network with name awf-net exists but was not created for project "awf-<timestamp>" · Compose fails before the agent or Squid starts, after a previous run was killed or timed out
- **Discriminating conditions:** A previous AWF run was killed or timed out before its awf-net network was removed · The leftover network carries a different or no com.docker.compose.project label than the current run · The generated compose file declares a pinned, non-external network name (host-iptables external mode is not affected)
- **Root cause:** Compose does not scope fixed network names per project, so an orphaned awf-net from an earlier run is treated as foreign and refused. AWF attempts to reclaim the network before compose up and retries after detaching stale endpoints it can identify from the network's Compose project label. If that label is absent, stale endpoints carrying the old project label may not be identified or detached, so reclaim and automatic recovery are not guaranteed.
- **Safe probe:** `docker network inspect awf-net --format '{{index .Labels "com.docker.compose.project"}} {{len .Containers}}'` → Shows the owning compose project label and attached container count. A label that differs from the current run's project with no live containers identifies an orphan that the reclaim path should remove. This read reveals no container environment or credentials.
- **Action:** AWF attempts to reclaim an orphaned awf-net before startup. Do not assume automatic recovery when the network has no Compose project label or reclaim logs removal/detach warnings: inspect attached containers, disconnect or remove only confirmed stale endpoints, and re-run. For a labeled network whose stale endpoints can be identified, reclamation should proceed automatically. Do not change the network name to a broad wildcard or disable the reclaim.
- **Related:** NET-006, NET-011
- **Provenance:** issue: awf-net Docker network collision breaks container startup (https://github.com/github/gh-aw-firewall/issues/7809) · pull-request: Reclaim orphaned fixed-name Docker networks before compose up (https://github.com/github/gh-aw-firewall/pull/7817) · code: removeConflictingComposeNetworks() orphan reclaim (src/compose-network-conflicts.ts) · code: Reclaim call before compose up (src/container-startup.ts) · test: Orphaned and unlabelled network reclaim tests (src/compose-network-conflicts.test.ts)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-11-16

### NET-008 — Denied hostname lookups reach the resolver because a Squid IP exception resolves names

- **Boundary:** network · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Resolver or DNS-policy logs show lookups for a hostname the agent was denied (TCP_DENIED / 403) in default mode · A hostname is refused by Squid but its name still appears in DNS telemetry
- **Discriminating conditions:** The generated squid.conf contains a destination-IP ACL declared as dst without -n: an API-proxy or explicit-IP exception (allow_api_proxy_ip, allow_ip_*), the TLS SNI guard (tls_sni_guard_allowed_ip), or an API-proxy upstream, broker splice or broker logging ACL for an IP-literal endpoint · The ACL is evaluated before the domain deny or in a splice/logging decision, so Squid may resolve the requested hostname to test it against the IP · Direct DNS queries from the agent, and lookups of allowlisted names, are outside this finding; they are governed by the trusted --dns-servers policy (NET-002)
- **Root cause:** A Squid dst ACL without -n resolves a hostname destination before matching it against an IP, so evaluating the exception ahead of the domain deny issued a DNS query for an unlisted name even though HTTP access was then refused. dst -n matches literal IPs only, so a hostname is never resolved and does not inherit the IP exception. Current main emits dst -n for the API-proxy and explicit-IP exceptions (port-acl-sections.ts), the SSL-bump SNI guard (ssl-bump-sni-guard.ts) and IP-literal API-proxy upstream, broker splice and broker logging ACLs (api-proxy-upstreams.ts); hostname upstreams use dstdom_regex -i -n instead. The emitter changes were verified only by generated-configuration tests, not by observing Squid lookups, and the release range containing them is unknown.
- **Safe probe:** `grep -nE '^acl [A-Za-z0-9_]+ dst ' path/to/squid.conf` → Every matched ACL line carries -n (for example 'dst -n 172.30.0.30'), including TLS SNI guard and broker access, splice and logging ACLs. A line without -n identifies an unscoped destination-IP ACL. This checks emitted configuration only, not runtime lookup behavior; no traffic is sent and no credentials or environment are read. Redact paths before sharing.
- **Action:** Use source containing numeric-only (dst -n) API-proxy and explicit-IP exceptions and regenerate the configuration. Keep the domain allowlist, raw-IP deny rules and rule ordering unchanged, and do not widen the allowlist or disable DNS filtering. This does not filter direct DNS queries or lookups of allowlisted names; use a policy-enforcing resolver through --dns-servers if those need control. If a denied name reaches the resolver with the fixed ACLs in place, escalate with redacted evidence under SEC-001 instead of reproducing it publicly.
- **Related:** NET-001, NET-002, SEC-001
- **Provenance:** pull-request: Prevent DNS leaks from Squid IP access exceptions (https://github.com/github/gh-aw-firewall/pull/11562) · issue: https://github.com/github/gh-aw-firewall/issues/11561 · pull-request: Make remaining destination-IP ACLs numeric-only (https://github.com/github/gh-aw-firewall/pull/12119) · code: generatePortAclsAndRules() and generateAllowedIpSection() emit dst -n (src/squid/port-acl-sections.ts) · code: generateApiProxySection() allows the API-proxy IP before raw-IP deny rules (src/squid/config-sections.ts) · test: Literal-only api-proxy and allowlisted-IP ACL assertions (src/squid/config-sections.test.ts) · code: generateTlsSniGuardSection() emits tls_sni_guard_allowed_ip as dst -n (src/squid/ssl-bump-sni-guard.ts) · code: destinationAcl() emits dst -n for IP-literal upstream, broker splice and broker logging ACLs (src/squid/api-proxy-upstreams.ts) · test: Every emitted dst ACL carries -n for IPv4/IPv6 and SSL-bump modes (src/squid/api-proxy-upstreams.test.ts) · test: SNI guard allowed-IP ACL is numeric-only (src/squid/ssl-bump.test.ts) · test: src/squid-config-core.test.ts · doc: Squid IP exceptions and DNS lookups (docs/egress-filtering.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-11-17

### NET-009 — Network-isolation egress fails with HIER_NONE after the host accepts Tailscale routes

- **Boundary:** network · **Status:** workaround
- **Affects:** runner=any, runtime=docker, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Every CONNECT to an allowlisted API host fails with 503 TCP_TUNNEL:HIER_NONE and an empty server field (-:-) in network-isolation (topology) mode · The same workflow succeeds in host-access mode, or in isolation mode when no Tailscale step runs · Agent retries report 503 Service Unavailable from the model endpoint while the allowlist already contains the host
- **Discriminating conditions:** AWF runs with network isolation, so Squid egresses through the dual-homed awf-ext bridge and the host routing tables · A Tailscale step runs on the runner and accepts advertised subnet routes (--accept-routes), which add policy routes in table 52 consulted before the main table · An accepted subnet may capture Squid's traffic to a resolver or API destination via the tailnet interface · A policy denial (TCP_DENIED / 403) or an awf-net subnet collision (NET-006) is a different cause and does not match · The route-capture mechanism comes from one reporter's analysis; only the routing-acceptance change below was validated
- **Root cause:** In network-isolation mode AWF delegates egress to the host network stack and does not install or pin host policy routes. A Tailscale step that accepts advertised subnet routes inserts policy-routing entries ahead of the main table; the reporter suspected an accepted subnet captured Squid's outbound connections or name lookups into the tailnet interface. The earlier theory that a non-portable resolver such as 168.63.129.16 was the sole cause was not sufficient: the resolver-filtering change was merged and later reverted, and the failure persisted until route acceptance was disabled. The mechanism rests on one reporter's investigation.
- **Safe probe:** `ip rule show; ip route show table main; ip route show table 52` → Compare the policy rules and table 52 with the main routes; this is preliminary evidence, not proof that Squid's traffic is captured or unaffected. For each affected resolver and API destination IP, perform a host-side `ip route get <destination-ip> from <squid-awf-ext-ip> iif <awf-ext-host-bridge>` lookup using Squid's actual source address and ingress bridge; include any applicable policy marks. A tailnet interface in the result supports route capture, but packet marks, NAT and firewall rules can affect the actual path. No matching route or an absent table 52 alone does not rule out routing or other causes such as NET-002 and NET-006. These lookups send no traffic; redact routing details before sharing.
- **Action:** Before the AWF step, if policy permits, disable acceptance of advertised subnet routes with `tailscale set --accept-routes=false`, preserving other Tailscale preferences. Direct tailnet peer connectivity for private MCP servers was reported to keep working. Deployments requiring subnet routes or exit-node egress must use a policy-approved alternative; consult the network administrator about routes covering affected resolver and API destinations or an approved isolated runner. Do not reset unrelated Tailscale settings or bypass a required exit node. Keep the domain allowlist and DNS filtering unchanged, do not switch to a wildcard allowlist, and do not run AWF with extra host network capabilities to rewrite host routes. Report persistent HIER_NONE with redacted routing output instead of widening egress.
- **Related:** NET-002, NET-006, NET-001
- **Provenance:** issue: Isolation/topology mode with Tailscale returns Squid 503 HIER_NONE (closed as not planned) (https://github.com/github/gh-aw-firewall/issues/6704) · pull-request: Non-portable DNS filtering for Tailscale (necessary-but-insufficient, later reverted) (https://github.com/github/gh-aw-firewall/pull/6705) · pull-request: Preserve detected DNS resolvers in network isolation (https://github.com/github/gh-aw-firewall/pull/7499) · code: buildComposeNetworks() isolation topology with dual-homed Squid on awf-ext (src/compose-network.ts) · code: filterForNetworkIsolation() preserves detected resolvers (src/dns-resolver.ts) · test: Tailscale Magic DNS preserved in network-isolation mode (src/dns-resolver.test.ts) · doc: Network-isolation topology (docs/network-isolation-design.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-05-19

### NET-010 — Domain allowlist entry rejected before startup

- **Boundary:** network · **Status:** workaround
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** ports are not supported in domain entries · URL paths and queries are not supported in domain entries · unsupported scheme · user information is not supported
- **Discriminating conditions:** AWF rejects a --allow-domains or network.allowDomains entry during validation, before Squid starts · Entries containing a port, URL path or query, user information, or a non-HTTP(S) scheme are rejected on current main; before #11952 some could instead produce a non-matching ACL and a 403 (affected release range unknown) · HTTP and HTTPS prefixes are recognized case-insensitively and a single trailing slash is accepted
- **Root cause:** The supplied domain entry contains a scheme or URL component that cannot be represented as a Squid domain ACL. AWF rejects it during validation rather than starting with a non-matching rule.
- **Safe probe:** `awf --help | grep -E -- '--allow-domains|--allow-urls|--ssl-bump|--enable-host-access|--allow-host-ports'` → Compare the rejected entry in the startup error with the allowlist configuration and available options; redact sensitive details before sharing. Squid logs are not expected for this pre-start failure.
- **Action:** Use a specific bare domain or valid wildcard (optionally prefixed by http:// or https://), without a port, path, query or user information. For URL path filtering use --allow-urls with --ssl-bump. For a trusted HTTP/HTTPS host service on a non-standard port, allowlist its host and use --enable-host-access with --allow-host-ports; host access exposes services on permitted ports, so enable it only when appropriate. Keep egress filtering enabled.
- **Related:** NET-001
- **Provenance:** pull-request: Reject invalid domain allowlist forms and normalize scheme casing (https://github.com/github/gh-aw-firewall/pull/11952) · code: checkDomainSyntax() rejects schemes, paths, user information and ports (src/domain-validation.ts) · test: Rejected domain forms and case-insensitive protocol prefixes (src/domain-patterns.test.ts) · doc: Domain syntax and host-access options (docs/usage.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### NET-011 — awf-net remains after teardown because a topology-attached peer is still connected

- **Boundary:** network · **Status:** fixed
- **Affects:** runner=self-hosted, runtime=docker, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** AWF resources remain (network:awf-net). Lease retained · docker compose down cannot remove awf-net because the network is still in use after the agent, detection and safe outputs succeeded · An empty awf-net is left on a self-hosted runner after the MCP gateway container was stopped
- **Discriminating conditions:** AWF ran with network isolation and --topology-attach, so an external peer such as the MCP gateway was attached to awf-net outside Compose · The peer remained connected to awf-net while Compose tore the project down, then was stopped or removed by the caller, leaving an empty network · A runner-side cleanup check treats any leftover awf-* network as a failure without checking whether it has endpoints · A leftover network owned by another Compose project is NET-007, and --keep-containers intentionally retains the network and peers
- **Root cause:** Topology peers are attached to awf-net with docker network connect, but older teardown had no matching disconnect, so Compose could not remove the network while a peer was attached. Once the caller removed the peer, an empty awf-net remained and failed the runner's resource check. The failure was reported on one workflow-compiler/AWF/gateway version combination; the affected AWF release range is unverified. Current main force-disconnects each configured peer before compose down without removing the peer container, and afterwards removes awf-net only when inspection reports zero endpoints.
- **Safe probe:** `docker network inspect awf-net --format '{{len .Containers}}'` → Run after the AWF step. 0 on a leftover network indicates an empty orphan that current teardown should reclaim, so a failure points to older AWF or a teardown that was skipped. A positive count means endpoints are still attached, so inspect the container names rather than removing the network. No traffic is sent and no container environment or credentials are read; redact container names before sharing.
- **Action:** Use AWF source in which stopContainers() disconnects configured topology peers before compose down and removes an empty awf-net afterwards. Pass the same --topology-attach names to teardown, and do not disconnect or remove peers you do not own. If the network is still occupied, stop the owning peer first and only then remove an empty network; do not force-remove a network with live endpoints. A runner check that ignores empty awf-* networks is a separate caller-side change.
- **Related:** NET-007
- **Provenance:** issue: awf-net left behind after topology-attached peers (closed) (https://github.com/github/gh-aw-firewall/issues/12107) · pull-request: Detach topology peers before network teardown (https://github.com/github/gh-aw-firewall/pull/12118) · code: stopContainers() disconnects peers before compose down and reclaims an empty network in finally (src/container-stop.ts) · code: disconnectTopologyContainers() and removeEmptyTopologyNetwork() (src/topology.ts) · test: Peer disconnect ordering, missing peers, compose-down failure and keep-containers cases (src/container-stop.test.ts) · test: Disconnect tolerance and empty-network-only removal (src/topology.test.ts) · doc: Network-isolation topology (docs/network-isolation-design.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-11-26

### NET-012 — Plain-HTTP curl or wget fails in a network-isolated Compose agent because lowercase http_proxy is unset

- **Boundary:** network · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** curl or wget plain HTTP request fails before reaching Squid in a network-isolated agent · No Squid access.log entry exists for the failing plain-HTTP request while HTTPS through HTTPS_PROXY works
- **Discriminating conditions:** networkIsolation is enabled for a Compose agent, so the iptables DNAT fallback for port 80 is absent · The client ignores uppercase HTTP_PROXY for plain HTTP (curl and wget on common Linux distributions) · Standard Compose agents intentionally leave http_proxy unset and rely on DNAT; an unset http_proxy there is expected, not this defect · Squid still applies the domain allowlist: a 403 from Squid for a non-allowlisted domain is NET-001, not this defect
- **Root cause:** curl and wget ignore uppercase HTTP_PROXY for plain HTTP, and network isolation has no DNAT fallback to redirect port 80 to Squid. The agent environment now sets lowercase http_proxy to the same Squid URL as HTTP_PROXY only when networkIsolation is enabled for a Compose agent; the standard mode and NO_PROXY handling are unchanged.
- **Safe probe:** `grep -n 'http_proxy' src/services/agent-environment/proxy-environment.ts src/services/agent-environment-proxy.test.ts` → Confirm the checked-out source assigns environment.http_proxy from HTTP_PROXY under networkIsolation for Compose agents and that standard mode asserts it undefined; do not dump the container environment or send traffic.
- **Action:** Use source containing the networkIsolation http_proxy alias. Do not add direct egress, disable network isolation or bypass Squid; keep the destination on the domain allowlist and keep NO_PROXY limited to topology peers. Release versions containing the change are unknown.
- **Related:** NET-001, NET-004, NET-009
- **Provenance:** pull-request: Set lowercase http_proxy for network-isolated Compose agents (https://github.com/github/gh-aw-firewall/pull/13368) · code: networkIsolation branch sets environment.http_proxy = environment.HTTP_PROXY (src/services/agent-environment/proxy-environment.ts) · test: Isolated agents receive http_proxy; standard agents leave it unset (src/services/agent-environment-proxy.test.ts) · test: HTTP Connections: plain HTTP to an allowed domain succeeds via http_proxy and a non-allowed domain still fails (follow-up PR 13435) (tests/integration/protocol-support.test.ts) · doc: Proxy variables set automatically (docs/environment.md) · doc: Network-isolation topology (docs/network-isolation-design.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-06-17

### NET-013 — CONNECT to a non-TLS port is denied by Squid

- **Boundary:** network · **Status:** workaround
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** CONNECT tunnel to a host on a non-443 port returns 403 from the proxy · TCP_DENIED for a CONNECT request to a port outside the configured TLS ports
- **Discriminating conditions:** The client opens an explicit CONNECT tunnel through Squid to a port that is not 443 and not an exact configured HTTPS OTLP endpoint port · The destination is not the AWF API sidecar on one of its configured ports · Ordinary plain HTTP on allowed ports does not use CONNECT and is evaluated against the domain allowlist instead · A denial of a tunnel to an allowlisted domain on a non-TLS port is expected policy, not an allowlist or DNS defect
- **Root cause:** Squid cannot inspect the Host header inside a non-TLS CONNECT tunnel, so domain ACLs cannot govern it. The generated policy denies CONNECT !SSL_ports after the scoped exceptions for the AWF API sidecar and exact HTTPS OTLP host and port pairs. This closes a gap where non-TLS tunnels previously followed a more permissive path than port-443 CONNECT.
- **Safe probe:** `docker exec awf-squid awk '/TCP_DENIED/ && $6 == "CONNECT" { print $1, $3, $4, $6, $7, $8, $9 }' /var/log/squid/access.log | tail -20` → Shows denied CONNECT requests with their target host and port; a target port other than 443 and the configured sidecar or OTLP ports indicates this expected policy rather than a missing allowlist domain.
- **Action:** Use HTTPS on port 443 to an allowlisted domain, or plain HTTP through the proxy where the service permits it, instead of a non-TLS tunnel. Do not add wildcards, open extra ports or bypass Squid. If a legitimate TLS service on a custom port is needed, request an exact host and port policy change from the maintainers.
- **Related:** NET-001, NET-004
- **Provenance:** pull-request: Close non-TLS CONNECT policy gap (https://github.com/github/gh-aw-firewall/pull/13333) · code: Scoped API sidecar and OTLP CONNECT exceptions precede http_access deny CONNECT !SSL_ports (src/squid/port-acl-sections.ts) · code: deny-connect-non-tls-ports policy rule (src/squid/policy-rules/section-builders.ts) · test: Non-TLS CONNECT to an external host is not exempted when API ports are configured (src/squid/config-sections.test.ts) · test: Sidecar CONNECT exception is ordered before the non-TLS tunnel deny (src/squid/policy-manifest.test.ts) · doc: Why Squid restricts CONNECT separately from HTTP (docs/egress-filtering.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-06-17

### NET-014 — DNS fails in legacy-security mode with --dns-over-https because iptables-init omits the DoH flag

- **Boundary:** network · **Status:** fixed
- **Affects:** runner=any, runtime=docker, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Could not resolve host · Temporary failure in name resolution · getaddrinfo EAI_AGAIN inside the agent container with --legacy-security --dns-over-https
- **Discriminating conditions:** The run uses --legacy-security with --dns-over-https, so the agent is directed to the DoH sidecar at 172.30.0.40 · The AWF build predates the iptables-init environment fix, so the init container receives the sidecar IP but not AWF_DOH_ENABLED · Strict mode intentionally disables DNS-over-HTTPS and is not affected · Resolver failures with a build containing the fix or without --dns-over-https are a different cause, see NET-002
- **Root cause:** setup-iptables.sh selects its DoH filter and NAT rules only when both AWF_DOH_ENABLED=true and AWF_DOH_PROXY_IP are set. The legacy Docker iptables-init environment was built explicitly and forwarded only the sidecar IP, so the init container installed the ordinary trusted-resolver rules and dropped DNS to the sidecar by default policy.
- **Safe probe:** `docker logs awf-iptables-init 2>&1 | grep -Fo -e 'DNS-over-HTTPS mode: routing DNS through DoH proxy' -e 'Allow DNS to configured upstream servers'` → Run while containers are kept (--keep-containers). The DoH-mode line confirms the init container selected the sidecar rules. Its absence on a --legacy-security --dns-over-https run points to this defect; do not print the container environment or inspect output. Resolver failures with the line present need separate investigation, see NET-002.
- **Action:** Upgrade to a build containing github/gh-aw-firewall#13745 (merged on main 2026-12-23; release not verified). Until then, omit --dns-over-https in legacy mode. With DoH disabled, ordinary DNS uses the default trusted resolver list or the trusted resolvers configured with --dns-servers. Changing --dns-servers while DoH is enabled does not work around the defect. Do not disable DNS filtering or add the sidecar address to the host allowlist as a workaround.
- **Related:** NET-002
- **Provenance:** issue: Forward DNS-over-HTTPS mode to the init container (https://github.com/github/gh-aw-firewall/issues/13735) · pull-request: Forward DNS-over-HTTPS mode to the Docker iptables-init container (https://github.com/github/gh-aw-firewall/pull/13745) · code: iptables-init environment forwards AWF_DOH_ENABLED with AWF_DOH_PROXY_IP (src/services/iptables-init-service.ts) · code: DoH rules require both AWF_DOH_ENABLED and AWF_DOH_PROXY_IP (containers/agent/setup-iptables.sh) · code: Agent environment sets AWF_DOH_ENABLED and AWF_DOH_PROXY_IP (src/services/agent-environment/api-proxy-environment.ts) · test: Agent and iptables-init receive the same DoH mode and sidecar IP in legacy mode (src/services/doh-proxy-service.test.ts)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-06-30

### NET-015 — HTTPS-only allowlist entry is terminated or denied under --ssl-bump

- **Boundary:** network · **Status:** fixed
- **Affects:** runner=any, runtime=docker, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** TLS handshake or connection reset to a domain allowed with an https:// prefix when --ssl-bump is enabled, even though the CONNECT was accepted · A URL allowed by --allow-urls on an https://-prefixed domain is refused after decryption while the same unprefixed domain works
- **Discriminating conditions:** The run uses --ssl-bump (full inspection) and an --allow-domains or network.allowDomains entry with an explicit https:// prefix, plain or wildcard · The AWF build predates github/gh-aw-firewall#13901, so the HTTPS-only ACLs were omitted from the ssl_bump bump rules; affected release range unknown · Unprefixed domains, http://-only entries and guard-only mode (no --ssl-bump) are not affected by this cause · A 403 for a path outside --allow-urls on a bumped domain is expected URL-filter policy, not this defect
- **Root cause:** Full SSL Bump generated ssl_bump bump rules only for the unprefixed allowed_domains and allowed_domains_regex ACLs. HTTPS-only entries (allowed_https_only and allowed_https_only_regex) were allowed at CONNECT but reached ssl_bump terminate all, and decrypted requests are no longer CONNECT so no http_access rule recognised them. Current main adds the HTTPS-only ACLs to the bump rules before the terminal terminate, allows decrypted requests to them only when proto is HTTPS and after blocklist checks, and applies the --allow-urls filter to them when URL patterns are configured. HTTP-only restrictions, unprefixed behavior and guard-only mode are unchanged. Verified from the merged diff, generated-configuration tests and an integration test that requires a container runtime; the release containing it is unknown.
- **Safe probe:** `grep -nE '^(ssl_bump (bump|terminate)|acl bumped_https|http_access (allow|deny) .*bumped_https)' path/to/squid.conf` → On a fixed build with an https://-prefixed domain and --ssl-bump, an 'ssl_bump bump allowed_https_only' (or allowed_https_only_regex) line precedes 'ssl_bump terminate all'. Its absence while the domain is https://-prefixed points to this defect. Inspects emitted configuration only; no traffic is sent and no credentials or environment are read. Redact paths before sharing.
- **Action:** Upgrade to a build containing github/gh-aw-firewall#13901 (merged on main 2026-12-25; release not verified). Until then, list the domain without the https:// prefix when using --ssl-bump, accepting that the entry then also covers plain HTTP. Keep the allowlist as narrow as the original entry and add no wildcards or extra ports. Use --allow-urls only for domains whose paths must be restricted.
- **Related:** NET-001, NET-010
- **Provenance:** issue: SSL Bump terminates HTTPS-only allowlisted domains (https://github.com/github/gh-aw-firewall/issues/13890) · pull-request: Honor HTTPS-only domains and wildcards in SSL Bump rules (https://github.com/github/gh-aw-firewall/pull/13901) · code: generateSslSections() collects HTTPS-only ACLs and emits bumped_https access and URL-filter rules (src/squid/ssl-config-sections.ts) · code: generateSslBumpSection() emits ssl_bump bump for HTTPS-only ACLs before ssl_bump terminate all (src/squid/ssl-bump.ts) · test: Plain and wildcard HTTPS-only domains are bumped, URL-filtered and ordered after the blocklist (src/squid-config-ssl-bump.test.ts) · test: HTTPS-only plain and wildcard domains are inspected and the URL allowlist enforced (tests/integration/protocol-support.test.ts) · doc: SSL Bump and --allow-urls (docs/ssl-bump.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-12-31

## Boundary: auth

### AUTH-001 — Enterprise or Business Copilot target rejects the Authorization header prefix

- **Boundary:** auth · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=copilot, auth=github-token
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** 400 Bad Request: Authorization header is badly formatted · Copilot requests fail immediately against api.enterprise.githubcopilot.com or api.business.githubcopilot.com
- **Discriminating conditions:** The resolved Copilot target is the enterprise or business host, or GHES is detected (AWF_PLATFORM_TYPE=ghes, or GITHUB_SERVER_URL is neither github.com nor *.ghe.com) · A classic PAT or OAuth GitHub token is used (fine-grained github_pat_* tokens, GitHub App installation tokens such as ghs_* including Actions job tokens, and BYOK keys always use Bearer)
- **Root cause:** The enterprise and business Copilot targets require the 'token' Authorization prefix for classic PAT/OAuth tokens; AWF selects the prefix in copilotTargetRequiresGitHubTokenPrefix(), so a target or platform-type misdetection produces the wrong prefix.
- **Safe probe:** `awf --version && server_url=${GITHUB_SERVER_URL:-} && server_host=${server_url#*://} && server_host=${server_host%%/*} && echo "GITHUB_SERVER_URL host: ${server_host:-unset}" && echo "AWF_PLATFORM_TYPE is ghes: $([ "${AWF_PLATFORM_TYPE:-}" = ghes ] && echo yes || echo no)"` → Shows the AWF version, parsed server host, and whether AWF_PLATFORM_TYPE explicitly selects GHES. Never print token values or Authorization headers.
- **Action:** Confirm the target host and platform detection inputs (AWF_PLATFORM_TYPE, GITHUB_SERVER_URL) are set for the enterprise/GHES deployment so the documented prefix is selected. See docs/auth-matrix.md for the supported combinations; do not paste tokens into the diagnosis.
- **Related:** AUTH-002
- **Provenance:** doc: Provider: GitHub Copilot (docs/auth-matrix.md) · pull-request: Fine-grained PATs always use Bearer (https://github.com/github/gh-aw-firewall/pull/8038) · code: copilotTargetRequiresGitHubTokenPrefix() (containers/api-proxy/providers/copilot-auth.js) · test: containers/api-proxy/copilot-adapter-enterprise.test.js
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### AUTH-002 — API-proxy OIDC mode is configured but the Actions token request variables are missing

- **Boundary:** auth · **Status:** workaround
- **Affects:** runner=github-hosted, runtime=any, provider=any, auth=github-oidc
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** api-proxy reports that no OIDC token could be minted · Provider requests fail with 401 while AWF_AUTH_TYPE=github-oidc is set · ACTIONS_ID_TOKEN_REQUEST_URL is not available to the sidecar
- **Discriminating conditions:** AWF_AUTH_TYPE=github-oidc with AWF_AUTH_PROVIDER set · The workflow job does not declare permissions: id-token: write, or the lock file predates runner-to-sidecar propagation of the Actions OIDC variables
- **Root cause:** The sidecar mints the GitHub OIDC JWT itself, so it needs the Actions token-request variables forwarded to it; without permissions.id-token: write those variables never exist, and the agent is intentionally excluded from receiving them.
- **Safe probe:** `grep -n 'id-token' .github/workflows/<workflow>.lock.yml` → Shows whether the job declares permissions: id-token: write. Check configuration shape only - never print the token or perform a token exchange.
- **Action:** Declare permissions: id-token: write on the job and recompile the workflow so the Actions OIDC request variables reach the api-proxy sidecar. Never work around this by exposing those variables to the agent container or by widening the agent environment.
- **Related:** AUTH-003, SEC-001
- **Provenance:** doc: OIDC authentication (keyless credential exchange) (docs/authentication-architecture.md) · doc: OIDC providers (docs/auth-matrix.md) · code: Sidecar token provider (containers/api-proxy/github-oidc.js) · test: containers/api-proxy/providers/cloud-oidc-init.test.js
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### AUTH-003 — gh-aw-launched HTTP MCP GitHub server fails the OIDC boundary check

- **Boundary:** auth · **Status:** workaround
- **Affects:** runner=any, runtime=any, provider=github-mcp, auth=github-oidc
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** mcpg / HTTP MCP GitHub server returns 401 for github-oidc authentication · Gateway configuration contains no OIDC auth metadata · MCP GitHub tool calls fail while provider inference still works
- **Discriminating conditions:** The GitHub MCP server is configured as an HTTP MCP server with github-oidc auth · The lock file was compiled before the runner-to-gateway OIDC propagation fix, or the job lacks permissions: id-token: write
- **Root cause:** The Actions OIDC request variables must travel from the runner to the gh-aw-launched gateway, never through the AWF agent; stale lock files or a missing id-token permission break that path.
- **Safe probe:** `grep -n 'id-token\|github-oidc' .github/workflows/<workflow>.lock.yml` → Shows whether the compiled lock declares id-token: write and github-oidc auth metadata. Inspect shape only - no JWTs, headers, or token exchanges.
- **Action:** Recompile the workflow with a gh-aw version that enforces the runner-to-gateway OIDC path and declare permissions: id-token: write. Never edit lock files by hand and never forward the Actions OIDC variables into the agent container.
- **Related:** AUTH-002
- **Provenance:** issue: HTTP MCP github-oidc boundary (https://github.com/github/gh-aw/issues/50053) · pull-request: Enforce runner-to-gateway OIDC path (https://github.com/github/gh-aw/pull/50054) · doc: OIDC-authenticated MCP servers (docs/authentication-architecture.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### AUTH-004 — Primary API-proxy OIDC initialization races Squid readiness

- **Boundary:** auth · **Status:** fixed
- **Affects:** runner=github-hosted, runtime=any, provider=anthropic, auth=github-oidc
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Anthropic OIDC initialization fails until the API-proxy token retry · Agent exhausts early 503 retries while the API proxy has no token
- **Discriminating conditions:** The primary API-proxy sidecar starts before Squid is healthy · Actions OIDC configuration is present; missing id-token permission is AUTH-002, not this startup-ordering defect
- **Root cause:** OIDC initialization requires outbound access through Squid. Starting the primary API proxy before that proxy is healthy can leave it without a token until a later retry while agents already attempt requests.
- **Safe probe:** `node -e 'console.log(require("js-yaml").load(require("fs").readFileSync(process.argv[1],"utf8")).services["api-proxy"].depends_on)' path/to/docker-compose.yml` → Using the repository's installed js-yaml, project only the dependency mapping for squid-proxy condition service_healthy; never print the compose environment or use docker compose config. Source tests confirm the dependency survives model-routing configuration.
- **Action:** Use source with the primary API-proxy healthy-Squid dependency and regenerate Compose. Do not increase agent permissions, expose OIDC variables to the agent, or assume every 503 is an auth failure. This does not diagnose the dedicated enclave proxy or prove a released fixed version.
- **Related:** AUTH-002
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/10495 · code: src/services/api-proxy-service-config.ts · test: src/services/api-proxy-service-config.test.ts · test: src/compose-generator.test.ts · doc: docs/auth-matrix.md
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### AUTH-005 — API-proxy refuses an upstream response it cannot safely inspect for credential echoes

- **Boundary:** auth · **Status:** workaround
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Client receives 502 with error "Upstream response could not be safely inspected" · Client message "Unsupported upstream response content encoding" · Upstream response is aborted mid-stream with a request_error log event while the provider is healthy
- **Discriminating conditions:** The API proxy injected a credential into the request, so response masking is active · A body-bearing upstream response has a Content-Encoding other than identity, gzip, deflate or br, or a corrupt or truncated compressed body · This is a response-inspection failure, not a provider 401/403; do not rotate keys or change auth mode for it
- **Root cause:** The API proxy masks any injected credential value an upstream echoes in response bodies, headers or errors. It must decode body-bearing compressed responses to do so, and it fails closed with 502 rather than forwarding bytes it cannot inspect. An unsupported encoding or a damaged compressed body therefore surfaces as a proxy error even though the provider authenticated the request. Bodyless responses are not decoded or encoding-validated.
- **Safe probe:** `docker logs awf-api-proxy 2>&1 | grep -E 'request_error|Unsupported upstream response content encoding'` → Run while the containers are kept (--keep-containers). Matches show request_error events with credential-masked error text; compare the matched request's provider and path with the failing call. Do not print request headers, docker inspect output or the container environment.
- **Action:** Retry the request; a truncated or corrupt compressed body is usually transient. For a persistent unsupported encoding on a body-bearing response, have the client send Accept-Encoding limited to identity, gzip, deflate or br (the proxy already narrows the header for most requests) or report the provider and endpoint. Never disable masking, expose provider keys to the agent, or treat the 502 as an authentication failure. A shipped release containing this behavior is not verified here.
- **Related:** AUTH-002
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/11471 · code: containers/api-proxy/credential-protection.js · code: containers/api-proxy/upstream-http.js · test: containers/api-proxy/server.credential-isolation.test.js · test: containers/api-proxy/credential-protection.test.js · doc: Upstream credential-echo masking (docs/api-proxy-sidecar.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### AUTH-006 — Copilot /v1/decisions rejects a personal access token with a plain-text HTTP 400

- **Boundary:** auth · **Status:** workaround
- **Affects:** runner=any, runtime=any, provider=copilot, auth=github-token
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Copilot Decisions (evals) request using the reported fine-grained PAT returns HTTP 400 with a plain-text body containing "Personal Access Tokens are not supported for this endpoint" · A standalone gh-aw evals judge fails as an opaque "Decisions request failed (HTTP 400)" and the run stays green · The same 400 occurs for every model name, including invalid ones, because the token is rejected before model validation
- **Discriminating conditions:** The request targets the Copilot listener (port 10002) or the Copilot Decisions endpoint at api.githubcopilot.com/v1/decisions · The configured credential is a personal access token in COPILOT_GITHUB_TOKEN; the reported reproduction used a fine-grained PAT (github_pat_*), and classic PAT acceptance is unverified · The upstream response is a fully captured, decoded 4xx plain-text body; truncated or uninspectable bodies do not receive the reason code
- **Root cause:** In the reported reproduction, a fine-grained PAT configured as COPILOT_GITHUB_TOKEN was rejected by the Copilot /v1/decisions endpoint. AWF forwards the configured credential unchanged and does not exchange it for an OAuth or GitHub App token, so the upstream rejection is returned to the caller. The sidecar classifies a fully captured matching body as pat_unsupported in logs only. Classic PAT acceptance remains unverified. Standalone gh-aw evals run on the host runner outside AWF and cannot be fixed by proxy changes.
- **Safe probe:** `docker logs awf-api-proxy 2>&1 | grep -F '"event":"upstream_error_response"' | grep -F '"provider":"copilot"' | grep -E '"endpoint":"/v1/decisions([?"]|$)' | grep -F '"status":400' | grep -F '"reason_code":"pat_unsupported"'` → Run while containers are kept (--keep-containers). A match requires one upstream_error_response record from provider copilot with the /v1/decisions endpoint (optionally with a query string), status 400, and reason_code pat_unsupported. Compare only the path and status with the failing evals call. Do not print request headers, docker inspect output, or the container environment, and do not issue a Decisions request to test acceptance.
- **Action:** Do not switch models, change the Authorization prefix, or route through AWF as a remedy; the rejection precedes model validation. Use an authentication method the endpoint accepts (the Actions job token with copilot-requests: write is the only accepted credential observed, and only for one live request). Keep fine-grained PAT, classic PAT, OAuth, and GitHub App acceptance unverified until a maintainer confirms it. If the evals job runs outside AWF, the classification belongs in gh-aw's client, not the sidecar. Allowlisting api.githubcopilot.com only permits host egress and is not an authentication fix.
- **Related:** AUTH-001
- **Provenance:** pull-request: Clarify Copilot Decisions PAT support and rejection diagnostics (https://github.com/github/gh-aw-firewall/pull/11289) · pull-request: docs: clarify Copilot Decisions authentication and egress scope (https://github.com/github/gh-aw-firewall/pull/11310) · issue: evals: /v1/decisions rejects fine-grained PATs, and the opaque HTTP 400 hides why (https://github.com/github/gh-aw/issues/75637) · code: pat_unsupported reason classification (containers/api-proxy/upstream-log.js) · test: containers/api-proxy/server.decisions.test.js · test: containers/api-proxy/upstream-log.test.js · doc: /v1/decisions (evals) (docs/auth-matrix.md)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### AUTH-007 — Config-file apiProxy.auth.provider rejects openai although the runtime supports OpenAI native WIF

- **Boundary:** auth · **Status:** unresolved
- **Affects:** runner=any, runtime=any, provider=openai, auth=github-oidc
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** awf config validation reports that config.apiProxy.auth.provider must be one of azure, aws, gcp, anthropic, databricks (openai is absent from the list) · OpenAI native WIF works when AWF_AUTH_PROVIDER=openai is set in the environment but fails when the same value is set through the AWF config file
- **Discriminating conditions:** apiProxy.auth.type is github-oidc in the AWF config file · apiProxy.auth.provider is set to openai · The failure is schema validation of the config file; the environment-variable path is not affected by this schema enum
- **Root cause:** The canonical config schema (docs/awf-config.schema.json) enumerates apiProxy.auth.provider as azure, aws, gcp, anthropic, and databricks (databricks was added later; openai is still missing); src/awf-config-schema.json is the generated runtime-validation copy. validateAwfFileConfig() runs validateWithSchema() before any mapping, so a config file selecting openai is rejected even though the sidecar's cloud-oidc-init provider and the openai-credential-env agent routing accept AWF_AUTH_PROVIDER=openai.
- **Safe probe:** `node -p 'JSON.stringify(require("./src/awf-config-schema.json").properties.apiProxy.properties.auth.properties.provider.enum)'` → Prints ["azure","aws","gcp","anthropic","databricks"] on a checkout that lacks openai in the schema enum. This reads only the bundled schema and never prints environment values, tokens, or Authorization headers.
- **Action:** Use the environment-variable form (AWF_AUTH_TYPE=github-oidc, AWF_AUTH_PROVIDER=openai, with AWF_AUTH_OPENAI_IDENTITY_PROVIDER_ID and AWF_AUTH_OPENAI_SERVICE_ACCOUNT_ID) until the schema enum is extended. The fix belongs in the canonical docs/awf-config.schema.json; run npm run generate:schema to update src/awf-config-schema.json, and add schema tests. This fix is not verified here. Do not put the OpenAI IDs into the agent environment or edit the generated runtime schema directly.
- **Related:** AUTH-002
- **Provenance:** pull-request: Add OpenAI workload identity federation to the API proxy (https://github.com/github/gh-aw-firewall/pull/11364) · code: src/awf-config-schema.json · code: src/config-file.ts · code: containers/api-proxy/providers/cloud-oidc-init.js · doc: docs/auth-matrix.md#openai-native-workload-identity-federation
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-01-31

### AUTH-008 — Azure, AWS, GCP or Databricks OIDC is configured but the API-proxy adapter does not bind it to its upstream

- **Boundary:** auth · **Status:** workaround
- **Affects:** runner=any, runtime=any, provider=any, auth=github-oidc
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Provider requests fail with 404 "OpenAI proxy not configured" (or the equivalent not-configured response) although AWF_AUTH_TYPE=github-oidc and AWF_AUTH_PROVIDER=azure, aws, gcp or databricks are set · The api-proxy logs cloud_oidc_not_bound (info) for an unselected adapter or a target that does not match the selected origin, or cloud_oidc_target_refused (warn) for a selected target refused by first-party or Databricks workspace-origin checks
- **Discriminating conditions:** AWF_AUTH_PROVIDER is azure, aws, gcp or databricks (native openai and anthropic workload identity are not affected) · The adapter is left at its default upstream, uses a refused first-party host (api.openai.com, api.anthropic.com, *.githubcopilot.com, copilot-api.*.ghe.com), or its origin does not match the selected cloud target; these cases prevent OIDC initialization but do not by themselves disable an available static credential · For Databricks, a selected adapter target must have at least one explicit target configured, and every explicit target, including COPILOT_PROVIDER_BASE_URL, must match the AWF_AUTH_DATABRICKS_HOST origin; only this selected-target workspace refusal emits cloud_oidc_target_refused and disables static-key fallback · This is a configuration-shape problem, not a token-exchange or Actions permission failure; do not change id-token permissions or rotate credentials for it
- **Root cause:** The sidecar attaches cloud-issued OIDC credentials only to an adapter whose upstream is the explicitly configured cloud target, so a cloud token is never sent to a first-party provider host. resolveCloudOidcProviders() first checks adapter selection: an adapter that does not opt in (allowCloudOidc), or whose target origin does not match the selected origin, logs cloud_oidc_not_bound and does not initialize cloud OIDC; an available static credential remains usable. A selected target on a refused first-party host logs cloud_oidc_target_refused. GCP is the exception: with no explicit target it remains available to the default Gemini and Vertex endpoints. Databricks has no default-endpoint exception: after adapter selection, it requires at least one explicit target and every explicit target, including COPILOT_PROVIDER_BASE_URL, to match the AWF_AUTH_DATABRICKS_HOST origin. A selected Databricks target that reaches this workspace-origin check and fails it logs cloud_oidc_target_refused and disables static-key fallback.
- **Safe probe:** `docker logs awf-api-proxy 2>&1 | grep -E 'cloud_oidc_not_bound|cloud_oidc_target_refused'` → Run while the containers are kept (--keep-containers). cloud_oidc_not_bound indicates the adapter was not selected or its target did not match the selected origin; cloud_oidc_target_refused indicates a selected target was rejected by the first-party or Databricks workspace-origin check. Do not print request headers, docker inspect output or the container environment.
- **Action:** Set the upstream for the adapter that should use the cloud credential (for example COPILOT_PROVIDER_BASE_URL for Azure BYOK, or an OPENAI_API_TARGET / ANTHROPIC_API_TARGET target) to the cloud origin. Gemini and Vertex targets, including their no-explicit-target exception, apply only to GCP. Databricks requires at least one explicit OpenAI, Anthropic, or Copilot target, and every explicit target including COPILOT_PROVIDER_BASE_URL must match the AWF_AUTH_DATABRICKS_HOST origin; it has no Gemini/Vertex default-target exception. Do not point cloud OIDC at a first-party provider host. Native OpenAI and Anthropic workload identity use AWF_AUTH_PROVIDER=openai or anthropic instead. Never work around this by exposing the Actions OIDC variables or exchanged credentials to the agent. A shipped release containing this behavior is not verified here.
- **Related:** AUTH-002
- **Provenance:** pull-request: api-proxy: bind cloud OIDC credentials to the configured upstream (https://github.com/github/gh-aw-firewall/pull/12000) · code: containers/api-proxy/providers/cloud-oidc-init.js · test: containers/api-proxy/providers/cloud-oidc-init.test.js · doc: docs/api-proxy-sidecar.md#cloud-oidc-target-binding · doc: docs/auth-matrix.md#cloud-oidc-target-binding
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### AUTH-009 — AWS OIDC-signed Bedrock Runtime requests return 403 because the SigV4 credential scope used the wrong service name

- **Boundary:** auth · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=aws, auth=github-oidc
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Bedrock Runtime responds HTTP 403 with "Credential should be scoped to correct service: 'bedrock'" while the STS AssumeRoleWithWebIdentity exchange succeeds · Every signed request to bedrock-runtime.<region>.amazonaws.com fails with 403 when AWF_AUTH_TYPE=github-oidc and AWF_AUTH_PROVIDER=aws are set
- **Discriminating conditions:** AWF_AUTH_TYPE=github-oidc and AWF_AUTH_PROVIDER=aws, with AWF_AUTH_AWS_ROLE_ARN and AWF_AUTH_AWS_REGION set · The api-proxy signs the request with a SigV4 credential scope whose service segment is bedrock-runtime (for example <date>/<region>/bedrock-runtime/aws4_request), built before the signing-service fix · The upstream host is the exact regional Bedrock Runtime host, so the failure is in the signature scope rather than target binding or token exchange · Reproduces on AWF builds that predate the signing-service fix; it is not caused by id-token permissions or by a missing ACTIONS_ID_TOKEN_REQUEST_* variable
- **Root cause:** The AWS OIDC signer passed service 'bedrock-runtime' to signAwsRequest, and aws-sigv4.js defaulted to the same value. Bedrock Runtime's SigV4 signing name is 'bedrock' (the endpoint host stays bedrock-runtime.<region>.amazonaws.com), so the credential scope was rejected. Pull request #12919 changed the provider and signer default to 'bedrock' and kept the exact-host check on bedrock-runtime.<region>.amazonaws.com.
- **Safe probe:** `docker logs awf-api-proxy 2>&1 | grep 'upstream_error_response'` → After reproducing the request while containers are kept (--keep-containers), inspect the upstream_error_response record's status and redacted response body. A 403 stating the credential should be scoped to service 'bedrock' points to the signing scope. Do not print request headers, Authorization values, docker inspect output, or the container environment.
- **Action:** Upgrade to an AWF build that includes the signing-service fix (pull request #12919). Do not change id-token permissions or rotate AWS credentials for this error. If the 403 persists, compare the redacted AWS response with the deployed AWF version and source: the signer must use service 'bedrock' for the bedrock-runtime.<region>.amazonaws.com endpoint. Do not log or inspect Authorization headers or credential values.
- **Related:** AUTH-008
- **Provenance:** issue: api-proxy AWS OIDC: SigV4 uses service "bedrock-runtime", Bedrock rejects it (https://github.com/github/gh-aw-firewall/issues/12912) · pull-request: Use the correct SigV4 service for Bedrock Runtime (https://github.com/github/gh-aw-firewall/pull/12919) · code: AwsOidcTokenProvider.signRequest() signs with service 'bedrock' (containers/api-proxy/aws-oidc-token-provider.js) · code: signAwsRequest() default service is 'bedrock' (containers/api-proxy/aws-sigv4.js) · test: Expects Credential scope .../bedrock/aws4_request (containers/api-proxy/aws-sigv4.test.js) · doc: docs/auth-matrix.md#aws-sts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

## Boundary: ci

### CI-001 — gh-aw safe-output step fails because the emitted payload violates the declared contract

- **Boundary:** ci · **Status:** workaround
- **Affects:** runner=github-hosted, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** safe output validation failed in the workflow run · The agent job succeeds but the safe-output collection step exits non-zero · create-pull-request rejected: file not in allowed-files
- **Discriminating conditions:** The workflow declares safe-outputs in its .md source · The failure occurs in the post-agent safe-output step, not inside the AWF sandbox
- **Root cause:** Safe outputs are validated against the compiled contract (max counts, labels, title prefix, allowed-files); an agent that writes outside that contract fails the step rather than the GitHub API call.
- **Safe probe:** `gh aw logs <workflow-name>` → Shows the safe-output validation error and which declared constraint was violated.
- **Action:** Fix the workflow .md source (safe-outputs constraints or prompt) and recompile with gh aw compile; never hand-edit the .lock.yml. Widening permissions is not a fix for a contract violation.
- **Provenance:** doc: AWF in GitHub Actions (docs/github_actions.md) · doc: Debugging agentic workflows (.github/skills/debugging-workflows/SKILL.md) · test: Compiled workflow contract checks (scripts/ci/ready-for-aw-workflows.test.ts)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

### CI-002 — Compiler-owned enclave gateway is unavailable or violates the handoff contract

- **Boundary:** ci · **Status:** workaround
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Enclave initialize returns 503 backend_unavailable · AWF host gateway readiness fails before primary-agent startup
- **Discriminating conditions:** The compiler launches mcpg and hands AWF the private enclave endpoint and gateway identity · Only documented retryable backend_unavailable responses qualify for bounded initialize retries; other auth, protocol or tool-contract failures are terminal · Host handshake readiness does not establish guest network or workload success
- **Root cause:** The compiler-owned backend can still be coming up, or the compiled gateway identity/tools/protocol contract can differ from AWF's expected contract. The exact bounded AWF-host phase/code is needed to distinguish these causes.
- **Safe probe:** `jq '.diagnostic.enclaveStartup' path/to/protected/startup.json` → Inspect the projected awf-host readiness phase, code, HTTP status, attempts and checklist. Preserve not-attempted stages; a separate harness handshake or healthy broker is not AWF-host readiness.
- **Action:** Match compiler, AWF and mcpg contracts using checked-in lock metadata and current integration docs. Static entries require the documented gateway spec floor; dynamic repository admission requires mcpg v0.4.18 or newer because earlier duration decoding used nanoseconds. Preserve the bounded retry deadline and terminal failures; do not bypass the gateway or infer that a larger timeout fixes a contract mismatch.
- **Related:** AUTH-003
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/9488 · code: src/enclave/gateway.ts · test: src/enclave/gateway.test.ts · test: src/enclave/github-gateway.test.ts · doc: docs/enclaves-architecture.md#topology-and-readiness
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-06-12

### CI-003 — Cloud Hypervisor regression admission rejects a regional Actions OIDC endpoint

- **Boundary:** ci · **Status:** fixed
- **Affects:** runner=github-hosted, runtime=cloud-hypervisor, provider=any, auth=github-oidc
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** cloud-hypervisor-enclave-admission-token-acquisition · Cloud Hypervisor regression profiles reject before broker startup
- **Discriminating conditions:** The authorized ordinary-workflow regression profile uses a regional HTTPS endpoint within .actions.githubusercontent.com · Older code accepts only the previously recognized Actions endpoint form · An earlier admission guard expected reusable-job OIDC claims that an ordinary workflow job does not present; current code requires the signed workflow_ref, workflow_sha, job_workflow_ref and job_workflow_sha to match the regression workflow at the compiled commit and rejects a differing (reusable) job workflow identity · An old aggregate admission failure without a subreason does not prove this was its cause
- **Root cause:** The regression admission token acquisition guard was narrower than valid regional GitHub Actions OIDC endpoint shapes, so otherwise eligible runs could fail before broker or engine startup.
- **Safe probe:** `jq '.diagnostic.earlyFailure' path/to/protected/startup.json` → Use only the existing allowlisted admission subreason and source/workflow profile metadata. Do not read, decode, print or exchange the Actions token or request URL. Historical aggregate reasons remain unknown.
- **Action:** Use source containing regional endpoint validation and finite admission subreasons with the exact signed ordinary-workflow profile. Keep HTTPS namespace, signature, claims, source pins, runtime, artifact and storage requirements. Let AWF create its work directory so a harness-owned directory does not create secondary cleanup rejection. Hosted acceptance remains separate.
- **Related:** AUTH-002, RT-004
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/11192 · pull-request: https://github.com/github/gh-aw-firewall/pull/11223 · code: src/enclave/cloud-hypervisor-conformance-acceptance.ts · test: src/cloud-hypervisor/runtime-validation.test.ts · test: scripts/ci/enclave-agent-regression.test.ts · doc: docs/cloud-hypervisor-foundation.md
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-06-12

### CI-004 — Enclave regression fails after a successful invocation at a finalization gate

- **Boundary:** ci · **Status:** fixed
- **Affects:** runner=github-hosted, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** AWF_ENCLAVE_REGRESSION_FINALIZATION · Enclave agent regression fails although the invocation result validated
- **Discriminating conditions:** The finalization record has resultValidated: true and primaryFailure.gate is a finalization gate other than result · Older code deleted the harness audit directory with AWF work-directory shutdown, so audit validation could fail after a successful invocation · An old aggregate failure without a finalization record does not identify the failing gate
- **Root cause:** Finalization previously conflated result validation with AWF stop/exit, audit retention, audit schema/invocation checks and cleanup, and shutdown could remove the audit before validation. The failing gate was therefore hidden behind one aggregate error.
- **Safe probe:** `jq '{checks, primaryFailure, secondaryFailures, resultValidated}' path/to/protected/finalization.json` → Read the first failed gate (primaryFailure) separately from later secondaryFailures; each carries a closed gate and reason code. Startup and invocation evidence are exported independently, and a missing finalization.json is unknown, not success.
- **Action:** Use source that retains audit outside the AWF work directory and emits the bounded finalization record. Fix the gate named by primaryFailure; treat secondary failures (for example cleanup) as separate causes. Do not relax audit, ownership or cleanup checks, and do not retain raw exception text or audit payloads. Hosted acceptance remains separate.
- **Related:** CI-002, CI-003
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/11194 · code: scripts/ci/run-enclave-agent-regression.js · code: scripts/ci/collect-enclave-smoke-debug.cjs · test: scripts/ci/collect-enclave-smoke-debug.test.ts · test: scripts/ci/enclave-agent-regression.test.ts · doc: docs/cloud-hypervisor-foundation.md
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-06-12

### CI-005 — Daily agent regression rejects an exit-0 run at a completion or routing evidence gate

- **Boundary:** ci · **Status:** fixed
- **Affects:** runner=github-hosted, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** AWF-REGRESSION-COMPLETE not found although the agent exited 0 · Codex routing evidence rejected after successful inference
- **Discriminating conditions:** The agent exit code is 0 but the host-side evidence gate (completion marker or Codex routing audit) fails · Older code required the marker on its own line without tolerating a preceding terminal control sequence, and required token-usage records that can be absent after successful inference · An old aggregate failure without marker-check.json or codex-routing.json status/diagnostics does not identify the failing gate
- **Root cause:** Success evidence was coupled to terminal output formatting (a cursor-show sequence prefixed the marker line) and to token-usage records. The gates now require an exact standalone LF/CRLF marker line and, for Codex, a persisted api-proxy audit with an HTTP 2xx upstream status or WebSocket 101 handshake.
- **Safe probe:** `jq -s '{marker: (.[0] | {proof, response, completion}), routing: (.[1] | {status, diagnostics, requests})}' path/to/protected/marker-check.json path/to/protected/codex-routing.json` → Read the bounded marker proof/response and completion classifications together with Codex routing status, diagnostics and projected requests. Raw private log bytes are not retained, so historical failures remain unknown.
- **Action:** Use source that emits the marker on its own line and collects marker-check.json and the routing audit projection. Fix the classified gate; do not loosen exact marker, proof/response or nonzero-exit checks, and do not accept start/close events as routing success. Hosted acceptance remains separate.
- **Related:** CI-004
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/11158 · pull-request: https://github.com/github/gh-aw-firewall/pull/11191 · code: scripts/ci/collect-agent-regression-evidence.cjs · code: scripts/ci/run-agent-regression-guest.sh · test: scripts/ci/collect-agent-regression-evidence.test.ts · test: scripts/ci/agent-runtime-regression.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-06-12

### CI-006 — Claude enclave agent exits 1 before initialization with an invalid launch option

- **Boundary:** ci · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=anthropic, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Claude enclave agent exit 1 before stream initialization · classification unknown-option or invalid-option-value in enclave startup diagnostics
- **Discriminating conditions:** The Claude enclave fails before initialization, not by timeout · Older code passed --permission-prompts auto, which Claude Code 2.1.280 rejects, and omitted unattended shell/file approvals · Only the bounded classification is retained; raw stderr, prompts and model output are not
- **Root cause:** The launch policy used a permission-prompts value rejected by the installed Claude Code CLI and the production environment builder did not supply the fixed unattended approvals, so the process failed at argument parsing.
- **Safe probe:** `jq '.session.claudeStartupFailure.classification // "unknown"' path/to/protected/diagnostics.json` → Read the finite Claude session classification (unknown-option, invalid-option-value, missing-option-value, invalid-settings, invalid-mcp-config or unknown). A classification identifies a configuration class, not the offending value; absence is unknown, not success.
- **Action:** Use source whose trusted child-environment builder fixes the policy (host default; none with a closed Read/Write/Edit/Bash/Glob/Grep allowlist for unattended runs). Do not allow request-controlled policy or broad environment passthrough. Hosted acceptance remains separate.
- **Related:** CI-004
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/11222 · code: containers/enclave/agent-entrypoint.py · test: src/enclave/claude-unattended.test.ts · test: src/enclave/agent-entrypoint-stream.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-06-12

### CI-007 — Prestarted enclave gateway cannot resolve the private enclave service after network attachment

- **Boundary:** ci · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Enclave regression stops at gateway attachment before the agent starts · Smoke enclave job times out because the gateway cannot resolve awf-enclave-mcp · Host preflight gateway-attachment fails at network-membership
- **Discriminating conditions:** The compiler-launched mcpg container started on Docker's default bridge and AWF later attached it to the private awf-enclave-mcp-control network · The gateway resolver does not use Docker's private-network service discovery, so AWF validates exact network membership and writes the awf-enclave-mcp alias into the gateway's /etc/hosts · Older code used sed -i, which renames over Docker's bind-mounted /etc/hosts and fails; the current code rewrites the existing inode · A failed mapping is fail-closed and detaches the gateway; it is distinct from a retryable 503 backend_unavailable
- **Root cause:** The prestarted gateway's resolver cannot see the AWF-created private network alias, and the first hosts-file update could not replace Docker's bind-mounted /etc/hosts. Without the alias, initialize could not reach the enclave MCP server.
- **Safe probe:** `jq '.diagnostic.enclaveStartup.hostPreflight' path/to/protected/startup.json` → Find the gateway-attachment preflight and the phase that failed (contract, identity, network-connect or network-membership). The protected record does not retain the raw error message; pair a network-membership failure with separate run-symptom or source evidence of the gateway-resolution failure. Network-membership failure alone is insufficient; an absent record is unknown, not success. Do not read container environments.
- **Action:** Use AWF source that validates exact control-network membership and an IPv4 server address, then rewrites the gateway hosts entry in place, keeping identity checks and disconnect-on-failure. Do not widen the network, skip membership validation or extend timeouts. Hosted acceptance remains separate.
- **Related:** CI-002
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/11393 · pull-request: https://github.com/github/gh-aw-firewall/pull/11472 · code: src/enclave/gateway.ts · test: src/enclave/gateway.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-02-12

### CI-008 — Agentic workflow fails in pre-agent setup before the engine starts

- **Boundary:** ci · **Status:** fixed
- **Affects:** runner=github-hosted, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Agentic workflow reports an engine crash or incomplete result although the agent never started · Install GitHub Copilot CLI step fails after repeated HTTP 504 responses while downloading the checksum manifest · Smoke workflow exhausts its execution timeout during a cold local Docker image build · AWF invocation combines a compiler-pinned image manifest with --build-local · Maintenance workflow npm ci fails certificate verification against a blocked package mirror
- **Discriminating conditions:** The failure occurs in a setup step (installer download, local image build, dependency install, awf image selection) before the timed engine execution; the agent exit code is absent rather than nonzero · Cold local image builds share the engine execution budget when image preparation is not a separate step · Maintenance workflows listed in publishedAwfWorkflowLockFiles must keep the compiler-selected AWF binary and digest-pinned images; local validation workflows keep --build-local · Only curl download failures of the Copilot installer are retried; checksum, version and installation errors fail immediately · A job-level timeout, an installer 504 and a blocked package host are different causes that share the symptom of no agent output
- **Root cause:** Setup work was coupled to the timed agent execution or to an incompatible AWF image mode. Smoke workflows now prepare run-tagged local images in a separate 35-minute step and select them with --image-registry awf-smoke --image-tag "${AWF_SMOKE_IMAGE_TAG:?}" --skip-pull; maintenance workflows in the published-release list preserve the compiler-pinned binary and images instead of --build-local; the Copilot installer is retried up to three times on curl download failures only; and the Test Quality Improver prepares root dependencies from the public registry before sandbox startup.
- **Safe probe:** `grep -n -e '--build-local' -e 'install_awf_binary' -e 'Build local AWF smoke images' .github/workflows/<workflow>.lock.yml` → Classify the failing step first: installer download, local image preparation, dependency install, or awf image selection. A published-release maintenance workflow should show install_awf_binary and no --build-local; a prepared-image smoke workflow should show a separate Build local AWF smoke images step before execution. Match the failing run's step name from existing run metadata; absent evidence of the failing step is unknown.
- **Action:** Use source whose lock was regenerated and post-processed so the affected workflow is in the correct group (published release, prepared smoke images, or retried installer). Fix the classified setup step; do not widen the network allowlist, loosen checksum or version pins, add --build-local to a published-release workflow, or raise the execution timeout to absorb image builds. Hosted acceptance remains separate.
- **Related:** CI-001
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/11317 · pull-request: https://github.com/github/gh-aw-firewall/pull/11318 · pull-request: https://github.com/github/gh-aw-firewall/pull/11314 · pull-request: https://github.com/github/gh-aw-firewall/pull/11311 · pull-request: https://github.com/github/gh-aw-firewall/pull/11383 · pull-request: https://github.com/github/gh-aw-firewall/pull/11473 · pull-request: https://github.com/github/gh-aw-firewall/pull/11569 · pull-request: https://github.com/github/gh-aw-firewall/pull/11558 · pull-request: https://github.com/github/gh-aw-firewall/pull/11326 · code: scripts/ci/build-smoke-images.sh · code: scripts/ci/workflow-patches/network-and-install.ts · code: scripts/ci/workflow-patches/engine-lifecycle.ts · test: scripts/ci/smoke-image-preparation.test.ts · test: scripts/ci/copilot-token-optimizer-workflow.test.ts · test: scripts/ci/apply-general-workflow-patches.test.ts · test: scripts/ci/refactoring-scanner-workflow.test.ts · test: scripts/ci/test-quality-improver-workflow.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-02-12

### CI-009 — Supply-chain PR-image scan is cancelled at its job timeout during a slow package-mirror build

- **Boundary:** ci · **Status:** workaround
- **Affects:** runner=github-hosted, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Supply Chain Scan image-scans job cancelled after exhausting its 40-minute timeout · PR-image scan stops during a container image build rather than at a Grype High/Critical finding · Slow apt index or package downloads dominate a build-tools image layer
- **Discriminating conditions:** The failure is a job-level timeout or cancellation in a PR-image scan job, not a scanner finding: the build-tools build may complete and Grype may run before the job is cancelled during the next image build · Older workflow code built all nine PR images sequentially in one job sharing a single 40-minute budget · Current code runs three PR-image shards (build-tools + enclave-agent, agent, and six service images), each with a 60-minute budget; published-image CVE and license scans keep 40 minutes · enclave-agent must share a shard with build-tools because it consumes the exact locally built base image · A slow mirror, a cache-export failure and a blocking High/Critical vulnerability are different causes that must be classified from the failing step
- **Root cause:** Package retrieval from a slow mirror consumed most of one shared 40-minute budget (the originating PR measured a 36-minute build-tools layer), so the remaining image builds were cancelled. Sharding gives each independent set of images its own budget and runner; it does not make the upstream mirror faster, and no hosted run has yet shown the 60-minute budgets are sufficient under a slow mirror.
- **Safe probe:** `grep -n -e 'scan: pr-' -e 'timeout:' -e 'images:' .github/workflows/supply-chain-scan.yml` → The command checks workflow topology only: current source lists pr-toolchain, pr-agent and pr-services with a 60-minute timeout. From existing run metadata and bounded build-log timing evidence, confirm cancellation at the job limit and distinguish package retrieval, compilation, cache export and Grype execution within the combined build-and-scan step. Match the slow-mirror cause only when apt index or package-download timings show that retrieval consumed most of the shared 40-minute budget. Cancellation without a Grype finding alone is insufficient; absent timing or cancellation-reason evidence leaves the cause unknown.
- **Action:** Use source with the sharded PR-image matrix. Fix the classified step; do not disable or downgrade the blocking High/Critical gate, merge shards in a way that separates enclave-agent from build-tools, ignore cache-export failures, or raise one shared timeout to absorb all builds. Hosted acceptance remains separate; a repeat timeout at 60 minutes is new evidence, not covered by this finding.
- **Related:** CI-008
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/11399 · code: .github/workflows/supply-chain-scan.yml · test: scripts/ci/docker-registry-ci.test.ts · doc: docs/INTEGRATION-TESTS.md#ci-image-retrieval
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-02-12

### CI-010 — Codex enclave exits 0 but its shell tool fails in nested bubblewrap

- **Boundary:** ci · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=openai, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** bwrap: Failed to make / slave: Operation not permitted · Codex enclave agent exit 0 with failure category result-empty · Codex inference succeeds but the diagnostic shell command never runs
- **Discriminating conditions:** The engine is Codex and the pinned CLI (0.159.3 in the enclave image) runs its default nested sandbox inside the hardened enclave · The CLI exit code is 0 and inference succeeded, but no schema-valid result reaches /awf/out, so the invocation fails with the canonical result-empty category · Older launches omitted the trusted external-sandbox opt-in, so the enclave entrypoint did not add --dangerously-bypass-approvals-and-sandbox · Raw bwrap text is not retained in diagnostics; only the finite failure category is, so an old aggregate failure alone does not identify this cause
- **Root cause:** Codex's default nested bubblewrap sandbox cannot run inside the already hardened, zero-capability enclave, so its shell tool fails while the CLI still exits 0. The fix makes AWF the sole owner of the execution policy: the shared provider environment sets AWF_ENCLAVE_AGENT_CODEX_BYPASS_APPROVALS=true for Docker, gVisor and Cloud Hypervisor, and the entrypoint then runs codex exec with --dangerously-bypass-approvals-and-sandbox. Task text, request fields and ambient environment cannot select or override it.
- **Safe probe:** `jq '{failure: .session.failure, engineResults: [.session.events[]? | select(.event == "engine-result") | {event, exitCode}], dropped: .session.dropped}' path/to/protected/diagnostics.json` → For a Codex enclave, an observed engine-result with exitCode 0 and a result-empty failure is consistent with this failure mode, but also occurs for other missing-output failures; it does not establish a nested-bubblewrap cause or successful inference. Corroborate the affected launch's missing trusted external-sandbox opt-in before selecting this finding. Missing engine-result evidence, including events dropped by the retention limit, leaves the engine outcome unknown. The projection contains only allowlisted metadata, never raw engine output or bwrap text.
- **Action:** Use source whose shared provider environment sets the trusted bypass flag and whose entrypoint inserts --dangerously-bypass-approvals-and-sandbox. Keep the outer confinement (non-root identity, zero capabilities, no-new-privileges, read-only root and seed, bounded noexec writable paths, proxy-only network) and keep treating a missing or invalid /awf/out result as a failure even when the CLI exits 0. Do not accept a result-empty run as success and do not let a task or request field select the policy. Hosted acceptance remains separate.
- **Related:** CI-004, CI-006
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/11190 · pull-request: https://github.com/github/gh-aw-firewall/pull/11224 · code: containers/enclave/agent-executor/agent-provider-environment.js · code: containers/enclave/agent-entrypoint.py · test: src/enclave/agent-provider-environment.test.ts · test: src/enclave/agent-entrypoint-engine-policy.test.ts · doc: docs/enclaves-architecture.md
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-02-12

### CI-011 — Daily primary-agent regression fails at the guest credential or Codex invocation contract

- **Boundary:** ci · **Status:** fixed
- **Affects:** runner=github-hosted, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Copilot credential is not isolated · Copilot placeholder contract is unavailable · Codex regression stalls on inherited stdin · Codex attempts direct OpenAI inference with a placeholder credential under Cloud Hypervisor or NVX
- **Discriminating conditions:** The failure occurs in the primary-agent regression guest before a proof/response can be validated, not at the later completion or routing evidence gate · Older Copilot guest checks compared credential variables with the log-redacted placeholder text instead of the canonical COPILOT_PLACEHOLDER_TOKEN, so the intended placeholder was rejected before inference · Older Codex invocations inherited an open stdin and selected no explicit provider, so Codex stalled under Docker or used the default OpenAI endpoint with a placeholder credential under Cloud Hypervisor and NVX · The pinned Codex CLI is 0.159.3; other versions are unknown
- **Root cause:** The shared guest harness encoded the Copilot placeholder as a duplicated, log-redacted literal and invoked Codex without closing stdin or pinning its Responses provider to the AWF sidecar. The guest now loads the compiled canonical placeholder constant and accepts only an absent, empty or exact-placeholder value for all three Copilot credential variables, and runs Codex with stdin closed and an explicit awf provider (sidecar base URL, placeholder key, WebSocket support) so both transports use the sidecar and real credentials stay in the proxy.
- **Safe probe:** `grep -n -e 'COPILOT_PLACEHOLDER_TOKEN' -e 'model_provider' -e 'dev/null' scripts/ci/run-agent-regression-guest.sh` → Source that contains the canonical placeholder load, the explicit awf provider selection and the closed-stdin Codex invocation carries the fix. The probe inspects source only; it does not read credential values. A historical run without guest output is unknown.
- **Action:** Use source whose guest loads the compiled canonical placeholder, accepts only absent, empty or exact-placeholder Copilot credential values, and launches Codex non-interactively against the sidecar URL. Keep the exact proof and response checks and the nonzero-exit rejection. Do not weaken isolation to accept a real credential, and do not point Codex at a non-sidecar endpoint. Use codex-routing.json to judge routing (see CI-005). Hosted acceptance remains separate.
- **Related:** CI-005
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/11159 · pull-request: https://github.com/github/gh-aw-firewall/pull/11161 · code: scripts/ci/run-agent-regression-guest.sh · code: scripts/ci/collect-agent-regression-evidence.cjs · test: scripts/ci/agent-runtime-regression.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-02-12

### CI-012 — Agentic workflow exits 0 without a terminal safe output, so completion is unconfirmed

- **Boundary:** ci · **Status:** fixed
- **Affects:** runner=any, runtime=any, provider=copilot, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** Failure classification: missing_terminal_safe_output with driver exit code 0 · Safe-output MCP calls observed: 0 although the agent finished with a text response · Scheduled optimizer run finishes with no issue, no noop and no report_incomplete
- **Discriminating conditions:** The workflow's successful exit paths (no eligible target, no report, or no recommendation) produce no create_issue, noop, or report_incomplete call · The driver exit code is 0 and the last tool call succeeded, so the run is not a crash or timeout · The workflow declares safe-outputs in its .md source but omits a noop output for successful no-issue exits · The failure is detected after the agent job, in the completion signal, not inside the AWF sandbox
- **Root cause:** The Claude token optimizer configured create_issue but no noop output, and its prompt gave no completion guidance for no-issue exits. When no eligible workflow was staged or no usage report existed, the agent exited cleanly with no terminal safe output, so the completion signal was missing even though the requested analysis had finished. The fix declares noop (max 1, report-as-issue false) and requires exactly one terminal output on every successful path: create_issue for recommendations, noop otherwise.
- **Safe probe:** `grep -n -A3 -E '^  noop:' .github/workflows/claude-token-optimizer.md` → A fixed source declares noop with max 1 and report-as-issue false. A run that still reports missing_terminal_safe_output with exit code 0 on a workflow without a noop output is consistent with this cause. Other causes also produce a missing terminal output (for example, an agent that stopped before its final tool call), so inspect the agent's last actions before selecting this finding. The probe reads only committed source and makes no network or inference call.
- **Action:** Declare a noop safe output for successful no-issue exits and require exactly one terminal safe output on every successful path. Do not treat a text-only exit 0 as completion, and do not widen the safe-output allowlist or permissions to make the signal appear. Recompile the affected workflow with gh aw compile and never hand-edit its .lock.yml. Hosted acceptance remains separate.
- **Related:** CI-001, CI-005
- **Provenance:** issue: Daily Claude Token Optimization Advisor finished without a terminal safe output (https://github.com/github/gh-aw-firewall/issues/11523) · pull-request: Require terminal output from Claude token optimizer (https://github.com/github/gh-aw-firewall/pull/11535) · code: safe-outputs.noop and terminal-output contract (.github/workflows/claude-token-optimizer.md) · test: claude-token-optimizer reports successful no-issue exits with noop (scripts/ci/smoke-copilot-workflow.test.ts)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-02-17

### CI-013 — Agent build step fails with EROFS when it rebuilds the protected workspace AWF install

- **Boundary:** ci · **Status:** fixed
- **Affects:** runner=github-hosted, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** EROFS: read-only file system, rmdir <workspace>/node_modules/.bin during npm ci in an agent step · Smoke Codex agent reports incomplete after the Build AWF step fails, and the conclusion job fails the run · An agent-run npm ci or npm run build in the workspace cannot replace dist, node_modules, package.json or containers
- **Discriminating conditions:** The workflow installs /usr/local/bin/awf as a wrapper that runs node <workspace>/dist/cli.js, so the running AWF binary lives in the checkout · hostExecutableRoots() treats <workspace>/dist, node_modules, package.json and containers as protected runtime roots whenever <workspace>/package.json exists, and protectHostExecutables() remounts them read-only inside the writable workspace bind · The failure is the intended protection working against a prompt step that rewrites those exact paths; it is not a sandbox, network or provider fault · Only the prompt body changed in the fix; the compiled lock records a new body_hash, so the failing and fixed revisions are distinguished by the Build AWF step text in the workflow source · The trusted pre-agent job still builds AWF with npm ci and npm run build before the agent starts; that job is outside the protected mount
- **Root cause:** Protected-executable mounts (since the host AWF install protection change) make the workspace dist, node_modules, package.json and containers read-only for the agent so it cannot tamper with the running AWF. The Smoke Codex prompt still asked the agent to run npm ci && npm run build in the workspace, which must delete and recreate node_modules and dist and therefore fails with EROFS. The prompt now copies the source, excluding node_modules, dist and .git, into /tmp/gh-aw/agent/awf-build and builds there, so the build check exercises a real build while the protection stays in place.
- **Safe probe:** `grep -n -e 'Build AWF' -e 'awf-build' .github/workflows/smoke-codex.md` → Source whose Build AWF step builds in /tmp/gh-aw/agent/awf-build carries the fix; a step that runs npm ci in the workspace is consistent with this cause when the failing step logged EROFS on a protected path. The probe reads only committed source. The behaviour is not asserted by a Smoke Codex workflow test, and a live Smoke Codex run after the fix was not verified. A different failing path or error code is unknown.
- **Action:** Keep agent build checks out of the workspace: build a scratch copy under /tmp/gh-aw/agent and leave the trusted pre-agent job to build the AWF install. Do not weaken the read-only protection, remove protected roots or make the workspace dist or node_modules writable to let the prompt pass. Edit the workflow .md, recompile with gh aw compile and run the post-processor; never hand-edit the .lock.yml. Hosted acceptance of a Smoke Codex run remains separate.
- **Related:** CI-008, RT-016
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/13863 · pull-request: https://github.com/github/gh-aw-firewall/pull/12560 · code: Build AWF step builds in a scratch copy (.github/workflows/smoke-codex.md) · code: hostExecutableRoots and protectHostExecutables (src/services/agent-volumes/host-executables.ts) · test: checkout runtime artifacts are mounted read-only (src/services/agent-volumes/host-executable-roots.test.ts)
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-06-30

### CI-014 — Stale generated model files block catalogue publication before artifact upload

- **Boundary:** ci · **Status:** workaround
- **Affects:** runner=github-hosted, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** stale; run npm run models:generate · Publish model catalogue fails during offline validation before producing a snapshot
- **Discriminating conditions:** The build job for a main push reports a generated file path followed by the stale diagnostic · The checkout matches the event SHA. A checkout mismatch, artifact digest mismatch or data-branch push failure is a different diagnosis.
- **Root cause:** A checked-in file differs from what the model compiler generates from the reviewed inputs at that commit. The producer checks these files before writing snapshots, so the dependent publish job cannot advance the catalogue pointer.
- **Safe probe:** `npm run models:check` → In a clean checkout of the failing main SHA with dependencies installed, the check exits nonzero and names the same file with 'stale; run npm run models:generate'. A missing artifact alone does not establish this cause.
- **Action:** Verify the canonical inputs, run npm run models:generate locally, review the generated diff and confirm npm run models:check passes. Submit the corrected files together through a reviewed PR. Retrying the unchanged SHA cannot repair stale files.
- **Provenance:** pull-request: https://github.com/github/gh-aw-firewall/pull/10473 · code: .github/workflows/publish-model-catalogue.yml · code: scripts/model-information/build-publication.cjs · code: scripts/model-information/compile.cjs · test: scripts/model-information/publication.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-04-01

## Boundary: security

### SEC-001 — Suspected isolation or credential-boundary regression must go to security review, not a bypass

- **Boundary:** security · **Status:** needs-evidence
- **Affects:** runner=any, runtime=any, provider=any, auth=any
- **Versions:** introduced=unknown, fixed=unknown
- **Symptoms:** The agent container can reach a domain that is not allowlisted · A provider credential is observable inside the agent environment while the api-proxy is enabled · Egress succeeds without a corresponding Squid access-log entry
- **Discriminating conditions:** The observed behaviour weakens an AWF isolation guarantee rather than blocking legitimate work · The failure is a capability that should not exist, not a missing allowlist entry
- **Root cause:** unknown - a suspected regression in the egress or credential-isolation boundary requires verification against current main before any cause is asserted.
- **Safe probe:** `docker exec awf-squid awk '{ print $1, $2, $3, $7, $8 }' /var/log/squid/access.log | tail -50` → Shows timestamp, client, host, status, and decision only; absence of a matching entry for successful egress indicates a bypass worth escalating.
- **Action:** Escalate through the repository security review process with the redacted evidence. Remediation is never a bypass: do not widen the agent environment, weaken isolation, or broaden the domain allowlist.
- **Related:** NET-001, AUTH-002
- **Provenance:** doc: Security model (docs/security.md) · doc: Trust boundaries (docs/architecture.md) · code: Generated egress policy (src/squid-config.ts) · test: src/squid-config-security.test.ts
- **Owner:** @github/gh-aw-firewall-maintainers · **Review by:** 2027-03-31

<!-- END GENERATED: docs/diagnostics/findings -->
