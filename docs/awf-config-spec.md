# AWF Configuration Specification

## Abstract

This specification defines the configuration model, processing rules, and
environment semantics for the Agentic Workflow Firewall (AWF). It is the
normative reference for:

- the `awf` CLI runtime (`--config` or `AWF_CONFIG`)
- tooling that compiles workflows into AWF invocations (e.g., `gh-aw`)
- IDE and static-analysis validation via JSON Schema

The machine-readable schema is published alongside this specification at
`docs/awf-config.schema.json` (live, tracking `main`) and as a versioned
release asset (e.g.,
`https://github.com/github/gh-aw-firewall/releases/download/v0.23.1/awf-config.schema.json`).

## Status of This Document

This document is normative. Informative notes are marked with **Note:** or
placed in blockquotes. All other text is normative unless stated otherwise.

## 1. Conformance

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD",
"SHOULD NOT", "RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be
interpreted as described in [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119).

A *conforming AWF configuration document* is one that:

1. is valid JSON or YAML;
2. satisfies all constraints defined by `docs/awf-config.schema.json`; and
3. contains no properties beyond those defined by the schema
   (closed-world assumption).

A *conforming AWF implementation* MUST accept every conforming configuration
document and MUST reject every non-conforming one.

## 2. Processing Model

When the user supplies configuration for `awf -- <command>`, a conforming
implementation MUST execute the following steps in order:

1. Select the configuration source:
   - An explicit `--config <path|->` selects a file, or standard input when
     `<path>` is `-`, ignoring `AWF_CONFIG`.
   - Otherwise, read JSON text directly from the host `AWF_CONFIG` environment
     variable. An unset, empty, or whitespace-only variable supplies no document.
2. Determine the serialisation format:
   - For `AWF_CONFIG`, parse strictly as JSON, with no YAML or base64 decoding.
   - If `<path>` ends with `.json`, parse as JSON.
   - If `<path>` ends with `.yaml` or `.yml`, parse as YAML.
   - Otherwise, attempt JSON first; if that fails, attempt YAML.
3. Validate the parsed document against `docs/awf-config.schema.json`.
4. On validation failure, abort with non-zero exit status (see §7).
5. Map configuration fields to CLI-option semantics per §5.
6. Apply precedence rules per §3.

## 3. Precedence Rules

The effective value for any configuration parameter SHALL be determined by
the following precedence order (highest wins):

1. Explicit CLI flags
2. Explicit config file or stdin (`--config`)
3. Host JSON configuration (`AWF_CONFIG`)
4. AWF internal defaults

The file/stdin and environment documents MUST NOT be merged: an explicit
`--config` source completely replaces `AWF_CONFIG`, even when loading that
explicit source fails.

> **Note:** This model enables reusable, checked-in configuration files
> with environment-specific CLI overrides.

## 4. Data Model

The root object of a conforming configuration document MAY contain the
following top-level properties. All are OPTIONAL:

| Property | Type | Description |
|----------|------|-------------|
| `$schema` | string | JSON Schema URI for IDE validation |
| `network` | object | Network egress configuration |
| `filesystem` | object | Host filesystem write-boundary configuration (see §4.1) |
| `apiProxy` | object | API proxy sidecar configuration |
| `security` | object | Security and isolation settings |
| `container` | object | Container and Docker settings |
| `cloudHypervisor` | object | Cloud Hypervisor v53.0 microVM preview settings (see §4.2) |
| `chroot` | object | Chroot execution overrides for split-filesystem ARC/DinD runners |
| `dind` | object | Bootstrap helpers for ARC/DinD split runner/daemon filesystems |
| `runner` | object | Runner topology declaration (standard vs. ARC/DinD) |
| `environment` | object | Environment variable propagation (see §8) |
| `logging` | object | Logging and diagnostics |
| `rateLimiting` | object | Egress rate limiting |
| `platform` | object | GitHub platform deployment type declaration |
| `enclaves` | array | Repository executors, a standalone HTTP server, or a Testcontainers broker (see §14) |
| `enclaveDebugPublic` | boolean | Runtime-neutral public-only enclave diagnostic retention; defaults on only for eligible, positively verified scopes (see [public enclave debugging](cloud-hypervisor-foundation.md#public-fixture-enclave-debugging)) |

Property-level constraints, types, and descriptions are defined
normatively by `docs/awf-config.schema.json`.

### 4.1 Filesystem write boundary

The [Filesystem Sharing Contract](filesystem-sharing-contract.md) maps this
boundary to each component, identity, host permission and runtime export.

When `filesystem.allowWrite` is present, AWF MUST mount existing writable host
binds read-only except at the listed guest-visible absolute paths. The list
narrows existing access: it MUST NOT expose a new host path or make an
otherwise read-only mount writable. Every listed path MUST exist within an
existing writable host mount. An empty list makes all non-internal host bind
mounts read-only.

AWF-owned agent log and session-state mounts and required virtual devices remain
writable so the sandbox can operate. `filesystem.allowWrite` is supported by the
Docker and gVisor compose runtimes, by the Cloud Hypervisor microVM runtime,
and by the NVX microVM runtime (see [docs/nvx-security-design.md](./nvx-security-design.md#runtime-registration-opt-in-preview)).
For Cloud Hypervisor it is enforced by the host mount tree that backs each virtio-fs export
(see [docs/cloud-hypervisor-foundation.md](./cloud-hypervisor-foundation.md#runtime-integration)).
Cloud Hypervisor has no always-writable internal mounts, so every export it
publishes is subject to the policy, including `/tmp/gh-aw` and the guest home
directory at `/workspace/.awf-home`; paths not covered by `allowWrite` become
read-only. Because every listed path MUST already exist, and because AWF MUST
NOT auto-create or exempt the guest home, a Cloud Hypervisor workload that needs
a writable home MUST have the backing host directory
`$GITHUB_WORKSPACE/.awf-home` created before AWF starts and MUST then list the
guest path `/workspace/.awf-home` in `allowWrite`; otherwise planning fails
because the path does not exist within a writable export. AWF rejects
`filesystem.allowWrite` with the sbx runtime and with Docker-in-Docker agent
execution.

Any directory the workload writes to at run time — including caller-owned ones
under `/tmp/gh-aw` such as gh-aw's repo-memory directory `/tmp/gh-aw/repo-memory`
— MUST appear in `allowWrite`, or writes to it fail with `EROFS`. To make that
diagnosable, the Cloud Hypervisor runtime logs the resolved boundary (per export:
writable, read-only, or read-only with named writable paths) before the guest
boots.

### 4.2 Cloud Hypervisor microVM preview

By default, `cloudHypervisor` binds Cloud Hypervisor v53.0, `virtiofsd`, the
PCI-capable guest kernel, rootfs, and shared AWF guest supervisor to one
release-pinned GitHub-attested manifest. It requires explicit
`--cloud-hypervisor-preview` opt-in plus
`container.containerRuntime:
"cloud-hypervisor"` to execute the primary workload. The default host target is
GitHub-hosted Ubuntu `x86_64` runners with KVM. Runner eligibility, missing KVM
access, and unsupported host-policy failures warn and fall back to the standard
Docker backend; invalid configuration and artifact trust, integrity, digest, or
version failures remain fatal. On self-hosted Actions runners, direct AWF
invocations automatically use the
[self-hosted primary-agent profile](cloud-hypervisor-runner-guide.md), which is
shared with NVX; `cloudHypervisor.selfHosted: true` additionally requires a
self-hosted runner. The profile requires Ubuntu 24.04 x86_64 with KVM and
attested release artifacts, excludes enclaves, and never falls back to Docker. Host eligibility is enforced by
[`src/cloud-hypervisor/host-eligibility.ts`](../src/cloud-hypervisor/host-eligibility.ts).
See
[`src/cloud-hypervisor/preflight.ts`](../src/cloud-hypervisor/preflight.ts)
for the artifact/host trust-check module,
[`src/cloud-hypervisor/launcher.ts`](../src/cloud-hypervisor/launcher.ts)
for the secure host launcher (network-namespace join, privilege drop, Landlock
filesystem confinement, and seccomp),
[`src/cloud-hypervisor/manager.ts`](../src/cloud-hypervisor/manager.ts) for
the VM lifecycle, and [`guest/cloud-hypervisor/`](../guest/cloud-hypervisor/)
for the guest artifact build/verification pipeline. See
[docs/cloud-hypervisor-foundation.md](./cloud-hypervisor-foundation.md) for
the full architecture and security-boundary writeup.

For a GitHub-hosted primary without enclaves, supply all four
[`customRootfs` fields](./cloud-hypervisor-foundation.md#attested-custom-primary-rootfs)
below to replace only the release guest image. The release manifest, bundle,
and release tag remain mandatory. Custom guests never fall back to Docker.

`cloudHypervisor.mountPolicy` controls host directory exposure:

- `workspace-only` is the default and recommended secure posture. It does not
  infer a mount from `RUNNER_TOOL_CACHE` or `AGENT_TOOLSDIRECTORY`. The
  workspace and the narrow gh-aw runtime directories (`RUNNER_TEMP/gh-aw` and
  `/tmp/gh-aw`) remain eligible when present so generated workflows can run.
- `workspace-and-tool-cache` explicitly opts into exporting the whole path
  named by `RUNNER_TOOL_CACHE`, falling back to `AGENT_TOOLSDIRECTORY`. AWF
  requires that value to name an existing real directory and stages it
  recursively read-only on the host before virtiofsd starts. Cache paths that
  overlap writable export sources, missing paths, and unknown policy values are
  errors.

AWF forwards `RUNNER_TOOL_CACHE` or `AGENT_TOOLSDIRECTORY` into the guest only
when the corresponding export exists. gh-aw versions that generate a command
which scans `RUNNER_TOOL_CACHE` must emit
`--cloud-hypervisor-mount-policy workspace-and-tool-cache`; workflows that do
not need runner-installed tools should retain the default.

Release test artifacts (`cloud-hypervisor-test-x86_64`) are x86_64
test/preview artifacts built and verified by both the release workflow and
[`test-cloud-hypervisor.yml`](../.github/workflows/test-cloud-hypervisor.yml),
which also runs the live-KVM parity/security smoke suite
(`scripts/ci/cloud-hypervisor-live-smoke.sh`) on GitHub-hosted Ubuntu x86_64
runners when triggered by manual dispatch or the `cloud-hypervisor-kvm` pull
request label. They are published as explicitly named release/workflow
assets, but are not production defaults and are never auto-downloaded. See
[docs/cloud-hypervisor-foundation.md](./cloud-hypervisor-foundation.md#part-14--ci-workflow)
for the complete CI workflow specification and troubleshooting reference.

Releases also publish one `enclave-rootfs.ext4` artifact for both enclave
roles with a separately attested enclave manifest, shared rootfs provenance
and per-role SBOMs. The release setup
script verifies those bindings before exporting unambiguous cached role paths.
These artifacts do not enable Cloud Hypervisor enclave execution by themselves:
the runtime remains terminal until every ADR 0002 host-executor gate is present,
and `enclaves[].image` remains invalid for `runtime: cloud-hypervisor`.

Normal execution requires `artifactManifestPath`,
`artifactManifestBundlePath`, and `artifactReleaseTag`. AWF verifies the
Sigstore bundle offline with `gh attestation verify`, constraining the signer
to `github/gh-aw-firewall/.github/workflows/release.yml`, before parsing any
manifest field. It then verifies all five local artifact names and SHA-256
digests. The legacy `sha256` object is not a trust root.

Same-run development builds may set
`developmentAllowUnattestedArtifacts: true` only when the process environment
also contains
`AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS=1`. This
preview-only dual opt-in still requires all five hashes and must not be used
for release artifacts.

## 5. CLI Mapping

*This section is normative.*

Tools generating AWF invocations (such as `gh-aw`) SHOULD use the mapping
below. The left side is the configuration-document path; the right side is
the corresponding CLI flag.

Security-sensitive values (API keys, tokens, and credential secrets) MUST be
provided via their dedicated environment variables or credential mechanisms,
not AWF config documents (including `AWF_CONFIG`). Non-sensitive AWF settings
MAY be supplied via config files, stdin (`--config -`), or JSON in `AWF_CONFIG`.
See [Environment Variables](environment.md#host-configuration-awf_config)
for shell and GitHub Actions examples.

- `network.allowDomains[]` → `--allow-domains <csv>`
- `network.blockDomains[]` → `--block-domains <csv>`
- `network.dnsServers[]` → `--dns-servers <csv>`
- `network.subnet` → `--network-subnet <cidr>` *(relocates the `awf-net` Docker network; use when the default `172.30.0.0/24` collides with the host or cluster network, e.g. the OpenShift service CIDR `172.30.0.0/16`)*
- `network.upstreamProxy` → `--upstream-proxy`
- `network.isolation` → `--network-isolation` *(experimental; enforces egress via Docker network topology instead of host iptables)*
- `network.verifySbxEgress` → `--verify-sbx-egress` *(fail-closed verification that Docker sbx direct traffic cannot bypass Squid; requires the sbx runtime)*
- `network.topologyAttach[]` → `--topology-attach <name>` *(repeatable; requires `network.isolation: true`)*
- `apiProxy.enabled` → `--enable-api-proxy` *([DEPRECATED] API proxy is always enabled; this flag is ignored)*
- `apiProxy.copilotTokenBroker` → `--copilot-token-broker` *(experimental, explicit boolean opt-in for renewable GitHub Copilot inference; runtime-only `GH_AW_TOKEN_BROKER_URL` and host Actions OIDC bootstrap are required; see [broker integration and backend contract](auth-matrix.md#renewable-token-broker-experimental-copilot-inference))*
- `apiProxy.caCert` → `--api-proxy-ca-cert <path>` *(mounts an additional CA certificate into the api-proxy sidecar and sets `NODE_EXTRA_CA_CERTS` for upstream TLS verification)*
- `apiProxy.steering.budget` → `--steering-budget` / `--no-steering-budget` *(maps to `AWF_ENABLE_TOKEN_STEERING`; AI-credit and time budget notices are on by default; set to `false` to turn them off; see [§10.1](#101-budget-steering))*
- `apiProxy.enableTokenSteering` → `--enable-token-steering` *(alias for `apiProxy.steering.budget`; setting both to different values is a configuration error)*
- `apiProxy.steering.deadlineMs` → *(config-only; maps to `AWF_TIMEOUT_STEERING_DEADLINE_MS` — absolute Unix timestamp in milliseconds for an earlier advisory time-notice deadline; never changes AWF's hard-stop duration; see [§10.1](#101-budget-steering))*
- `apiProxy.anthropicAutoCache` → `--anthropic-auto-cache`
- `apiProxy.anthropicCacheTailTtl` → `--anthropic-cache-tail-ttl <5m|1h>`
- `apiProxy.hostedWeb.claude` → *(config-only; maps to `AWF_CLAUDE_HOSTED_WEB_POLICY` — AWF-owned domain policy for Anthropic-hosted `web_search_*`/`web_fetch_*` server tools; see [§9.8 Claude Hosted Web Search and Fetch](#98-claude-hosted-web-search-and-fetch))*
- `apiProxy.hostedWeb.codex` → *(config-only; maps to `AWF_CODEX_HOSTED_WEB_POLICY` — AWF-owned domain policy for OpenAI Responses `web_search` and Codex `/v1/alpha/search`; see [§9.9 Codex/OpenAI Hosted Web Policy](#99-codexopenai-hosted-web-policy))*
- `apiProxy.hostedWeb.gemini` → *(config-only; maps to `AWF_GEMINI_HOSTED_WEB_POLICY` — AWF-owned hosted-retrieval policy for Gemini and Vertex routes; see [§9.11 Gemini Hosted Web Policy](#911-gemini-hosted-web-policy))*
- `apiProxy.maxAiCredits` → `--max-ai-credits <number>` *(maps to `AWF_MAX_AI_CREDITS` for positive budgets)*
- `apiProxy.defaultAiCreditsPricing` → *(config-only; maps to `AWF_DEFAULT_AI_CREDITS_PRICING`)*
- `apiProxy.modelPricingCatalog` → *(config-only; maps to `AWF_MODEL_PRICING_CATALOG` — versioned, provider-scoped model prices; see the AI credits pricing section)*
- `apiProxy.modelCatalogue` → *(config-only; maps to `AWF_MODEL_CATALOGUE` — runtime reviewed-source loading, offline/local controls, refresh and age policy; see [runtime catalogue configuration](model-catalogue-publication.md#configuration-and-fallback))*
- `apiProxy.providers` → *(config-only; maps to `AWF_API_PROXY_PROVIDERS`)*
- `apiProxy.modelMultipliers` → `--max-model-multiplier <model:multiplier,...>`
- `apiProxy.defaultModelMultiplier` → *(config-only; maps to `AWF_DEFAULT_MODEL_MULTIPLIER`)*
- `apiProxy.maxTurns` → *(config-only; no CLI equivalent)*
- `apiProxy.maxRuns` → *(deprecated alias for `maxTurns`; maps to `AWF_MAX_RUNS`)*
- `apiProxy.maxModelMultiplierCap` → `--max-model-multiplier-cap <number>`
- `apiProxy.maxCacheMisses` → `--max-cache-misses <number>`
- `apiProxy.maxPermissionDenied` → `--max-permission-denied <number>`
- `apiProxy.requestedModel` → *(config-only; maps to `AWF_REQUESTED_MODEL` for pre-startup validation)*
- `apiProxy.modelFallback` → *(config-only; model fallback strategy)*
- `apiProxy.fallbackModels` → *(config-only; maps to `AWF_FALLBACK_MODELS` — ordered model IDs, optionally provider-qualified for cross-provider fallback, retried on 5xx, timeout, or model-not-supported failures)*
- `experimental.modelRouting` → *(config-only; experimental opt-in required for `apiProxy.routing`; defaults to off)*
- `apiProxy.routing` → *(config-only; requires `experimental.modelRouting: true`; task-level routing objective and task conversation input, and/or a sub-agent prompts file (`subagentsFile`) for startup sub-agent classification)*
- `apiProxy.routing.candidateModels` → *(optional glob patterns that limit router/classifier choices; intersected with the model policy; defaults to `apiProxy.allowedModels`)*
- `apiProxy.routing.endpoints` → *(optional unordered list of inference endpoints supported by the engine: `/responses`, `/chat/completions`, `/v1/messages`; restricts router and fallback candidates and protocol selection to those endpoints)*
- `apiProxy.routing.supportedEfforts` → *(optional unordered list of reasoning effort values supported by the engine driver: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; restricts reasoning choices in the router and fallback candidate pool to those efforts)*
- `apiProxy.routing.allowNoEffort` → *(optional boolean, default `true`; set to `false` to exclude naturally effort-free models from the router and fallback candidate pool)*
- `apiProxy.routing.topK` → *(optional integer from 1 to 32; request this many distinct primary models in the private result, or fewer if the rank runs out)*
- `apiProxy.routing.adaptiveSummaryFile` → *(optional host path to gh-aw's evidence summary; enables adaptive selection and the selection receipt, see §13a.2)*
- `apiProxy.routing.subagentsFile` → *(optional host path to a private JSON file mapping routed sub-agent role names to their static prompt conversation and explicit provider binding; may be used with or without `task`)*
- `apiProxy.modelRouter.providerType` → *(config-only; maps to `COPILOT_PROVIDER_TYPE`)*
- `apiProxy.modelRouter.baseUrl` → *(config-only; maps to `COPILOT_PROVIDER_BASE_URL`)*
- `apiProxy.allowedModels` → *(config-only; maps to `AWF_ALLOWED_MODELS` — JSON array of glob patterns; only matching models are permitted)*
- `apiProxy.disallowedModels` → *(config-only; maps to `AWF_DISALLOWED_MODELS` — JSON array of glob patterns; matching models are rejected with HTTP 403)*
- `apiProxy.models` → *(config-only; model alias rewriting)*
- `apiProxy.logging.debugTokens` → *(config-only; maps to `AWF_DEBUG_TOKENS`)*
- `apiProxy.logging.tokenLogDir` → *(config-only; maps to `AWF_TOKEN_LOG_DIR`)*
- `apiProxy.diagnostics.captureBlockedRequests` → *(config-only; maps to `AWF_CAPTURE_BLOCKED_LLM_REQUESTS`)*
- `apiProxy.diagnostics.maxCapturedBytes` → *(config-only; maps to `AWF_MAX_BLOCKED_CAPTURE_BYTES`)*
- `apiProxy.auth.type` → *(config-only; maps to `AWF_AUTH_TYPE`)*
- `apiProxy.auth.provider` → *(config-only; maps to `AWF_AUTH_PROVIDER`)*
- `apiProxy.auth.oidcAudience` → *(config-only; maps to `AWF_AUTH_OIDC_AUDIENCE`)*
- `apiProxy.auth.azureTenantId` → *(config-only; maps to `AWF_AUTH_AZURE_TENANT_ID`)*
- `apiProxy.auth.azureClientId` → *(config-only; maps to `AWF_AUTH_AZURE_CLIENT_ID`)*
- `apiProxy.auth.azureScope` → *(config-only; maps to `AWF_AUTH_AZURE_SCOPE`)*
- `apiProxy.auth.azureCloud` → *(config-only; maps to `AWF_AUTH_AZURE_CLOUD`)*
- `apiProxy.auth.awsRoleArn` → *(config-only; maps to `AWF_AUTH_AWS_ROLE_ARN`)*
- `apiProxy.auth.awsRegion` → *(config-only; maps to `AWF_AUTH_AWS_REGION`)*
- `apiProxy.auth.awsRoleSessionName` → *(config-only; maps to `AWF_AUTH_AWS_ROLE_SESSION_NAME`)*
- `apiProxy.auth.gcpWorkloadIdentityProvider` → *(config-only; maps to `AWF_AUTH_GCP_WORKLOAD_IDENTITY_PROVIDER`)*
- `apiProxy.auth.gcpServiceAccount` → *(config-only; maps to `AWF_AUTH_GCP_SERVICE_ACCOUNT`)*
- `apiProxy.auth.gcpScope` → *(config-only; maps to `AWF_AUTH_GCP_SCOPE`)*
- `apiProxy.auth.databricksHost` → *(config-only; maps to `AWF_AUTH_DATABRICKS_HOST`)*
- `apiProxy.auth.databricksClientId` → *(config-only; maps to `AWF_AUTH_DATABRICKS_CLIENT_ID`)*
- `apiProxy.auth.anthropicFederationRuleId` → *(config-only; maps to `AWF_AUTH_ANTHROPIC_FEDERATION_RULE_ID`)*
- `apiProxy.auth.anthropicOrganizationId` → *(config-only; maps to `AWF_AUTH_ANTHROPIC_ORGANIZATION_ID`)*
- `apiProxy.auth.anthropicServiceAccountId` → *(config-only; maps to `AWF_AUTH_ANTHROPIC_SERVICE_ACCOUNT_ID`)*
- `apiProxy.auth.anthropicWorkspaceId` → *(config-only; maps to `AWF_AUTH_ANTHROPIC_WORKSPACE_ID`)*
- `apiProxy.auth.anthropicTokenUrl` → *(config-only; maps to `AWF_AUTH_ANTHROPIC_TOKEN_URL`)*
- `apiProxy.targets.<provider>.host` → `--<provider>-api-target` *(except `antigravity.host`, which maps to the Gemini flag below). Accepts a bare hostname or a full URL; a bare hostname or explicit `https://` URL both dial the target over HTTPS on port 443 (the default), while an explicit `http://` URL dials it in cleartext on port 80 — matching the runner-side allowlist, which already adds an `http://`-scoped allowlist entry for such targets. Custom ports are not supported: `http://host` always dials port 80 and `https://host` always dials port 443.)*
- `apiProxy.targets.antigravity.host` → `--gemini-api-target`
- `apiProxy.targets.copilot.extraHeaders` → *(config-only; non-sensitive supplemental BYOK headers, maps to `AWF_BYOK_EXTRA_HEADERS`)*
- `apiProxy.targets.copilot.extraBodyFields` → *(config-only; non-sensitive supplemental BYOK body fields, maps to `AWF_BYOK_EXTRA_BODY_FIELDS`)*
- `apiProxy.targets.copilot.sessionId` → *(config-only; opt-in `x-session-id` header / `session_id` body field for Copilot BYOK requests, maps to `AWF_PROVIDER_SESSION_ID`. Never auto-derived from `GITHUB_RUN_ID`.)*
- `apiProxy.targets.openai.basePath` → `--openai-api-base-path`
- `apiProxy.targets.openai.authHeader` → `--openai-api-auth-header`
- `apiProxy.targets.openai.authScheme` → `--openai-api-auth-scheme` *(also `AWF_OPENAI_AUTH_SCHEME`)*
- `apiProxy.targets.openai.baseUrlEnv` → `--openai-base-url-env` *(names a runner environment variable holding a secret OpenAI-compatible base URL; see [§9.7 Secret-Backed OpenAI Target](#97-secret-backed-openai-target))*
- `apiProxy.targets.openai.trustedService` → *(config-only; opt-in trusted LLM service endpoint and `secretHeaders` mapping header names to runner environment variable names, never literal values; see the trusted-service contract in this spec)*
- `apiProxy.targets.anthropic.trustedService` → *(config-only; same contract as `apiProxy.targets.openai.trustedService`)*
- `apiProxy.targets.anthropic.basePath` → `--anthropic-api-base-path`
- `apiProxy.targets.anthropic.authHeader` → `--anthropic-api-auth-header`
- `apiProxy.targets.anthropic.authScheme` → `--anthropic-api-auth-scheme` *(also `AWF_ANTHROPIC_AUTH_SCHEME`)*
- `apiProxy.targets.gemini.basePath` → `--gemini-api-base-path`
- `apiProxy.targets.antigravity.basePath` → `--gemini-api-base-path`
- When both `apiProxy.targets.antigravity` and `apiProxy.targets.gemini` are set, `antigravity` takes precedence per field.
- `apiProxy.targets.vertex.host` → `--vertex-api-target`
- `apiProxy.targets.vertex.basePath` → `--vertex-api-base-path`
- `security.legacySecurity` → `--legacy-security`
- `security.securityMode` → `--security-mode <strict|compat>` *([DEPRECATED] Use `security.legacySecurity` instead)*
- `security.sslBump` → `--ssl-bump`
- `security.enableDlp` → `--enable-dlp`
- `security.enableHostAccess` → `--enable-host-access`
- `security.allowHostPorts` → `--allow-host-ports`
- `security.allowHostServicePorts` → `--allow-host-service-ports`
- `security.difcProxy.host` → `--difc-proxy-host`
- `security.difcProxy.caCert` → `--difc-proxy-ca-cert`
- `container.memoryLimit` → `--memory-limit`
- `container.pidsLimit` → `--pids-limit`
- `container.agentTimeout` → `--agent-timeout` *(no limit by default except NVX preview, whose current launcher imposes a 24-hour limit when omitted)*
- `container.enableDind` → `--enable-dind`
- `container.workDir` → `--work-dir`
- `container.containerWorkDir` → `--container-workdir`
- `container.images` → *(config-only; a closed compiler-authorized manifest of literal, registry-qualified `tag@sha256:<digest>` OCI references. Supported keys are `squid`, `agent`, `apiProxy`, `router`, `cliProxy`, `buildTools`, `dohProxy`, `enclaveScript`, `enclaveAgent`, `enclaveMcpServer`, `browserRunner`, and `dindStaging`. Every image AWF runs — including consumers outside Docker Compose such as DinD staging, `awf predownload --config`, and rootless artifact repair — resolves through this manifest, and the effective per-role references are recorded in `image-manifest.json`. AWF rejects missing enabled roles and never falls back to the official registry. It cannot be combined with controls that would select a different image: `container.imageRegistry`, `container.imageTag`, `container.agentImage`, `container.buildLocal`, `security.sslBump` (requires a locally built Squid image), `runner.sysrootImage`, `dind.stagingImage`, or per-enclave image overrides. Registry credentials are intentionally not configured by AWF; use a pre-authenticated Docker daemon.)*
- `container.imageRegistry` → `--image-registry`
- `container.imageTag` → `--image-tag`
- `container.skipPull` → `--skip-pull`
- `container.buildLocal` → `--build-local`
- `container.agentImage` → `--agent-image`
- `container.tty` → `--tty`
- `container.dockerHost` → `--docker-host`
- `container.dockerHostPathPrefix` → `--docker-host-path-prefix`
- `container.runnerToolCachePath` → *(config-only; checked first for optional read-only runner tool cache mount, before `RUNNER_TOOL_CACHE` and `~/work/_tool` auto-detection under the effective home; see [`runner-tool-cache.ts`](../src/runner-tool-cache.ts))*
- `container.mounts[]` → `-v, --mount` *(repeatable; each array entry maps to one Docker volume mount in `/host_path:/container_path[:ro|rw]` format (both paths must be absolute; host path must exist); in chroot mode, container paths are automatically prefixed with `/host`. With ARC/DinD, `--docker-host-path-prefix` translates the bind-mount host source only, not the container destination or paths in the agent command. Sysroot staging can drop automatic mounts whose sources are not daemon-visible; explicitly mount required shared paths. See [docs/arc-dind.md](./arc-dind.md#staging-recipe))*
- `container.containerRuntime` → `--container-runtime` *(user-facing runtime name: `"gvisor"` for an OCI runtime in Compose, `"sbx"` for a Docker sbx microVM, `"cloud-hypervisor"` for the explicit Cloud Hypervisor v53.0 workload preview (Ubuntu x86_64 KVM; see §4.2), or `"nvx"` for the explicit NVX/OpenVMM one-shot workload preview (Linux x86_64 KVM-only; see [docs/nvx-security-design.md](./nvx-security-design.md#runtime-registration-opt-in-preview)). gVisor translates to `"runsc"` and injects `extra_hosts` for its DNS workaround. For sbx, Cloud Hypervisor, and NVX, infrastructure stays in Compose while the primary agent runs in a microVM.)*
- `filesystem.allowWrite[]` → *(config-only; no CLI equivalent; narrows existing writable host binds to the listed guest-visible absolute paths, see §4.1)*
- `filesystem.privateHostSocketDirs[]` → `--private-host-socket-dir` *(repeatable; each entry is an existing absolute trusted host socket directory that must not overlap any final agent mount, including read-only binds and aliases. Supported only by local Linux Docker/runc without Docker-in-Docker or host-path translation; other topologies fail closed. Protects the AWF agent boundary, not other same-UID host processes. See [docs/mount-policy.md](./mount-policy.md).)*
- `cloudHypervisor.previewEnabled` → `--cloud-hypervisor-preview` *(requires `container.containerRuntime: "cloud-hypervisor"` or at least one `enclaves[].runtime: "cloud-hypervisor"` entry; uses the GitHub-hosted runner profile, or the self-hosted profile automatically on self-hosted runners)*
- `cloudHypervisor.selfHosted` → `--cloud-hypervisor-self-hosted` *(optional; the profile is auto-selected on self-hosted runners, and this field makes a self-hosted runner mandatory. Requires a self-hosted Ubuntu 24.04 x86_64 KVM Actions runner, primary Cloud Hypervisor, `previewEnabled`, and attested artifacts; no enclaves or Docker fallback)*
- `cloudHypervisor.mountPolicy` → `--cloud-hypervisor-mount-policy` *(`workspace-only` by default; use `workspace-and-tool-cache` only when the workload needs the runner tool cache)*
- `cloudHypervisor.cloudHypervisorBinary` → `--cloud-hypervisor-binary`
- `cloudHypervisor.kernelPath` → `--cloud-hypervisor-kernel`
- `cloudHypervisor.rootfsPath` → `--cloud-hypervisor-rootfs`
- `cloudHypervisor.customRootfsPath` → `--cloud-hypervisor-custom-rootfs`
- `cloudHypervisor.customRootfsSha256` → `--cloud-hypervisor-custom-rootfs-sha256`
- `cloudHypervisor.customRootfsAttestationRepo` → `--cloud-hypervisor-custom-rootfs-attestation-repo`
- `cloudHypervisor.customRootfsSignerWorkflow` → `--cloud-hypervisor-custom-rootfs-signer-workflow`
- `cloudHypervisor.supervisorPath` → `--cloud-hypervisor-supervisor`
- `cloudHypervisor.artifactManifestPath` → `--cloud-hypervisor-artifact-manifest`
- `cloudHypervisor.artifactManifestBundlePath` → `--cloud-hypervisor-artifact-manifest-bundle`
- `cloudHypervisor.artifactReleaseTag` → `--cloud-hypervisor-artifact-release-tag`
- `cloudHypervisor.developmentAllowUnattestedArtifacts` → `--cloud-hypervisor-development-allow-unattested-artifacts` *(development only; also requires the matching environment variable and complete legacy hashes)*
- `cloudHypervisor.vcpuCount` → `--cloud-hypervisor-vcpus`
- `cloudHypervisor.memoryMib` → `--cloud-hypervisor-memory-mib`
- `cloudHypervisor.scratchMib` → `--cloud-hypervisor-scratch-mib` *(optional positive integer MiB; bounds primary guest `/tmp` with tmpfs before workload startup, leaving fixed enclave budgets unchanged)*
- `enclaveDebugPublic` → *(config-only; runtime-neutral, defaults on for eligible static public-only built-in-image default Docker or attested Cloud Hypervisor enclaves after positive GitHub visibility verification; set `false` to opt out; unsupported scopes cannot enable retention; see [public enclave debugging](cloud-hypervisor-foundation.md#public-fixture-enclave-debugging))*
- `cloudHypervisor.enclaveDebugPublic` → `--cloud-hypervisor-enclave-debug-public` *(legacy Cloud Hypervisor alias; top-level `enclaveDebugPublic` takes precedence; the alias does not enable Docker retention)*
- `cloudHypervisor.apiTimeoutMs` → `--cloud-hypervisor-api-timeout-ms`
- `cloudHypervisor.sha256.cloudHypervisor` → `--cloud-hypervisor-binary-sha256` *(development bypass only)*
- `cloudHypervisor.sha256.virtiofsd` → `--cloud-hypervisor-virtiofsd-sha256`
- `cloudHypervisor.sha256.kernel` → `--cloud-hypervisor-kernel-sha256`
- `cloudHypervisor.sha256.rootfs` → `--cloud-hypervisor-rootfs-sha256`
- `cloudHypervisor.sha256.supervisor` → `--cloud-hypervisor-supervisor-sha256`
- `nvx.previewEnabled` → `--nvx-preview` *(requires `container.containerRuntime: "nvx"`; execution never falls back to Docker, Cloud Hypervisor, or another runtime on failure)*
- `nvx.layerPath` → `--nvx-layer` *(guest distro layer; required)*
- `nvx.artifactManifestPath` → `--nvx-artifact-manifest` *(required)*
- `nvx.artifactManifestBundlePath` → `--nvx-artifact-manifest-bundle` *(required)*
- `nvx.signerWorkflow` → `--nvx-signer-workflow`
- `nvx.openvmmPath` → `--nvx-openvmm` *(required; the trusted, attested `nvx` executable must be in the same directory as `openvmm`)*
- `nvx.kernelPath` → `--nvx-kernel` *(required)*
- `nvx.initramfsPath` → `--nvx-initramfs` *(required)*
- `nvx.memoryMib` → `--nvx-memory-mib` *(default 512)*
- `nvx.memoryMaxBytes` → `--nvx-memory-max-bytes` *(default 512 MiB)*
- `nvx.pidsMax` → `--nvx-pids-max` *(default 128)*
- `nvx.scratchBytes` → `--nvx-scratch-bytes`
- `nvx.mountPolicy` → `--nvx-mount-policy` *(`"workspace-only"` (default) exports `$GITHUB_WORKSPACE` into the guest at `/workspace` read-write; `"workspace-and-tool-cache"` additionally exports the runner tool cache read-only. `filesystem.allowWrite` narrows the workspace export, and `container.containerWorkDir` must resolve inside `/workspace`.)*
- `chroot.binariesSourcePath` → *(config-only; mounts a runner-side binaries directory at `/tmp/awf-runner-bin` inside chroot mode and prepends it to `PATH`)*
- `chroot.identity.home` → *(config-only; forwarded as `AWF_CHROOT_IDENTITY_HOME` and applied after chroot pivot)*
- `chroot.identity.user` → *(config-only; forwarded as `AWF_CHROOT_IDENTITY_USER` and applied to `USER`/`LOGNAME` after chroot pivot)*
- `chroot.identity.uid` → *(config-only; forwarded as `AWF_CHROOT_IDENTITY_UID` for chroot user mapping)*
- `chroot.identity.gid` → *(config-only; forwarded as `AWF_CHROOT_IDENTITY_GID` for chroot user mapping)*
- `dind.preStageDirs` → *(config-only; enables daemon-side pre-staging of the DinD work directory tree before compose startup)*
- `dind.workDir` → *(config-only; daemon-visible staging root, default `/tmp/gh-aw`)*
- `dind.stagingImage` → *(config-only; image used for short-lived DinD staging containers)*
- `dind.stageEngineBinary.path` → *(config-only; runner-side engine binary source path for DinD staging)*
- `dind.stageEngineBinary.targetPath` → *(config-only; daemon-side destination path for staged engine binary)*
- `environment.envFile` → `--env-file`
- `environment.envAll` → `--env-all`
- `environment.excludeEnv[]` → `--exclude-env` *(repeatable)*
- `logging.logLevel` → `--log-level`
- `logging.diagnosticLogs` → `--diagnostic-logs`
- `logging.auditDir` → `--audit-dir`
- `logging.proxyLogsDir` → `--proxy-logs-dir`
- `logging.sessionStateDir` → `--session-state-dir`
- `rateLimiting.enabled: false` → `--no-rate-limit`
- `rateLimiting.requestsPerMinute` → `--rate-limit-rpm`
- `rateLimiting.requestsPerHour` → `--rate-limit-rph`
- `rateLimiting.bytesPerMinute` → `--rate-limit-bytes-pm`
- `rateLimiting.maxGithubApiPointsRest` → `--max-github-api-points-rest` *(requires `security.difcProxy.host`)*
- `rateLimiting.maxGithubApiPointsGraphql` → `--max-github-api-points-graphql` *(requires `security.difcProxy.host`)*
- `rateLimiting.maxNumToolCalls` → `--max-num-tool-calls` *(requires `enclaves`, see §14.2a)*

GitHub API point budgets are shared across the primary agent's protected `gh`
CLI proxy for the entire AWF run, enabled through `security.difcProxy.host`.
The proxy meters each HTTP request, including high-level commands such as
`gh pr comment` and `gh issue create`, pagination, and retries. REST reads
(`GET`, `HEAD`, `OPTIONS`) and GraphQL queries consume one point; REST writes
and GraphQL mutations consume five, following GitHub's secondary-rate-limit
point accounting. GraphQL documents containing any mutation, or whose operation
cannot be determined, conservatively consume five points. GraphQL request bodies
are limited to 1 MiB when a GraphQL budget is configured. Startup liveness probes
do not consume the budget. A request exceeding its REST or GraphQL budget is
rejected with HTTP 429 before it is forwarded; a multi-request command may have
already performed earlier requests before failing. The CLI proxy writes a
`github_api_points_limited` structured audit record with the API kind, used
points, configured limit, and remaining budget.

- *(no config equivalent)* → `--reflect` *(CLI-only; starts AWF, queries the API proxy `/reflect` endpoint, and prints its JSON response instead of running a command; mutually exclusive with a command argument)*
- *(no config equivalent)* → `--input-dir <path>` *(CLI-only; repeatable; each absolute sandbox-visible path must be a non-empty, readable directory before the command runs, otherwise the run fails closed; does not grant engine file scope)*
- *(no config equivalent)* → `--home <path>` *(CLI-only; uses an existing local job-scoped directory as the agent `HOME` and source for tool mounts, credential masks, and routing storage instead of the runner home; Compose agents only, unsupported for microVM and ARC/DinD; see `docs/environment.md`)*
- *(no config equivalent)* → `--capture-command-output <directory>` *(CLI-only; captures raw command stdout/stderr into a new absolute host-only directory outside agent-visible mounts; non-TTY Compose runtimes only; see `docs/protected-command-output.md`)*
- *(no config equivalent)* → `--capture-command-output-max-bytes <bytes>` *(CLI-only; requires `--capture-command-output`; default and maximum 67108864)*
- `platform.type` → *(config-only; maps to `AWF_PLATFORM_TYPE`)*
- `runner.topology` → *(config-only; sets runner deployment model — `standard` or `arc-dind`; when `arc-dind`, enables sysroot staging and emits RUNNER_TOOL_CACHE warnings)*
- `runner.actions` → *(config-only; opt-in Compose launch defaults: `workspaceAsWorkdir`, `runtimeDirectory`, `arcDindChroot`, `requireToolCache`. See the [Actions launch example](arc-dind.md#actions-launch-defaults).)*
- `runner.sysrootImage` → *(config-only; sysroot init-container image for `arc-dind` topology; defaults to `<container.imageRegistry>/build-tools:<container.imageTag>`, where `container.imageRegistry` defaults to `ghcr.io/github/gh-aw-firewall`)*
- `enclaves[]` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].repos[]` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].timeout` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].runtime` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].image` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].memoryLimit` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].cpuLimit` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].pidsLimit` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].tmpfsLimit` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].maxOutputBytes` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].maxInvocations` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].script` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].script.maxScriptBytes` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].agent` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].agent.engine` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].agent.profile` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].agent.model` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].agent.maxTaskBytes` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].agent.maxModelRequests` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].agent.maxModelTokens` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].agent.github.cli` → *(config-only; deprecated closed legacy profile, see §14.3)*
- `enclaves[].agent.tools.github` → *(config-only; closed GitHub MCP tool contract, see §14.3)*
- `enclaves[].dynamic` → *(config-only; no CLI equivalent; requires compiler handoff; see §14.1a)*
- `enclaves[].server` → *(config-only; no CLI equivalent; standalone job-scoped HTTP server, see §14.1b)*
- `enclaves[].server.image` → *(config-only; no CLI equivalent, see §14.1b)*
- `enclaves[].server.port` → *(config-only; no CLI equivalent, see §14.1b)*
- `enclaves[].server.healthcheck` → *(config-only; no CLI equivalent, see §14.1b)*
- `enclaves[].server.readiness_timeout` → *(config-only; no CLI equivalent, see §14.1b)*
- `enclaves[].server.writable_paths` → *(config-only; no CLI equivalent, see §14.1b)*
- `enclaves[].server.runtime` → *(config-only; no CLI equivalent; must match the primary sandbox backend, see §14.1b)*
- `enclaves[].server.receipts` → *(config-only; no CLI equivalent, see §14.1b)*
- `enclaves[].server.limits` → *(config-only; no CLI equivalent; keys `memory_limit`, `cpu_limit`, `pids_limit`, `tmpfs_limit`, `max_requests`, `max_request_bytes`, `max_response_bytes`, `requests_per_second`, `request_timeout_ms`, see §14.1b)*
- `enclaves[].server.browser` → *(config-only; no CLI equivalent; Cloud Hypervisor headless browser enclave paired with `enclaves[].server`, see §14.1b)*
- `enclaves[].server.browser.image` → *(config-only; optional digest-pinned OCI image for the browser enclave; defaults to AWF's published `browser-runner` image when it is digest-pinned by the image manifest or image tag, see §14.1b)*
- `enclaves[].server.browser.runtime` → *(config-only; only `cloud-hypervisor` is permitted; no Docker fallback, see §14.1b)*
- `enclaves[].server.browser.readiness_timeout` → *(config-only; seconds, default `60`, maximum `300`, see §14.1b)*
- `enclaves[].server.browser.writable_paths` → *(config-only; up to 8 private tmpfs paths, see §14.1b)*
- `enclaves[].server.browser.receipts` → *(config-only; boolean, default `true`, host-signed Ed25519 `awf-enclave-http-receipt-v1` receipts, see §14.1b)*
- `enclaves[].server.browser.redact_headers` → *(config-only; lowercase header names redacted to `[REDACTED]` in proxy audit logs, default `authorization`, `cookie`, `set-cookie`, `proxy-authorization`, see §14.1b)*
- `enclaves[].server.browser.limits` → *(config-only; keys `memory_limit`, `cpu_limit`, `pids_limit`, `tmpfs_limit`, `shm_limit`, `max_requests`, `max_static_asset_requests`, `max_request_bytes`, `max_response_bytes`, `requests_per_second`, `request_timeout_ms`, see §14.1b)*
- `enclaves[].testcontainers` → *(config-only; no CLI equivalent; on-demand Testcontainers broker enclave, must be the only `enclaves` entry, see §14)*
- `enclaves[].testcontainers.runtime` → *(config-only; no CLI equivalent; only `docker` (default) is implemented; `cloud-hypervisor` is accepted by the schema but rejected at preflight, see §14)*
- `enclaves[].testcontainers.builds` → *(boolean, default `false`; `true` fails preflight on both runtimes, see §14.1c)*
- `enclaves[].testcontainers.allowed_registries` → *(config-only; no CLI equivalent; registries permitted for image pulls, see §14)*
- `enclaves[].testcontainers.allowed_images` → *(config-only; no CLI equivalent; image allowlist patterns, see §14)*
- `enclaves[].testcontainers.network` → *(config-only; no CLI equivalent; only `internal`, see §14)*
- `enclaves[].testcontainers.ryuk` → *(config-only; no CLI equivalent; `scoped-broker` (default) or `disabled`, see §14)*
- `enclaves[].testcontainers.workspace_mounts` → *(config-only; no CLI equivalent; `none`, `readonly` (default), or `readwrite`, see §14)*
- `enclaves[].testcontainers.receipts` → *(config-only; no CLI equivalent, see §14)*
- `enclaves[].testcontainers.limits` → *(config-only; no CLI equivalent; keys `max_containers`, `max_total_containers`, `memory_limit`, `total_memory_limit`, `cpu_limit`, `pids_limit`, `tmpfs_limit`, `max_ports`, `pull_timeout`, see §14)*

When `container.dockerHostPathPrefix` points at a daemon-visible shared `/tmp` path, the implementation stages the invoking CLI binary together with `/etc/passwd`, `/etc/group`, and the generated chroot `/etc/hosts` under that shared path so chroot mode can bootstrap on split-filesystem ARC/DinD hosts.

When DinD is detected, AWF preserves the detected `DOCKER_HOST` value for the agent environment (including MCP servers) so DinD-aware tooling can reach the correct daemon without manual workflow env overrides.

`security.allowHostPorts` (`--allow-host-ports`) is accepted together with
`security.enableHostAccess` (`--enable-host-access`) in strict security mode
(the default, without `--legacy-security`), but it does not provide a direct
route to raw-protocol GitHub Actions `services:` containers. Strict topology
intentionally omits the agent's `host.docker.internal` mapping and host-access
iptables bypass; use legacy security or a separately verified tunnel for direct
service clients.
`security.allowHostServicePorts` (`--allow-host-service-ports`), which relies
on host iptables, remains suppressed in strict mode.

The following CLI flag has no config-file equivalent by design:

- `-e, --env <KEY=VALUE>` — inject a single environment variable into
  the agent container *(repeatable; CLI-only)*

### 5.1 Agent egress and HTTP MCP servers

`network.allowDomains` controls the agent's direct domain access, not the
outbound connections made by a trusted MCP gateway outside the agent firewall.
Compilers MUST NOT automatically add HTTP MCP server domains to this list when
the gateway calls those servers. Gateway reachability is configured separately,
for example through `network.topologyAttach`.

With no other agent domain requirements, the compiler SHOULD emit
`"network": {"allowDomains": []}`. AWF accepts this empty list and denies
unlisted agent domain access while preserving separately configured gateway
reachability. AWF does not inspect HTTP MCP server declarations or remove
domains already supplied by a compiler.

When the agent must call a remote server directly, users add its domain to
gh-aw's `network.allowed` (AWF's `network.allowDomains`). The compiler-side
automatic-domain fix is tracked in [github/gh-aw#82470](https://github.com/github/gh-aw/issues/82470).

## 6. Standard Input Mode

A conforming implementation MUST accept `--config -` to read configuration
from standard input, enabling programmatic and pipeline scenarios.

## 7. Error Reporting

On parse or validation failure, a conforming implementation MUST:

1. exit with a non-zero status code;
2. emit a diagnostic message identifying the location and nature of the
   error; and
3. refrain from partial execution of the agent command.

For `AWF_CONFIG`, diagnostics MUST identify the environment source and MUST NOT
print its contents, including parser excerpts or user-controlled validation data.

## 8. Environment Merge Semantics

*This section is normative.*

The agent container's environment is constructed by merging variables from
multiple sources. This section defines the merge order and exclusion rules.

> **Note:** For usage guidance, examples, and troubleshooting, see
> [docs/environment.md](environment.md).

### 8.1 Merge Precedence

Variables from the following sources are merged in order of increasing
precedence. A value set at a higher level MUST override the same-named
value from any lower level.

| Level | Source | Description |
|-------|--------|-------------|
| 1 (lowest) | AWF-reserved | Proxy routing, DNS, container paths |
| 2 | `--env-all` | Inherited host environment (when enabled) |
| 3 | `--env-file` | Variables read from a file |
| 4 (highest) | `-e` / `--env` | Explicit CLI key-value pairs |

### 8.2 AWF-Reserved Variables

A conforming implementation MUST set the following variables in the agent
container regardless of user configuration. Values from `--env-all` and
`--env-file` MUST NOT override these variables.

| Variable | Value | Purpose |
|----------|-------|---------|
| `HTTP_PROXY` | `http://<squid-ip>:3128` | Squid forward proxy for HTTP |
| `http_proxy` | `http://<squid-ip>:3128` | Lowercase HTTP alias for network-isolated Compose agents |
| `HTTPS_PROXY` | `http://<squid-ip>:3128` | Squid forward proxy for HTTPS |
| `https_proxy` | `http://<squid-ip>:3128` | Lowercase alias (Yarn 4, undici, Corepack) |
| `NO_PROXY` | `localhost,127.0.0.1,::1,...` | Loopback and container IPs bypassing Squid |
| `SQUID_PROXY_HOST` | `squid-proxy` | Proxy hostname (for tools requiring host separately) |
| `SQUID_PROXY_PORT` | `3128` | Proxy port |
| `PATH` | *(container default)* | MUST use the container's PATH, not the host's |
| `HOME` | *(host user's home, or `--home` override)* | Derived via `sudo`-aware detection unless `--home <path>` selects the agent home |

> **Note:** curl and wget ignore uppercase `HTTP_PROXY` for plain HTTP.
> Standard Compose agents leave `http_proxy` unset and rely on iptables
> DNAT. With `networkIsolation: true`, there is no DNAT fallback, so AWF
> sets `http_proxy` to the same Squid URL as `HTTP_PROXY`.

### 8.3 Excluded Variables

The following variables MUST be excluded from `--env-all` and `--env-file`
passthrough. A conforming implementation MUST NOT inherit them from the host:

| Category | Variables |
|----------|-----------|
| System | `PATH`, `PWD`, `OLDPWD`, `SHLVL`, `_`, `SUDO_COMMAND`, `SUDO_USER`, `SUDO_UID`, `SUDO_GID` |
| Proxy | `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy`, `https_proxy`, `NO_PROXY`, `no_proxy`, `ALL_PROXY`, `all_proxy`, `FTP_PROXY`, `ftp_proxy` |
| Actions runtime credentials | `ACTIONS_RUNTIME_TOKEN`, `ACTIONS_RESULTS_URL`, `ACTIONS_ID_TOKEN_REQUEST_URL`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN` |
| AWF internal controls | `AWF_PREFLIGHT_BINARY`, `AWF_ENSURE_USR_LOCAL_BIN`, `AWF_GEMINI_ENABLED` |

> **Note:** Host proxy variables are read for upstream proxy auto-detection
> (see `--upstream-proxy`) but MUST NOT propagate into the agent container.
> AWF sets its own proxy variables pointing to Squid.

### 8.4 Selectively Forwarded Variables

When `--env-all` is NOT active, a conforming implementation SHOULD forward
the following host variables into the agent container:

| Category | Variables |
|----------|-----------|
| GitHub authentication | `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_PERSONAL_ACCESS_TOKEN` |
| GitHub enterprise | `GITHUB_SERVER_URL`, `GITHUB_API_URL` |
| Docker client | `DOCKER_HOST`, `DOCKER_TLS`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH`, `DOCKER_CONFIG`, `DOCKER_CONTEXT`, `DOCKER_API_VERSION`, `DOCKER_DEFAULT_PLATFORM` |
| User environment | `USER`, `XDG_CONFIG_HOME` |

When `--env-all` IS active, all host variables not in the excluded set
(§8.3) SHALL be forwarded, subject to credential isolation rules (§9).

Actions OIDC request variables MUST be forwarded directly to the api-proxy
sidecar when `apiProxy.auth.type` is `github-oidc` or when
`GH_AW_OTLP_WORKLOAD_IDENTITY` is configured for OTLP exporter workload
identity. They MUST NOT be forwarded to the agent through any environment
input path.

### 8.5 Explicit Overrides

Variables passed via `-e` / `--env` MUST override values from `--env-all`
and `--env-file`.

Reserved proxy routing variables MAY be overridden only via `-e` / `--env`.
Other AWF-reserved variables and source credentials protected by credential
isolation (§9) MUST NOT be overridden.

> **Note:** There is no config-file equivalent for `-e` / `--env`. Individual
> environment variable injection is a runtime concern, not a static
> configuration concern.

## 9. Credential Isolation Semantics

*This section is normative.*

AWF implements defense-in-depth credential isolation for LLM API keys.
Behavior is governed by the value of `apiProxy.enabled`.

> **Note:** For architectural diagrams and protocol-level details, see
> [docs/authentication-architecture.md](authentication-architecture.md).

### 9.1 Source Credentials

A conforming implementation MUST recognize the following environment
variables as *source credentials* — real API keys read from the host:

| Variable | Provider |
|----------|----------|
| `OPENAI_API_KEY` | OpenAI |
| `ANTHROPIC_API_KEY` | Anthropic (Claude) |
| `COPILOT_GITHUB_TOKEN` | GitHub Copilot — enables sidecar routing to `api.githubcopilot.com` (CAPI BYOK / offline mode) |
| `COPILOT_PROVIDER_API_KEY` | GitHub Copilot BYOK provider key (e.g., Azure OpenAI / OpenRouter API key); independently enables sidecar routing — typically combined with `COPILOT_PROVIDER_BASE_URL` to point at an arbitrary upstream |
| `GEMINI_API_KEY` | Google Gemini |
| `GOOGLE_API_KEY` | Google Vertex AI |

The following secondary aliases SHOULD also be recognized:
`OPENAI_KEY`, `CODEX_API_KEY`, `CLAUDE_API_KEY`.

### 9.2 API Proxy Enabled (`apiProxy.enabled = true`)

When the API proxy sidecar is enabled, the following rules apply:

1. Source credentials (§9.1) MUST NOT be exposed in the agent container's
   environment. They SHALL be passed exclusively to the API proxy sidecar.
2. The `--env-all` flag MUST NOT reintroduce excluded credentials into the
   agent environment.
3. A conforming implementation MAY inject *placeholder values* into the
   agent container for tool compatibility (e.g.,
   `OPENAI_API_KEY=sk-placeholder-for-api-proxy`). Placeholder values are
   not secrets and MUST NOT be treated as credentials.
4. A conforming implementation MUST inject *proxy-routing variables* so
   that agent tools reach the sidecar rather than upstream APIs:

   | Agent variable | Value | Purpose |
   |----------------|-------|---------|
   | `OPENAI_BASE_URL` | `http://172.30.0.30:10000` | Routes OpenAI calls to sidecar |
   | `ANTHROPIC_BASE_URL` | `http://172.30.0.30:10001` | Routes Anthropic calls to sidecar |
   | `COPILOT_API_URL` | `http://172.30.0.30:10002` | Routes Copilot calls to sidecar |
   | `GOOGLE_GEMINI_BASE_URL` | `http://172.30.0.30:10003` | Routes Gemini calls to sidecar |
   | `GEMINI_API_BASE_URL` | `http://172.30.0.30:10003` | Alias for compatibility |
   | `GOOGLE_VERTEX_BASE_URL` | `http://172.30.0.30:10004` | Routes Vertex AI calls to sidecar |
   | `FOUNDRY_BASE_URL` | `http://172.30.0.30:10005` | Routes Azure Foundry calls to the optional adapter when configured |

5. The API proxy sidecar SHALL inject the real credentials into upstream
   requests. Sidecar port assignments: 10000 (OpenAI), 10001 (Anthropic),
   10002 (Copilot), 10003 (Gemini), 10004 (Vertex AI), and 10005 (Azure
   Foundry, optional; binds only when configured).

6. A conforming implementation MUST forward the following OpenTelemetry
   variables from the host into the **api-proxy sidecar** container so that
   the sidecar can participate in the distributed trace established by the
   workflow:

   | Variable | Description |
   |----------|-------------|
   | `GH_AW_OTLP_ENDPOINTS` | JSON array of `{url, headers}` objects for fan-out export to multiple OTLP collectors. Takes priority over `OTEL_EXPORTER_OTLP_ENDPOINT`. |
   | `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP/HTTP collector URL. Single-endpoint fallback when `GH_AW_OTLP_ENDPOINTS` is absent. |
   | `OTEL_EXPORTER_OTLP_HEADERS` | Comma-separated `key=value` auth headers for the OTLP endpoint. Only used with `OTEL_EXPORTER_OTLP_ENDPOINT`. |
   | `OTEL_SERVICE_NAME` | Service name tag. Defaults to `awf-api-proxy` when not set. |
   | `GITHUB_AW_OTEL_TRACE_ID` | W3C trace-id of the parent workflow trace. |
   | `GITHUB_AW_OTEL_PARENT_SPAN_ID` | W3C span-id of the parent workflow span. |

   These variables are NOT forwarded to the agent container via this mechanism;
   the agent receives OTEL variables through the standard `OTEL_*` prefix
   forwarding described in §8.4.

   The sidecar selects its exporter using the following priority order:

   1. `GH_AW_OTLP_ENDPOINTS` (JSON array) — spans are exported concurrently to
      all listed endpoints (fan-out mode); partial failures on individual
      endpoints do not block others.
   2. `OTEL_EXPORTER_OTLP_ENDPOINT` (single URL) — legacy single-endpoint mode.
   3. Neither set — the sidecar writes span NDJSON to
      `/var/log/api-proxy/otel.jsonl` as a local fallback.

   When `GITHUB_AW_OTEL_TRACE_ID` / `GITHUB_AW_OTEL_PARENT_SPAN_ID` are
   present and valid hex, each sidecar span is created as a child of the
   specified parent span, enabling end-to-end distributed tracing from the
   GitHub Actions workflow through the api-proxy to the LLM provider.

### 9.3 `apiProxy.enabled` Deprecated

`apiProxy.enabled` is **deprecated and ignored**. The API proxy sidecar is always started; there is no disabled mode. Setting `apiProxy.enabled: false` in a config file is silently ignored for backward compatibility. The CLI flag `--enable-api-proxy` is similarly ignored; `--no-enable-api-proxy` is rejected at runtime with an error.

Credential isolation described in §9.2 therefore always applies: source credentials are never forwarded directly to the agent container.

### 9.4 Credential Exclusion

*This constraint is normative for tools generating AWF configurations.*

Because the API proxy sidecar is always active, source credentials (§9.1) are always excluded from the agent environment and held in the sidecar. A conforming implementation MUST NOT rely on `environment.excludeEnv` to suppress API keys — the sidecar handles exclusion automatically.

Tools that compile AWF configurations (e.g., `gh-aw`) MUST ensure that when an LLM agent requires an API key (OpenAI, Anthropic, Gemini, etc.), the real key is held by the sidecar and a placeholder is injected for tool compatibility.

### 9.4 One-Shot Token Protection

Real credentials forwarded to the agent — GitHub tokens (`GITHUB_TOKEN`, `GH_TOKEN`) and any non-LLM credentials — MUST
be protected by the one-shot-token mechanism. Protected tokens are cached
on first access and removed from `/proc/self/environ` to prevent
environment variable inspection.

The default protected token list is:

```
COPILOT_GITHUB_TOKEN, GITHUB_TOKEN, GH_TOKEN, GITHUB_API_TOKEN,
GITHUB_PAT, GH_ACCESS_TOKEN, OPENAI_API_KEY, OPENAI_KEY,
ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, CLAUDE_API_KEY,
CODEX_API_KEY, COPILOT_PROVIDER_API_KEY
```

Placeholder compatibility values (§9.2 item 3) are not secrets. However,
provider credential variable names such as `ANTHROPIC_AUTH_TOKEN` MAY remain
on the protection list as defense-in-depth so unexpectedly forwarded real
credentials are still scrubbed on first read.

### 9.5 OIDC Authentication

When `apiProxy.auth.type` is set to `github-oidc`, the API proxy sidecar
exchanges a GitHub Actions OIDC token for a provider-specific access token.
The `apiProxy.auth.provider` field (default: `azure`) selects the token
exchange protocol. A conforming implementation MUST:

1. Forward the common OIDC configuration to the sidecar via the following
   environment variables:

   | Config path | Environment variable | Required | Default |
   |-------------|----------------------|----------|---------|
   | `apiProxy.auth.type` | `AWF_AUTH_TYPE` | ✅ | — |
   | `apiProxy.auth.provider` | `AWF_AUTH_PROVIDER` | No | `azure` |
   | `apiProxy.auth.oidcAudience` | `AWF_AUTH_OIDC_AUDIENCE` | Required for Databricks | *(provider-specific)* |

2. Forward the GitHub Actions OIDC runtime tokens
   (`ACTIONS_ID_TOKEN_REQUEST_URL`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`) to
   the sidecar when `AWF_AUTH_TYPE=github-oidc` or when
   `GH_AW_OTLP_WORKLOAD_IDENTITY` is configured for OTLP exporter workload
   identity. These are injected automatically by the Actions runner when the
   workflow declares `permissions: id-token: write`.

   If OIDC is requested for a provider but these runtime variables are not
   present in the sidecar environment, the provider adapter MUST fail closed
   and return an explicit configuration error (rather than falling back to
   static-key mode).

3. NOT expose the exchanged provider token in the agent container
   environment. The sidecar SHALL inject it into upstream request headers.

#### 9.5.1 Azure Provider (`provider: azure`)

Exchanges the GitHub OIDC JWT for an Azure AD / Microsoft Entra access
token via workload identity federation. The sidecar injects the resulting
token as a Bearer `Authorization` header on upstream requests.

| Config path | Environment variable | Required | Default |
|-------------|----------------------|----------|---------|
| `apiProxy.auth.azureTenantId` | `AWF_AUTH_AZURE_TENANT_ID` | ✅ | — |
| `apiProxy.auth.azureClientId` | `AWF_AUTH_AZURE_CLIENT_ID` | ✅ | — |
| `apiProxy.auth.azureScope` | `AWF_AUTH_AZURE_SCOPE` | No | `https://cognitiveservices.azure.com/.default` |
| `apiProxy.auth.azureCloud` | `AWF_AUTH_AZURE_CLOUD` | No | `public` |

Default OIDC audience: `api://AzureADTokenExchange`

> **Note:** `azureTenantId` and `azureClientId` are required for Azure AD
> federated credential exchange but MAY be omitted when using managed
> identity. See
> [docs/api-proxy-sidecar.md](api-proxy-sidecar.md#oidc-authentication-for-azure-openai)
> for protocol-level details.

#### 9.5.2 AWS Provider (`provider: aws`)

Exchanges the GitHub OIDC JWT for temporary AWS credentials via
`sts.amazonaws.com` `AssumeRoleWithWebIdentity`. The sidecar uses these
credentials to sign upstream requests to AWS Bedrock using SigV4.

| Config path | Environment variable | Required | Default |
|-------------|----------------------|----------|---------|
| `apiProxy.auth.awsRoleArn` | `AWF_AUTH_AWS_ROLE_ARN` | ✅ | — |
| `apiProxy.auth.awsRegion` | `AWF_AUTH_AWS_REGION` | ✅ | — |
| `apiProxy.auth.awsRoleSessionName` | `AWF_AUTH_AWS_ROLE_SESSION_NAME` | No | `awf-oidc-session` |

Default OIDC audience: `sts.amazonaws.com`

> **Note:** AWS Bedrock uses IAM/SigV4 request signing rather than Bearer
> tokens. This means the sidecar MUST sign the complete request (method,
> path, headers, body hash) with the temporary credentials — it is not
> sufficient to inject a single `Authorization` header.

#### 9.5.3 GCP Provider (`provider: gcp`)

Exchanges the GitHub OIDC JWT for a GCP access token via the Security
Token Service (`sts.googleapis.com`), optionally followed by service
account impersonation via `iamcredentials.googleapis.com`. The sidecar
injects the resulting token as a Bearer `Authorization` header.

| Config path | Environment variable | Required | Default |
|-------------|----------------------|----------|---------|
| `apiProxy.auth.gcpWorkloadIdentityProvider` | `AWF_AUTH_GCP_WORKLOAD_IDENTITY_PROVIDER` | ✅ | — |
| `apiProxy.auth.gcpServiceAccount` | `AWF_AUTH_GCP_SERVICE_ACCOUNT` | No | — |
| `apiProxy.auth.gcpScope` | `AWF_AUTH_GCP_SCOPE` | No | `https://www.googleapis.com/auth/cloud-platform` |

Default OIDC audience: `https://iam.googleapis.com/` followed by the `gcpWorkloadIdentityProvider` value. `AWF_AUTH_OIDC_AUDIENCE` overrides this default; the STS audience remains `//iam.googleapis.com/` followed by the provider resource name.

When `gcpServiceAccount` is provided, the sidecar performs a two-step
exchange:

1. Exchange GitHub OIDC JWT for a federated access token via GCP STS
2. Impersonate the service account to obtain a short-lived OAuth2 token

When `gcpServiceAccount` is omitted, only step 1 is performed and the
federated token is used directly. This requires that the federated
principal has direct access grants on the target resource.

#### 9.5.4 Anthropic Provider (`provider: anthropic`)

Exchanges the GitHub OIDC JWT for an Anthropic Workload Identity Federation
token via Anthropic OAuth token endpoint (default:
`https://api.anthropic.com/v1/oauth/token`). The sidecar injects
the resulting token as an `Authorization` header on upstream requests.

| Config path | Environment variable | Required | Default |
|-------------|----------------------|----------|---------|
| `apiProxy.auth.anthropicFederationRuleId` | `AWF_AUTH_ANTHROPIC_FEDERATION_RULE_ID` | ✅ | — |
| `apiProxy.auth.anthropicOrganizationId` | `AWF_AUTH_ANTHROPIC_ORGANIZATION_ID` | ✅ | — |
| `apiProxy.auth.anthropicServiceAccountId` | `AWF_AUTH_ANTHROPIC_SERVICE_ACCOUNT_ID` | ✅ | — |
| `apiProxy.auth.anthropicWorkspaceId` | `AWF_AUTH_ANTHROPIC_WORKSPACE_ID` | Conditional¹ | — |
| `apiProxy.auth.anthropicTokenUrl` | `AWF_AUTH_ANTHROPIC_TOKEN_URL` | ❌ | `https://api.anthropic.com/v1/oauth/token` |

¹ `AWF_AUTH_ANTHROPIC_WORKSPACE_ID` is required when the federation rule covers
multiple workspaces. When the rule is scoped to a single workspace, it may be
omitted.

`anthropicTokenUrl` is non-sensitive and SHOULD be supplied via AWF config (including stdin config via `--config -`); env var support exists for compatibility.

Default OIDC audience: `https://api.anthropic.com`

#### 9.5.5 Databricks Provider (`provider: databricks`)

Exchanges a GitHub OIDC JWT at `<databricksHost>/oidc/v1/token` using
RFC 8693 token exchange and `scope=all-apis`. The sidecar MUST inject the
result as `Authorization: ****** regardless of `authHeader`.

| Config path | Environment variable | Required | Default |
|-------------|----------------------|----------|---------|
| `apiProxy.auth.databricksHost` | `AWF_AUTH_DATABRICKS_HOST` | ✅ | — |
| `apiProxy.auth.databricksClientId` | `AWF_AUTH_DATABRICKS_CLIENT_ID` | No | — |
| `apiProxy.auth.oidcAudience` | `AWF_AUTH_OIDC_AUDIENCE` | ✅ | — |

`databricksHost` MUST be an HTTPS workspace origin without credentials,
path (other than `/`), query, or fragment. Supply `databricksClientId` for
service-principal federation policies; omit it for account-wide policies.
The audience MUST match the federation policy, typically the Databricks
account ID; AWF cannot infer it.

Tokens are bound only to explicitly configured upstream adapters, using the
same origin-binding and first-party-host exclusions as Azure/AWS/GCP.
The selected upstream origin MUST also match `databricksHost`.
Databricks OIDC enables OpenAI and Anthropic agent base URLs and compatibility
placeholders without static keys when their upstream is explicitly configured.
The exchanged token remains in the sidecar. Since no refresh token is issued,
the cached lifetime is bounded by the earliest of the exchange lifetime, a
conservative 300-second cap, and the GitHub JWT expiry. Refresh then uses 75% of
that bounded lifetime (a 300-second token refreshes after 225 seconds).

```yaml
apiProxy:
  targets:
    anthropic:
      host: dbc-1234.cloud.databricks.com
      basePath: /ai-gateway/anthropic
  auth:
    type: github-oidc
    provider: databricks
    databricksHost: https://dbc-1234.cloud.databricks.com
    databricksClientId: <service-principal-application-id>
    oidcAudience: <databricks-account-id>
```

#### Static-key authentication schemes

For `apiProxy.targets.openai` and `apiProxy.targets.anthropic`, `authScheme`
is an optional HTTP authentication scheme token (for example, `Bearer`).
When present, the sidecar sends `<scheme> <key>` in `authHeader` if configured,
otherwise in `Authorization`. Credentials already prefixed with that scheme
(case-insensitive) MUST NOT be prefixed again. Omitting `authScheme` preserves
existing behavior: a custom `authHeader` receives the raw key; otherwise
OpenAI uses bearer auth and Anthropic uses `x-api-key`.
This option affects static keys only, not OIDC token exchange or headers.

### 9.6 DIFC Proxy Credential Isolation

When `security.difcProxy.host` is set, `GITHUB_TOKEN` and `GH_TOKEN` MUST
be excluded from the agent environment. These tokens SHALL be held
exclusively by the external DIFC proxy.

Under `--network-isolation`, the credential-bearing cli-proxy sidecar remains on
`awf-net` only. When `security.difcProxy.host` is classified as external
(`host.docker.internal`, an IP address outside `awf-net`'s subnet, or a dotted DNS name), AWF creates a separate,
credential-free `cli-proxy-egress` relay that is the only CLI-proxy component
dual-homed onto the external bridge; it forwards solely to the configured DIFC
host and port and never receives `GITHUB_TOKEN` or `GH_TOKEN`. When the DIFC
proxy is an attached sibling container already reachable on `awf-net`, no relay
is created.

### 9.7 Secret-Backed OpenAI Target

`apiProxy.targets.openai.baseUrlEnv` names a **runner** environment variable
(typically bound to `${{ secrets.* }}` by the gh-aw compiler) whose value is the
base URL of a private OpenAI-compatible endpoint. This allows `engine: codex`
workflows to route through a sensitive endpoint without writing the URL into
workflow source or generated lockfiles.

```json
{
  "apiProxy": {
    "targets": {
      "openai": {
        "baseUrlEnv": "CODEX_LB_BASE_URL"
      }
    }
  }
}
```

A conforming implementation:

1. MUST read the named variable only in runner-side configuration code, before
   any container starts.
2. MUST require an absolute `http://` or `https://` URL and MUST reject embedded credentials
   (`user:pass@`), query strings, fragments, malformed hosts, unsupported
   schemes, and dangerous service ports. HTTPS is recommended for remote endpoints.
3. MUST derive the host, `host:port`, and optional base path from the URL.
   Explicit ports MUST be preserved for discovery, validation, and inference.
   Non-default ports MUST be authorized only for the trusted API-proxy source
   and the exact configured DNS hostname/port, without widening agent access,
   bypassing Squid, or overriding destination blocks.
4. MUST add the derived destination to the effective Squid policy without
   persisting it in repository configuration, and MUST keep it out of
   `allowedDomains` (it is carried in the sensitive allowlist instead).
5. MUST configure the OpenAI api-proxy adapter with the derived host
   (`OPENAI_API_TARGET`) and base path (`OPENAI_API_BASE_PATH`); the derived
   values take precedence over `apiProxy.targets.openai.host`/`basePath`.
6. MUST exclude the named variable from the primary agent environment, including
   under `--env-all`.
7. MUST redact the URL, host, and `host:port` forms from logs, diagnostics, and
   uploaded audit artifacts (`squid.conf`, `docker-compose.redacted.yml`).
8. MUST fail before agent startup, with an error message that does not contain
   the value, when the variable is unset or invalid.

The same rules apply to agent and detection phases, which share this
configuration path.

### 9.8 Claude Hosted Web Search and Fetch

*This section is normative.*

Anthropic's hosted server tools — `web_search_YYYYMMDD` and
`web_fetch_YYYYMMDD` — are executed by Anthropic infrastructure, not inside the
agent container. Squid therefore only ever observes the Anthropic API endpoint;
the searched or fetched destination is invisible to the domain ACL and to Squid
access logs, and the retrieved content returns inside an already-allowed API
response. Without additional enforcement this is a semantic egress gap: an
indirect prompt-injection and blind-exfiltration channel driven by
model-generated queries and URLs.

Because the api-proxy sidecar is trusted and already inspects Anthropic Messages
bodies, AWF closes the gap there. `apiProxy.hostedWeb.claude` is **config-only**:
there is no CLI flag and no environment alias. AWF serializes the validated
policy into the sidecar as `AWF_CLAUDE_HOSTED_WEB_POLICY`; that variable is an
implementation detail, is generated only from validated configuration, and MUST
NOT be accepted from an agent-controlled source.

```yaml
apiProxy:
  hostedWeb:
    claude:
      enabled: true
      allowedDomains:
        - docs.github.com
        - nodejs.org
      maxUses: 5
```

Blocklist mode:

```yaml
apiProxy:
  hostedWeb:
    claude:
      enabled: true
      blockedDomains:
        - untrusted.example
        - ads.example
```

Prohibit Claude hosted web tools entirely:

```yaml
apiProxy:
  hostedWeb:
    claude:
      enabled: false
```

#### 9.8.1 Configuration Contract

`apiProxy.hostedWeb` and `apiProxy.hostedWeb.claude` are closed objects
(`additionalProperties: false`).

| Property | Type | Required | Semantics |
|---|---|---|---|
| `enabled` | boolean | yes | `false` rejects every matching Claude hosted search/fetch tool. `true` enables enforcement using exactly one configured domain mode. |
| `allowedDomains` | non-empty array of unique domains | conditional | Provider allowlist upper bound. Mutually exclusive with `blockedDomains`. |
| `blockedDomains` | non-empty array of unique domains | conditional | Provider blocklist lower bound. Mutually exclusive with `allowedDomains`. |
| `maxUses` | positive integer | no | Maximum uses AWF permits per matching hosted tool. Request values may only reduce it. |

There is deliberately **no implicit unrestricted `enabled: true` state**: when
`enabled` is `true`, exactly one of `allowedDomains` or `blockedDomains` MUST be
present and non-empty. This prevents a success-shaped configuration that appears
protected while forwarding unrestricted hosted web access. Domains MUST NOT be
combined with `enabled: false`.

Domain values use one canonical syntax: lowercase DNS hostnames with at least
two labels and no URL scheme, path, query, fragment, credentials or port, and no
raw IP address, CIDR, wildcard, `localhost`-style single-label name, Docker
service alias, or empty string. Duplicates are removed after normalization. A
parent domain also covers its subdomains, matching Anthropic's semantics.

Absence of `apiProxy.hostedWeb.claude` MUST disable Claude-hosted search and
fetch. The same disabled default applies independently to omitted `.codex` and
`.gemini` policies. Sidecar adapters MUST enforce this default even when no
serialized policy is supplied, regardless of the selected engine or BYOK
configuration. Existing explicit enabled Claude/Codex allowlist and blocklist
policies retain their behavior.

A compiler such as gh-aw MUST emit an explicit hosted-web policy for workflows
that intentionally use hosted retrieval. Declaring `network.hosted-web` or the
compiler's equivalent explicit policy is required; ordinary network access
does not opt into provider-hosted retrieval.

The hosted-web list is intentionally explicit rather than derived from
`network.allowDomains`. The network list may contain provider API endpoints,
internal services, or ecosystem expansions that are inappropriate to disclose to
or authorize for provider-hosted retrieval. Sensitive, secret-derived allowlist
entries (see [§9.7](#97-secret-backed-openai-target)) MUST NOT be disclosed to
the provider. There is no `network.allowDomains` fallback and no unrestricted
hosted-web setting.

Hosted-web-enforced routes support inspected HTTP requests and SSE responses.
They MUST reject opaque WebSocket upgrades because later frames cannot be
inspected. Compressed request bodies MUST be rejected with
`hosted_web_transport_unsupported`. Embedded batch requests MUST be inspected;
opaque file-backed batch and cache references that hide hosted tools MUST be
rejected.

The behaviour is identical for a JSON file, a YAML file, JSON on stdin, and YAML
on stdin. Validation errors from `--config -` identify `stdin` as the source and
reject the run before any container starts. A compiler therefore only needs to
emit a stable config document:

```json
{
  "network": {
    "allowDomains": ["api.github.com", "docs.github.com"]
  },
  "apiProxy": {
    "hostedWeb": {
      "claude": {
        "enabled": true,
        "allowedDomains": ["docs.github.com"]
      }
    }
  }
}
```

and pipe it to `awf --config - -- <command>`. Compilers do not need to understand
Anthropic request JSON, tool-version names, or api-proxy environment variables;
AWF owns the provider-specific translation and enforcement.

#### 9.8.2 Configuration-Source Precedence

The effective configured policy is selected before request processing:

1. an explicit CLI option, if one is added in a later revision;
2. the AWF configuration document, including JSON or YAML supplied via
   `--config -`;
3. AWF's internal default (hosted retrieval disabled at the sidecar adapter).

#### 9.8.3 Request-Level Precedence

The configured policy is an immutable security boundary. Request-provided tool
settings MAY narrow it but MUST NEVER broaden, remove, replace, or disable it.

| Configured policy | Request tool fields | Effective result |
|---|---|---|
| `enabled: false` | any | Reject (`claude_hosted_web_disabled`) |
| allowlist | none | Inject configured `allowed_domains` |
| allowlist | `allowed_domains` | Intersection of configured and requested |
| allowlist | `allowed_domains` with empty intersection | Reject (`claude_hosted_web_empty_intersection`) |
| allowlist | `blocked_domains` | Reject (`claude_hosted_web_policy_conflict`) |
| blocklist | none | Inject configured `blocked_domains` |
| blocklist | `blocked_domains` | Union of configured and requested |
| blocklist | `allowed_domains` | Reject (`claude_hosted_web_policy_conflict`) |
| any enabled mode | both `allowed_domains` and `blocked_domains` | Reject (`claude_hosted_web_policy_conflict`) |
| `maxUses` configured | `max_uses` omitted | Inject configured value |
| `maxUses` configured | `max_uses` present | `min(configured, requested)` |
| any enabled mode | malformed `max_uses` (zero, negative, non-integer) | Reject (`claude_hosted_web_max_uses_invalid`) |

Cross-mode request restrictions are rejected rather than silently dropped
because Anthropic cannot represent `allowed_domains` and `blocked_domains` on the
same tool definition; rejecting is safer and more diagnosable than pretending
both policies were enforced. AWF-generated values replace the corresponding
request fields only after the effective policy has been calculated: a hosted tool
is never silently stripped, and an unprotected hosted tool is never silently
forwarded.

#### 9.8.4 API-Proxy Behaviour

A conforming implementation:

1. MUST parse and validate the serialized policy once at sidecar startup and MUST
   fail startup — not the first request — on an invalid internal policy.
2. MUST enforce matching hosted tools in Anthropic Messages request bodies,
   including embedded batch requests. A policy MUST NOT mutate an ordinary
   Messages request, including requests to custom Anthropic-compatible endpoints
   that implement no hosted server tools.
3. MUST recognize versioned tool types with a validated `web_search_YYYYMMDD` /
   `web_fetch_YYYYMMDD` matcher — including versions published after this
   revision — rather than a fixed list of exact names.
4. MUST fail closed on a value that claims to be a hosted web tool but does not
   match the versioned form (`claude_hosted_web_tool_unrecognized`), so a future
   or malformed shape can never be forwarded without policy.
5. MUST apply enforcement after generic body parsing and after the other
   Anthropic transforms (model rewriting, prompt-cache optimizations, tool drop,
   custom transform file) so that no other transform can re-expand or remove the
   enforced policy.
6. MUST enforce every matching tool in a request, not only the first.
7. MUST return structured API-proxy errors with the stable `error.code` values
   listed above (HTTP 403 for policy rejections, HTTP 400 for malformed tool
   definitions, domains, or `max_uses`), and MUST NOT include prompts, queries,
   URLs, or request bodies in those errors.

### 9.9 Codex/OpenAI Hosted Web Policy

*This section is normative.*

OpenAI-hosted retrieval executes beyond the AWF network boundary. Squid sees
the permitted OpenAI endpoint, not the searched or fetched destination. AWF
therefore enforces `apiProxy.hostedWeb.codex` inside the trusted API proxy on:

1. Responses requests containing a `web_search` or dated
   `web_search_YYYY_MM_DD` tool; and
2. every request to `/v1/alpha/search`.

The config object is closed and references the same schema, normalization, and
source-precedence contract as `apiProxy.hostedWeb.claude`: `enabled` is
required; `enabled: true` requires exactly one non-empty `allowedDomains` or
`blockedDomains`; `enabled: false` permits neither; and `maxUses`, when present,
is a positive integer. Domains are normalized and validated identically for
both providers. The two policies may coexist in one config.

```yaml
apiProxy:
  hostedWeb:
    claude:
      enabled: true
      blockedDomains:
        - untrusted.example
    codex:
      enabled: true
      allowedDomains:
        - docs.github.com
        - nodejs.org
      maxUses: 5
```

Configuration-source precedence is:

1. an explicit CLI option, if one is added in the future;
2. the validated AWF document, including JSON/YAML via `--config -`; and
3. hosted retrieval disabled at the sidecar adapter.

The initial implementation is config-only. `AWF_CODEX_HOSTED_WEB_POLICY` is an
internal transport generated from validated config and cannot independently
override it. Omission MUST disable Codex-hosted retrieval, regardless of engine
or BYOK configuration. Explicit enabled allowlist/blocklist semantics remain
unchanged.

#### 9.9.1 Request Precedence

The configured policy is immutable. A request can only narrow it. OpenAI can
represent allowed and blocked filters together, so the canonical cross-mode
rule is to preserve the request's opposite-mode restriction while applying the
configured mode; no restriction is silently removed.

| Config mode | Request filters | Effective filters |
|---|---|---|
| disabled | Any Responses hosted tool or standalone request | Reject with `codex_hosted_web_disabled` |
| allow | none | Inject configured `allowed_domains` |
| allow | `allowed_domains` | Intersect with configured allowlist; reject an empty result |
| allow | `blocked_domains` | Inject configured allowlist and preserve request blocklist |
| block | none | Inject configured `blocked_domains` |
| block | `blocked_domains` | Union with configured blocklist |
| block | `allowed_domains` | Preserve request allowlist and inject configured blocklist |

Both request filter arrays, when present, must be non-empty valid domain lists.
On the standalone route, the effective `settings.filters` is applied again to
each `commands.search_query[].domains` and `commands.image_query[].domains`
list. An allowlist is intersected; blocked domains are removed; and an empty
effective query scope rejects with `codex_hosted_web_empty_query_scope` rather
than falling back to the request-level scope.

Literal HTTP(S) URLs in `commands.open[].ref_id`,
`commands.find[].ref_id`, and `commands.screenshot[].ref_id` are host-checked
against both effective lists. Non-URL provider reference IDs remain valid.
A malformed URL/host rejects; a disallowed host rejects with
`codex_hosted_web_url_disallowed`.

The **most restrictive** applicable configured, request, per-query, and URL
scope governs each retrieval. No scope can relocate or widen authority granted
by another. `network.allowDomains` and `network.sensitiveAllowDomains` are
never copied into provider policy or request bodies.

#### 9.9.2 Access Modes, Limits, and Unknown Shapes

Responses `external_web_access` and `indexed_web_access` values must be
booleans. Standalone `settings.external_web_access` accepts booleans or the
current `cached`, `indexed`, and `live` modes. Unknown future values fail closed
with `codex_hosted_web_access_invalid`; they are never interpreted as
permissive.

For Responses tools, configured `maxUses` is injected as `max_uses`, or
resolved as `min(configured, requested)`. Malformed, zero, negative, or
non-integer request values reject. `/v1/alpha/search` exposes no equivalent
per-request cap, so a configured `maxUses` rejects that route with
`codex_hosted_web_max_uses_unsupported` rather than being silently ignored.

Recognized standalone command families are `search_query`, `image_query`,
`open`, `click`, `find`, and `screenshot`. Unknown command shapes and malformed
dated hosted-tool names fail closed. Enforcement runs after existing OpenAI
body/model transforms and immediately before dispatch, so no later transform
can remove or expand the effective policy.

OpenAI Chat hosted search MUST be rejected because it has no supported
provider-enforced domain filters. Ordinary Chat requests without hosted search
remain unchanged. The HTTP/SSE, WebSocket, and batch inspection requirements
in [§9.8.1](#981-configuration-contract) also apply to OpenAI routes.

#### 9.9.3 Stable Errors and Compiler Contract

Policy failures use `invalid_request_error` envelopes with stable
`codex_hosted_web_*` codes:

| Code | Meaning |
|---|---|
| `codex_hosted_web_disabled` | Hosted retrieval is prohibited |
| `codex_hosted_web_filter_invalid` / `codex_hosted_web_domain_invalid` | Malformed filters or domains |
| `codex_hosted_web_empty_intersection` / `codex_hosted_web_empty_query_scope` | Narrowing produced no permitted scope |
| `codex_hosted_web_url_invalid` / `codex_hosted_web_url_disallowed` | Literal URL is malformed or outside policy |
| `codex_hosted_web_access_invalid` | Unknown hosted-access mode |
| `codex_hosted_web_max_uses_invalid` / `codex_hosted_web_max_uses_unsupported` | Invalid cap or route cannot enforce it |
| `codex_hosted_web_tool_unrecognized` / `codex_hosted_web_command_unrecognized` / `codex_hosted_web_shape_invalid` | Unknown future or malformed hosted-search shape |

Errors do not include prompts, queries, literal URLs, or request bodies.
Serialized internal policy is validated during sidecar startup. Ordinary
OpenAI-compatible requests without a hosted-web surface are unchanged.

Compiler integrations only emit the stable config and pipe it to
`awf --config - -- <command>`; they do not need to understand provider routes,
body fields, tool versions, or internal environment variables.

### 9.10 Trusted LLM Services

The trusted-service contract is an explicit grant of trust to a caller-managed
service, not an isolation boundary from that service's operator. The supported
chain is:

```text
agent -> AWF api-proxy -> Squid -> trusted HTTPS service -> provider
```

AWF MUST retain responsibility for model selection, budget and invocation
guards, credential isolation, and egress enforcement before forwarding inference
requests. A service MUST NOT be selected by an agent-supplied URL or header.
Pointing an engine directly at the service is not this contract.

For Anthropic and OpenAI, configure `apiProxy.targets.<provider>.trustedService`:

```json
{
  "apiProxy": {
    "targets": {
      "anthropic": {
        "trustedService": {
          "endpoint": "https://llm-gateway.example.net/anthropic",
          "secretHeaders": {
            "x-corporate-token": "CORPORATE_LLM_TOKEN"
          }
        }
      }
    }
  }
}
```

`secretHeaders` maps supplemental header names to **runner environment variable
names**, never literal secret values. AWF MUST reject invalid names and values,
case-insensitive duplicates, and reserved authentication, routing, framing, and
hop-by-hop headers, including the configured provider authentication header and
the reserved trace headers `traceparent`, `tracestate`, and `baggage`.
Agent-supplied values MUST NOT override these headers. Secret source variables
MUST be excluded from the agent even with explicit environment overrides.
Resolved supplemental values MUST NOT be written into public configuration,
reflection, diagnostics, or logs.

The service setting is mutually exclusive with the same provider's `host`,
`basePath`, secret-backed base URL, and equivalent environment/CLI overrides.
Experimental task-level model routing and AWS/GCP OIDC request signing are not
supported with this contract. The service is not an HTTP forward proxy: it must
implement the selected provider's API at the configured path prefix. HTTP and SSE
streaming are supported; WebSocket upgrades fail closed with HTTP 503.

#### Standalone AWF recipe

Provision a service with a valid HTTPS certificate at the example endpoint above,
replace that endpoint with its real address, and save the JSON as
`/tmp/trusted-service.json`. The service must accept Anthropic Messages requests
under `/anthropic/v1/messages`, require `x-corporate-token`, and forward the
request and AWF-injected `x-api-key` to `https://api.anthropic.com/v1/messages`.
Keep its own secret store and logs outside all agent-accessible mounts.

With a matching AWF source build and Claude already installed on the runner:

```bash
read -rs -p 'Anthropic API key: ' ANTHROPIC_API_KEY; echo
read -rs -p 'Corporate header value: ' CORPORATE_LLM_TOKEN; echo
export ANTHROPIC_API_KEY CORPORATE_LLM_TOKEN
sudo --preserve-env=ANTHROPIC_API_KEY,CORPORATE_LLM_TOKEN \
  awf --build-local --config /tmp/trusted-service.json -- \
  claude -p 'Reply with hello'
unset ANTHROPIC_API_KEY CORPORATE_LLM_TOKEN
```

The agent still uses AWF's internal Anthropic endpoint. Do not set its
`ANTHROPIC_BASE_URL` to the service, pass real keys with `--env`, or add the
service/provider to its general domain allowlist. For a corporate CA, configure
`apiProxy.caCert` with the runner's CA certificate file. This is a standalone
AWF recipe, not supported workflow frontmatter.

The service receives the provider authentication that AWF normally injects,
alongside the configured supplemental headers. Its operator can therefore read
provider credentials, prompts, responses, and corporate headers. The caller MUST
trust that operator and provision the service to forward only to its intended
provider. AWF authenticates the provider request; the service is responsible for
its onward TLS connection, destination restrictions, and credential handling.
The service MUST NOT echo credentials into response bodies or headers, including
authentication errors and debugging responses. Responses are operator-controlled
data returned to the agent, not a credential-isolation boundary against the
service itself.
The service MAY instead add corporate headers using its own secret store;
ordinary Copilot BYOK `extraHeaders` remain non-sensitive and MUST NOT be used
for secret values.

#### Addressing and network admission

This contract supports a caller-managed remote HTTPS endpoint reachable from
Squid using the existing Docker API-proxy topology. Alternate sandbox runtimes
are rejected before startup. Endpoints use a DNS hostname
and HTTPS port 443; an optional URL path is the upstream path prefix. Userinfo,
query strings, fragments, traversal paths, raw IP addresses, and non-default
ports are not supported. The caller owns DNS,
certificate provisioning, service startup, health, and teardown. Loopback on the
runner is not loopback in Squid. Docker service names, host-published ports,
ARC/DinD-only aliases, enclave networks, and microVM-local receivers MUST NOT be
assumed reachable merely because a GitHub Actions `services:` entry exists.
AWF does not automatically attach service containers or admit arbitrary network
peers.

The configured service is an upstream of the trusted API proxy, not a new
destination granted to the agent. Its admission MUST NOT widen global agent
egress. AWF MUST enforce `network.blockDomains` before forwarding to the service.
Service-scoped deny rules must precede the trusted API-proxy source's broader
Squid allow rule; traversing Squid alone does not enforce the agent's domain ACL
on sidecar traffic. The caller MUST NOT
add the service to the agent's general allowlist to make the chain work.
AWF verifies the service's TLS certificate and hostname; private CAs use
`apiProxy.caCert`, not disabled certificate verification.

Invalid configuration, missing secrets, unreachable destinations, TLS failures,
and redirects MUST fail closed. They MUST NOT cause a retry against a different
target or direct-provider bypass. A failed service must not be made usable by
relaxing agent egress. Streaming and provider error handling remain the existing
API-proxy protocol, not a second forwarding API.

#### Agent-native telemetry handoff

[AWF #10445](https://github.com/github/gh-aw-firewall/issues/10445) owns the
agent-facing OTLP gateway. This contract does not implement that gateway, and
the API proxy's own span exporter is not evidence that native agent export is
available.

Once that gateway is available, a trusted service receiver MAY be its configured
**default collector**. The intended chain is:

```text
agent SDK -> AWF-owned OTLP gateway -> default service receiver -> collectors
```

The gateway MUST retain collector authentication in trusted infrastructure,
rewrite agent exporter settings to its internal ingestion endpoint, and prevent
per-signal overrides from selecting external receivers. It MUST send agent
telemetry only to the default receiver. Fan-out, span mutation, and onward
authentication belong to the service; AWF need not be a programmable span
processor. Existing fan-out of AWF's own spans is unchanged.

A native-telemetry recipe MUST NOT be advertised until #10445 supplies and tests
the gateway configuration and version floor. Its integration test must send
traces, metrics, and logs from a mock instrumented agent, verify receiver-side
mutation/fan-out, and inspect agent configuration and artifacts for collector
credentials. Forwarding external `OTEL_*` destinations or credentials directly
to the agent is not an interim implementation of this contract.

#### Versioning and compiler ownership

Consumers MUST require a schema and matching CLI/API-proxy image that implement
the trusted-service fields. Older releases and the closure of #4849/#4859 do not
establish support. Until a release publishes this contract, use a matching source
build (`--build-local`); there is no claimed released minimum version. A compiler
handoff MUST pin the first supporting release (or a later compatible release),
not infer support from an unrelated connectivity flag or a `latest` image.

`gh-aw` owns workflow frontmatter, engine capability configuration, GitHub
Actions service declarations/lifecycle, secret binding, and compilation. Before
publishing a workflow-frontmatter recipe, it must hand off validated AWF
configuration and secret references, establish the supported service addressing,
and gate LLM and native-telemetry support independently on their minimum
versions. See [gh-aw #38925](https://github.com/github/gh-aw/issues/38925).

### 9.11 Gemini Hosted Web Policy

*This section is normative.*

Google-hosted retrieval runs outside the agent's network boundary. AWF MUST
enforce `apiProxy.hostedWeb.gemini` at the sidecar adapter on both Gemini and
Vertex routes using `AWF_GEMINI_HOSTED_WEB_POLICY`. This internal variable MUST
come only from validated AWF configuration, never from the agent. Invalid
serialized policy MUST fail sidecar startup.

The config object shares Claude's closed-object shape, domain normalization,
and `maxUses` validation in [§9.8.1](#981-configuration-contract): `enabled` is
required; `enabled: true` requires exactly one non-empty `allowedDomains` or
`blockedDomains`; `enabled: false` permits neither; and `maxUses`, when present,
MUST be a positive integer. An omitted policy MUST default to disabled at the
adapter, regardless of engine or BYOK configuration. There is no
`network.allowDomains` fallback or unrestricted mode.

```yaml
apiProxy:
  hostedWeb:
    gemini:
      enabled: true
      blockedDomains:
        - untrusted.example
        - ads.example
```

**Configuration acceptance does not imply supported tool execution.** All
Gemini hosted retrieval is currently unsupported, including Google Search under
either enabled allowlist or blocklist policies. Matching tools MUST be rejected
before upstream dispatch with `gemini_hosted_web_policy_unsupported`.

The Gemini Developer API does not support `excludeDomains`; the
[public JavaScript SDK's Developer API converter](https://github.com/googleapis/js-genai/blob/0d73363e6cc1a88684963395c18cc518e2d3c2ac/src/converters/_models_converters.ts#L3290-L3306)
rejects that field. AWF MUST NOT invent or inject an unsupported domain
filter. Vertex routes MUST use the same conservative rejection because the
exclusion filter's subdomain semantics are not established. Neither route
currently offers a domain-scoped hosted-retrieval opt-in.

| Surface | Required behavior |
|---|---|
| `googleSearch` / `google_search` | Reject under either enabled domain mode; no supported domain boundary |
| `urlContext` / `url_context` | Reject; no supported provider filter enforces the domain boundary |
| `googleSearchRetrieval` / `google_search_retrieval` | Reject; no supported provider filter enforces the domain boundary |
| `enterpriseWebSearch` / `enterprise_web_search`, `retrieval`, `googleMaps` / `google_maps`, `fileSearch` / `file_search` | Reject; no supported provider filter enforces the domain boundary |
| Unknown retrieval shapes | Fail closed rather than forwarding without a proven bound |

The stable config shape retains `allowedDomains`, `blockedDomains`, and
positive-integer `maxUses` validation. Accepting any of these fields MUST NOT
authorize unsupported provider tools or silently discard a configured bound.
Request-provided exclusions MUST NOT bypass the rejection.

Gemini Interactions typed retrieval tools MUST fail closed as unsupported
because no provider-enforced domain filter has been proven for that surface.
Non-retrieval tool declarations, including function declarations, remain
unchanged.

Agent-backed Interactions (including Deep Research via top-level `agent`) can
enable hosted retrieval without `tools`. All such requests MUST be rejected:
disabled for omitted/disabled policies, unsupported for enabled policies.

HTTP requests and SSE responses are supported. Hosted-web-enforced routes MUST
reject opaque WebSocket upgrades because AWF cannot inspect later frames.
Compressed request bodies MUST be rejected with `hosted_web_transport_unsupported`.
Opaque batch and `cachedContent` / `cached_content` references MUST be rejected
rather than allowing uninspected hosted retrieval.

## 10. AI Credit and Runtime Controls

### 10.1 Budget Steering

Budget steering is **on by default**. When `apiProxy.steering.budget` is
`true` or omitted (CLI: `--steering-budget`, or no flag), AWF sets
`AWF_ENABLE_TOKEN_STEERING=true` in the api-proxy sidecar. Setting the field to
`false` (or `apiProxy.enableTokenSteering: false`; CLI: `--no-steering-budget`)
turns notices off; thresholds remain observable but no warning messages are
injected.

The switch also enables per-response output-token notices at 50% and 75% of an
explicit request output cap and on a provider-reported output-limit hit. They
are conversation-scoped and use the same tool-result delivery and claim rules.
See [output-token steering](api-proxy-sidecar.md#runtime-and-ai-credit-steering)
for cap detection, ranking, and audit details.

```yaml
apiProxy:
  maxAiCredits: 300
  steering:
    budget: true   # default; set to false to turn AI-credit and time notices off
container:
  agentTimeout: 20
```

`steering.budget` is a boolean. Credit notices use `apiProxy.maxAiCredits`, or
the hard cap when it is not set; time notices use `container.agentTimeout`.
An optional, config-only `apiProxy.steering.deadlineMs` sets an absolute Unix
timestamp in milliseconds for an earlier advisory deadline, such as a GitHub
Actions step timeout. AWF uses the earlier of that timestamp and its own hard
deadline. This also works without `container.agentTimeout`; it never changes
AWF's hard-stop duration. Integrations must calculate this timestamp from their
own timeout's start time, not from the later AWF agent start.
Thresholds, triggers, wording, and placement are fixed by AWF and are not
configurable. `apiProxy.steering` is a closed object: unknown keys are rejected.

`apiProxy.enableTokenSteering` (CLI: `--enable-token-steering`) is an alias for
`apiProxy.steering.budget`. Setting the alias and `steering.budget` to different
values (in the config file, or `--enable-token-steering` with
`--no-steering-budget` on the CLI) is a configuration error. A CLI flag for
either name takes precedence over the config file.

When `steering.budget` is enabled, the proxy tracks AI-credit and runtime
thresholds at 80%, 90%, 95%, and 99%, plus one "little left" trigger per kind
(below). Each kind is tracked independently: credit notices are always available
because the hard cap applies even without `maxAiCredits`, while time notices
are sent only when `container.agentTimeout` or `apiProxy.steering.deadlineMs` is set. Credit thresholds use the lower of configured
`maxAiCredits` and the operator-controlled hard cap (10,000 credits by default; the hard cap is
the ceiling when `maxAiCredits` is not configured). Runtime thresholds use the
host start marker published when `runAgentCommand` begins waiting, after
container startup and harness observation. For Docker and gVisor, the host
timeout and API proxy use that same start time and deadline, including across
retries. Other runtimes retain an advisory start at their host execution handoff.
The agent does not write or receive a dedicated mount of this marker, and enforcement
never reads it. An earlier advisory deadline changes only the notices and their
thresholds, measured from that same host start; it does not stop the agent.

Warnings are advisory and are injected into a later eligible outbound model
request after a threshold crossing. They do not interrupt an in-progress model
request or tool, extend a timeout, raise a budget, guarantee a later request, or
guarantee that the agent completes or submits work. If the budget is already
exhausted, normal terminal rejection remains in effect.

A harness resends its own copy of the conversation on every turn, so an injected
notice lasts one turn. The proxy therefore delivers the current time warning and
the current AI-credit warning to **every conversation in the run, once each**,
on that conversation's own next eligible request:

- A **conversation** is identified by an opaque key derived from its opening:
  the system prompt or instructions plus the opening user turn (every message
  before the model's first reply, which for most harnesses is the first user
  message). The key is an HMAC-SHA-256 under a random secret generated when
  the api-proxy starts and kept in memory only, so it is comparable only
  within one proxy process and does not reveal prompt content; a restart
  changes every key.
  Prompt-cache markers (`cache_control`, `copilot_cache_control`) and Claude
  Code's per-request `x-anthropic-billing-header` system block are ignored.
- An **eligible request** ends with a tool result: a `tool` message (Chat
  Completions), a final user message with `tool_result` blocks (Messages,
  including Claude on Vertex `:rawPredict`/`:streamRawPredict` and Claude on
  Bedrock `/model/<id>/invoke`/`/model/<id>/invoke-with-response-stream`; a
  body with an `anthropic_version` field is read as Messages), a tool output
  item such as `function_call_output` (Responses; an input message without a
  `role` counts as a user message), or function responses (Gemini). Other
  requests, such as a harness request to summarize the conversation, are left
  unchanged. Token-counting requests (such as `/v1/messages/count_tokens`) and
  compaction requests (`/v1/responses/compact`) are not working model calls
  and never carry or acknowledge a warning.
- A Responses request continuing a stored response with `previous_response_id`
  (or a non-null `conversation`) has no history to hash. All such requests
  together count as one conversation, recorded alongside the hashed ones: each
  warning goes to one of them per run, independently of hashed conversations,
  under the same pending, acknowledgement and in-flight rules.
- The proxy records, per warning kind, the latest warning each conversation has
  received, only once the request carrying it is acknowledged. The record is
  bounded to 1,024 conversations, dropping the one notified least recently. A
  conversation whose opening changes (for example after compaction), or that
  was dropped or outlived a proxy restart, hears the current warning once more.
- A sub-agent started from a copy of another conversation shares its opening
  and is treated as having already heard that conversation's warnings.

**"Little left" trigger.** Each kind also sends one notice when little budget
remains, even if no threshold has been crossed: when the remaining AI credits
are at most five times the average cost of the run's recent priced model
requests (about five requests' worth), or when at most five minutes remain
before the deadline. It fires only once at least 50% of the budget or deadline
has been used, and at most once per run for each kind. It then becomes that
kind's current warning and reaches each conversation once, like a threshold
warning. Without a recent request cost, the credit trigger does not fire.

Warnings of one kind are ordered by rank. A threshold warning ranks as its
percentage; the "little left" warning ranks just above the highest threshold
already crossed when it fires (including thresholds crossed in the same
update) and below the next threshold. For example, fired between 90% and 95%
it ranks 90.5: it supersedes the 80% and 90% warnings, and the 95% and 99%
warnings supersede it.

At most one warning is injected per request, carrying the highest-ranked
warning the conversation has not yet received. For equal ranks, time
warnings precede AI-credit warnings. A conversation that receives a newer
warning never receives an older (lower-ranked) one of the same kind (time or
AI credits).
Classifier requests, malformed JSON, unsupported body shapes, or any request
that cannot be modified do not consume pending warnings. A warning injected
into a request counts as delivered once the upstream response arrives with a
2xx status (streaming or not, even if the client closes early). Non-2xx
responses, requests rejected by a guard or by request transformation, and
clients that disconnect before the upstream response arrives leave the warning
pending for that conversation's next eligible request. While a request carrying
a warning is in flight, concurrent requests in the same conversation do not
repeat it; different conversations may each carry it at the same time.

The `token-usage.jsonl` record of a request carrying a warning includes
`steering: {type, threshold}` only on the run's first delivery of that
threshold (at most once per threshold per run), and `steering_delivery:
{type, trigger, threshold, conversation, first}` on every delivery. `trigger`
is `"threshold"` for a threshold warning (`threshold` is 80, 90, 95 or 99) or
`"little_left"` for the "little left" warning (`threshold` is `null`). The
"little left" warning has no threshold of its own, but when a delivery of it
supersedes crossed thresholds of the same kind that have not yet been recorded
(for example, one request crosses 80% and triggers it), that record also
carries `steering` for the highest of them, since the warning states the
amount actually used and so conveys that threshold. That threshold then counts
as recorded, so `steering` stays at most once per threshold per run;
`steering_delivery` keeps `trigger: "little_left"` and `threshold: null`.
`first` is true on the run's first delivery of the warning. `conversation` is a 12-hex-character prefix of the conversation key, an
opaque per-run identifier comparable only within one run that does not reveal
prompt content. It is `null` in two cases: (a) a Responses request that
continues a stored response, which shares one entry and receives each notice
once per run; (b) an eligible request whose opening cannot be keyed, such as
Responses input that starts with a `reasoning` item, which uses run-level
state.

The warning formats are:

```
[AWF AI CREDIT WARNING] <used> of <ceiling> AI credits are used; at the current rate about <N> more model requests fit. <directive>
[AWF TIME WARNING] <elapsed> of <timeout> minutes have passed; about <M> minutes remain. <directive>
```

where `<directive>` is, word for word and for every conversation:

```
If you are responsible for this workflow's final output, stop the remaining work and submit it now with what you have. Otherwise, finish your current step and return what you have to the agent that started you.
```

Every warning, threshold or "little left", uses these formats, with facts
computed when the warning is added to a request. `<N>` is the remaining
credits divided by the average cost of the run's 10 most recent priced model
requests, excluding routing-classifier requests, rounded down ("less than one
more model request fits" below one). With no recent request cost, the clause
is omitted (`<used> of <ceiling> AI credits are used.`). Credits are shown
to about three significant digits of the ceiling (as many decimal places as
that needs, so very small ceilings such as 0.0000001 keep meaningful values),
with `<used>` rounded up and `<ceiling>` rounded down, so a warning never
overstates what is left (299.7 of 300 reads `300 of 300`). `<elapsed>` is whole
minutes rounded down and `<M>` is rounded ("less than a minute remains" under
one minute). Each agent reads the directive according to its own role; the
proxy does not determine which conversation is the main agent.

**Provider-specific injection rules:**

Every notice is added at the end of the conversation, after the last tool
result. The proxy never changes the top-level system prompt, `instructions`,
`systemInstruction`, tools, or earlier conversation items, so the provider
prompt-cache prefix (including any cache breakpoint the harness or
`anthropicAutoCache` placed on the last existing block) is preserved and the
notice request reads the cache like its neighbours. Once delivered to a
conversation, the notice is not added to its later requests.

- **OpenAI / Copilot Chat Completions** — the proxy appends a final `{ "role": "user", "content": "<message>" }` message after the last message (typically the last `tool` message). When translated to Responses, it remains the final `input` item; it is not moved into `instructions`.
- **OpenAI / Copilot Responses** — the proxy appends one final `developer` message item to `input`, after all existing items (including tool results), leaving `instructions`, tools, existing input items, and streaming fields unchanged. A string `input` becomes a single user message followed by the notice. When translated to Chat Completions, it remains the final message and the leading system message from `instructions` is unchanged.
- **Anthropic / Copilot Messages** — the proxy appends a `{ "type": "text", "text": "<message>" }` block to the final user message, after its `tool_result` blocks (Anthropic requires tool results first and allows text after them). String content becomes a text block followed by the notice. `system` is never changed.
- **Gemini** — the proxy appends a `{ "text": "<message>" }` part to the final user turn, after its function responses (a final `function`-role turn is followed by a new user turn holding the notice). `systemInstruction` is never changed.

For Messages, Chat Completions and Gemini, a request whose conversation is
empty or ends in an assistant/model turn (for example an assistant prefill) is
not modified, and the warning stays pending.

Known limitation: on Anthropic models older than Claude Opus 4.5 (for example
Sonnet 4.5 and Haiku 4.5) with extended thinking, a text block in the final user
message starts a new assistant loop, and Anthropic then strips earlier thinking
blocks. The notice request therefore misses the message-prefix cache once (no
worse than the previous system-prompt placement); the next request is
tool-result-only again and reads the cache normally. Claude Opus 4.5 and later
keep earlier thinking blocks by default and are unaffected. AWF does not apply
model-specific handling.

### 10.2 Introspection

The API proxy exposes a `GET /reflect` endpoint on every provider port
(10000–10005; 10005 binds only when Azure Foundry is configured). Each port
returns the same aggregate reflection payload, whose
`endpoints` array lists all provider adapters. Only the management port
(10000, OpenAI) serves `/metrics` and the aggregate `/health`; non-management
ports still serve provider-local `/health` responses.

### 10.3 Max AI Credits Configuration

`maxAiCredits` accepts a positive budget or a disabled value (`-1` or `0`).
Positive whole-number budgets may use a case-insensitive `K` suffix for
thousands or `M` suffix for millions (for example, `20K`, `100M`, `20k`, or
`100m`). These compact values are normalized to numbers before validation and
enforcement; the expanded value must be a safe integer. They are supported by
`--max-ai-credits <number>` and the AWF config file, including stdin config via
`--config -`. A positive budget maps to
the `AWF_MAX_AI_CREDITS` environment variable injected into the api-proxy
container.

Setting `maxAiCredits` to `-1` or `0` disables the configured budget, as if the
field were omitted. AWF does not inject `AWF_MAX_AI_CREDITS` for these values.
For example, `awf --max-ai-credits -1 -- <command>` selects no configured cap.
Other negative values are invalid. The operator-controlled hard cap still
applies.

When configured, the proxy MUST enforce this budget. Once cumulative accounted AI credits reach or
exceed `maxAiCredits`, subsequent requests MUST be rejected with HTTP `403`
and error type `ai_credits_limit_exceeded`.
Usage without resolvable pricing is excluded from these totals and produces a
warning, so enforcement may undercount actual spending.

When `apiProxy.steering.budget` is true, cumulative credits also queue the
80%, 90%, 95%, and 99% advisory warnings. This warning path does not alter credit
accounting or terminal rejection.

Regardless of `maxAiCredits` configuration, AWF always enforces a hard cap,
defaulting to **10,000 accounted AI credits**. Operators MAY lower or raise it
by setting `AWF_AI_CREDITS_HARD_CAP` in the host environment before invoking AWF
(or directly on the api-proxy container). The value MUST be a positive finite
number; unset, empty, unparseable, zero, negative, or non-finite values retain
the 10,000-credit default. There is no value that disables the hard cap.

AWF forwards this host variable only to the api-proxy, not to the sandboxed
agent, including with `--env-all`. Agent `--env` / `--env-file` values do not
configure the cap. When using `sudo`, preserve the host variable explicitly.
The counter is per-run and is not persisted; changing the operator setting
requires a new invocation.

When cumulative accounted AI credits reach this hard
cap, subsequent requests MUST be rejected with HTTP `403` and error type
`ai_credits_limit_exceeded`, and the error/log payload MUST include
`hard_cap: true`.

If both limits are present, the effective enforcement threshold is the lower of:
- configured `maxAiCredits`
- the operator-controlled hard cap (10,000 by default)

Setting `maxAiCredits` above the hard cap MUST NOT raise the effective limit.
Agent-facing errors MUST NOT name the operator environment variable or explain
how to raise the cap.

### 10.3.1 Model Name Resolution for Pricing

The AI credits guard resolves model names using this lookup order:

1. **Operator provider overlay** — model prices configured under
   `apiProxy.providers`. These explicit overrides take precedence over every
   other source.
2. **Versioned shared catalog** — provider-scoped prices supplied in
   `apiProxy.modelPricingCatalog`. This catalog is pinned by its `catalogId`
   and `version` and takes precedence over runtime and bundled prices.
3. **Runtime provider metadata** — authoritative token prices discovered from
   the configured provider. Complete fresh prices take precedence over fetched
   central prices. Copilot supports this today.
4. **Fetched central catalogue** — validated fresh reviewed-source tariffs in
   the exact applicable provider/channel/deployment scope. Currently supports
   Copilot API token tariffs, not native-provider or custom/BYOK mappings.
5. **Curated pricing table** — a built-in table of known models with exact pricing.
6. **Bundled models.dev catalog** — an offline snapshot used when the model is
   not found in the higher-priority sources.

The existing incomplete-provider component merge remains the fallback when no
applicable fresh central tariff exists. Disabled, offline, unavailable or denied
feeds do not remove those approved existing pricing paths. See the
[publication and loader contract](model-catalogue-publication.md) for authentication,
immutable request revisions, freshness, unsupported harness rejection and scope.

Legacy model names are **canonicalized** before lookup: provider prefixes
(e.g. `copilot/`) are stripped, and separators (`.`, `_`, `-`) are treated
as interchangeable. For example, `copilot/claude-sonnet-4.6`,
`claude_sonnet_4_6`, and `claude-sonnet-4-6` all resolve to the same pricing
entry. Version-date suffixes are also normalized. Shared-catalog entries and
bundled pricing require an exact canonical model match; family estimates below
do not become exact tariffs. `apiProxy.providers` retains its
explicit longest-prefix override behavior.
Fetched central tariffs instead match only the exact reviewed provider-qualified,
raw or lookup identity; they do not infer aliases, date suffixes or families.

If none of these sources resolves the model, the `defaultAiCreditsPricing` fallback
(if configured) is used. If that is also absent, a concrete named model uses
the same-backend median estimate described below, with a warning. Only usage
with no eligible backend donors remains excluded from AI-credit totals.
Models whose catalog entry carries zero-cost pricing are recognized as known
models with zero AI credit impact and do not produce missing-pricing warnings.

Tiered pricing uses the default-tier prompt threshold. When the applicable
prompt-token count exceeds that threshold, all token categories use the
long-context tier. Runtime Copilot prices, operator overlays, and the shared
pricing catalog can provide this tier; curated prices may also define it.
Overlay tier rates use dollars per token, while curated and shared-catalog rates
use dollars per million tokens. Pricing source, API version, observation time,
selected tier, and any provider-advertised promotion are retained in provenance.
The prompt-token count follows runtime Copilot pricing: Anthropic and Copilot
usage with separately reported cache counts sum input, cache-read, and
cache-write tokens; usage whose input count already includes cached tokens uses
the reported input count.
A validated Copilot `billing.promo` discount applies only to provider-priced
credit components, after tier selection, while the promotion is active (start
inclusive, expiry exclusive). Operator overrides, configured catalogs or
defaults, and fallback components are never implicitly discounted, and
expired, future, malformed, or removed promotions do not reduce accounting.
Logs, token-usage records, and reflection distinguish an advertised promotion
from an applied discount; see the [API proxy guide](api-proxy-sidecar.md).
Failed or empty discovery responses do not replace the last successful runtime
snapshot.

### 10.3.1.1 Versioned Shared Pricing Catalog

Compilers that report inference cost SHOULD pass the exact provider/model rates
they use through `apiProxy.modelPricingCatalog`. AWF consumes the supplied
catalog locally and does not fetch or refresh it, so the compiler's lock pins
the same catalog version for both estimate and enforcement. Updating prices
requires updating the authoritative catalog and recompiling the workflow; an
existing lock continues using its pinned version. `catalogId` and `version`
are included in AI-credit usage logs and reflect state to diagnose mismatches.

The contract is provider-scoped and rates are dollars per million tokens:

```yaml
apiProxy:
  modelPricingCatalog:
    schemaVersion: 1
    unit: USD_PER_1M_TOKENS
    catalogId: github/gh-aw/model-pricing
    version: sha256:<immutable-catalog-digest>
    providers:
      github-copilot:
        models:
          gpt-6.1-sol:
            input: 10
            cachedInput: 1
            cacheWrite: null
            output: 50
            reasoning: 50
            longContext:
              threshold: 100000
              input: 20
              cachedInput: 2
              cacheWrite: null
              output: 100
              reasoning: 100
```

Each catalog model MUST provide `input`, `output`, `cachedInput`, `cacheWrite`,
and `reasoning`, all in USD per million tokens. Use `cacheWrite: null` when no
separate cache-write price applies, and set `reasoning` equal to `output` when
there is no distinct reasoning rate. A model MAY include a `longContext` object
with the same five rates and a positive `threshold` in prompt tokens. When the
prompt-token count is greater than the threshold, every token category uses
that tier; at or below the threshold, the base rates apply. A malformed tier
invalidates the catalog entry. Requiring explicit values makes the catalog
consumer-independent rather than relying on different defaults.
AI-credit accounting treats `reasoning_tokens` as a subset of
`output_tokens`: it prices the remaining output tokens at `output` and the
reasoning tokens at `reasoning`, without double-counting them. If reasoning
usage is absent, all output tokens use the output rate. Cache and input token
totals retain the provider-specific usage semantics described above. Catalog
model matching is exact after canonicalization; provider names support the
aliases listed for `apiProxy.providers`.

Without a supplied catalog, standalone AWF continues to use its local curated
and bundled snapshots without network access. Operators may supply the same
contract directly through the AWF config file for offline runs.

Provider overlays use the models.dev provider structure and per-token dollar
rates:

```yaml
apiProxy:
  providers:
    github-copilot:
      models:
        custom-model:
          cost:
            input: "3e-06"
            output: "1.5e-05"
            cache_read: "3e-07"
            cache_write: "3.75e-06"
            long_context:
              max_prompt_tokens: 100000
              input: "3e-05"
              output: "1.5e-04"
              cache_read: "3e-06"
              cache_write: "3.75e-05"
```

The overlay is passed to both normal and threat-detection API proxy instances
through `AWF_API_PROXY_PROVIDERS`. Provider aliases `github-copilot` and
`copilot` resolve to the Copilot proxy. A `long_context` cost tier uses the
same per-token dollar units as the base `cost` object and its
`max_prompt_tokens` threshold.

### 10.3.2 Default AI Credits Pricing (Fallback)

`defaultAiCreditsPricing` is an optional object with `input` and `output`
fields (both required, in $/1M tokens), plus optional `cachedInput` and
`cacheWrite` fields and an optional `reasoning` rate. `reasoning` defaults to
`output`; reported reasoning tokens are priced separately using that rate.

It is supplied via the AWF config file and maps to the
`AWF_DEFAULT_AI_CREDITS_PRICING` environment variable (JSON string) injected
into the api-proxy container.

When configured, any model not found in the operator overlay, shared catalog,
runtime provider metadata, curated built-in pricing table, or bundled models.dev
catalog uses these rates as a fallback for AI credits calculation.

### 10.3.3 Missing Model Pricing Warnings

Copilot listings with `billing.token_prices.batch_size: 0` and explicit zero
input, output, cache-read and cache-write prices in every supplied tier have no
usable runtime tariff. They follow the missing-pricing rules below, not free
accounting. Other malformed tariffs still fail closed. Model-specific guards
(multiplier cap, retirement and model policy) take precedence over pricing errors.

Missing pricing does not make a model unavailable. When a request's model
cannot be priced using provider overlays, runtime metadata, or the pricing
catalogs:

1. **If `defaultAiCreditsPricing` is configured**: the fallback rates are used
   without a missing-pricing warning or a `central_feed_pricing_fallback` log.

2. **Otherwise, for a concrete named model**: use the per-component median
   of applicable priced members of its declared canonical family on the same
   serving backend. If the family is unknown or has no eligible members, use
   all applicable priced models on that backend. No manufacturer inference,
   publisher stripping or new prefix/date family heuristic is applied.
   The currently bundled naming catalogue declares no families; absent a
   declared family in the captured catalogue, it therefore uses backend medians.
   The proxy emits `estimated_model_ai_credits_pricing` once per backend/model
   and estimate basis. Estimated usage counts toward totals, steering, the
   configured budget and the hard cap; it is **not verified provider billing**.

3. **If the backend has no eligible priced donors**: warn with
   `unknown_model_ai_credits_pricing`, proceed, and exclude unpriced usage.
   Budgets can still undercount this residual usage. Configure an explicit
   tariff or `apiProxy.defaultAiCreditsPricing` to cover it. Missing pricing
   does not make an explicitly requested model ineligible.

For genuinely missing or incorrect catalogue pricing, follow the
[pricing issue form guidance](model-catalogue-publication.md#reporting-missing-or-incorrect-pricing)
and include the exact model ID and serving provider.

Each donor is counted once by canonical identity, using the existing source
precedence (operator, configured catalogue, fresh provider metadata, applicable
fresh central tariff, maintained tariff, governed import). Donors never use
defaults, selector/sentinel policies or another estimate. Central tariffs retain
provider/channel/deployment, effective interval and component freshness checks;
retired/removed records and stale provider observations are excluded. Bundled
compatibility/import facts retain their existing explicit policy provenance;
unknown upstream observation time is not presented as fresh verification.
Donors use the requested prompt-token tier, independently of execution discovery.

Each component is sorted using exact rational prices. Odd counts select the
middle value; even counts average the middle two exactly. Zero is a price;
missing/null cache-write prices are not zero donors. Cache write remains null
if no donor supplies it, preserving the existing unavailable-cache-write
accounting semantics. A donor without a reasoning price uses its output rate
before the reasoning median is calculated. Missing required input/output/cache
read components must resolve through existing source rules, never fabricated
zeros. Estimates can fill missing provider components without replacing supplied
provider rates. Quiet priceability probes do not warn or mutate accounting.

Reflection and token-usage records expose `pricing_source: median_estimate`,
`accounting_policy: family_median_estimate` or `backend_median_estimate`,
`fallback_pricing_used: true`, and estimate basis, donor/component counts and
source kinds. `same_backend_median_v1` and a deterministic SHA-256 tariff
fingerprint identify the estimate without exposing donor configuration.
The nested estimate retains `tariffFingerprint` even for partial-provider fills.
Request-pinned runtime/feed captures prevent refreshes from changing in-flight
estimates. Accounting estimates do not rename, route or recover execution models.

This behavior applies to HTTP requests and WebSocket upgrades, with or without
`maxAiCredits`. Existing budget limits still reject requests once the accounted
spending reaches the limit; other model policy and compatibility checks are
unchanged.

Requests without an identified model skip the request-time pricing check.
WebSocket upgrades identify the model from the query string; response usage
accounting also checks pricing for the reported model.

**Recognized dynamic selectors.** The Copilot `auto` model (`copilot:auto`) keeps
conservative accounting when the response does not identify the concrete
model. The fallback uses the highest rate for each token component across
the curated catalog, including long-context and promotional tiers, subject to
a static minimum. Token-usage records for these requests set `pricing_source` and
`accounting_policy` to `dynamic_selector_fallback`, `pricing_tier` to
`conservative`, `fallback_pricing_used` to `true`, and `dynamic_selector` to
`copilot:auto`. This dynamic-selector accounting path applies only to the
recognized Copilot `auto` selector; other unresolved models follow the
fallback/warning behavior above.

### 10.3.4 Token Usage JSONL Schema Extensions

When AI credits are computed, the `token-usage.jsonl` records include additional
optional fields:

| Field | Type | Description |
|-------|------|-------------|
| `ai_credits_this_response` | number | AI credits consumed by this request |
| `ai_credits_total` | number | Running total of AI credits |

These fields are only present when AI-credit accounting is active.

When a caller [registers a baseline model](./api-proxy-sidecar.md#baseline-pricing-post-baseline-pricing),
the same record MAY also include the following pair:

| Field | Type | Description |
|-------|------|-------------|
| `baseline_model` | string | Concrete comparison model on the record's provider |
| `baseline_ai_credits` | number | Estimated cost of this response's observed usage on that model, rounded to six decimal places |

The proxy MUST omit both fields for routing classifier calls, other providers,
incomplete or ambiguous usage (including multiple responses on one WebSocket
record), or missing or unverified rates for used tokens. For example, when an
operator omits the cache-read rate, the inferred rate used for actual charges
does not qualify for a baseline estimate if the request read cached tokens.
Zero is a valid priced estimate. The estimate MUST NOT contribute to actual or cumulative credits,
budget enforcement, steering, or model selection.

## 11. Max-Runs Enforcement

*This section is normative.*

When `apiProxy.maxTurns` is configured, the API proxy MUST enforce an absolute
maximum number of LLM invocations per run.

### 11.1 Counting Invocations

An invocation is counted each time the proxy receives a successful (`2xx`)
HTTP response from an upstream LLM provider. Each response increments a
per-run counter by one, regardless of the number of tokens consumed.

### 11.2 Enforcement Behavior

The API proxy MUST enforce the max-runs limit as follows:

1. **Pre-request check**: Before forwarding each request to the upstream
   provider, the proxy checks whether the invocation count has reached or
   exceeded `maxTurns`.

2. **Rejection**: When the limit is reached or exceeded, the proxy MUST reject
   the request with:
   - **HTTP status**: `403 Forbidden`
   - **Content-Type**: `application/json`
   - **Response body**:
     ```json
     {
       "error": {
         "type": "max_runs_exceeded",
         "message": "Maximum LLM invocations exceeded (5 / 5): the shared per-run max-turns budget, including sub-agents, is exhausted. For gh-aw workflows, increase max-turns in workflow frontmatter and recompile; retrying within this run cannot restore the budget.",
         "invocation_count": 5,
         "max_runs": 5
       }
     }
     ```

3. **WebSocket rejection**: For WebSocket upgrade requests, the proxy MUST
   reject with `HTTP/1.1 403 Forbidden` and include the same JSON
   error body before destroying the socket.

4. **Finality**: Once the limit is reached, all subsequent requests in the
   same run MUST be rejected. The counter is not recoverable.

### 11.3 Introspection

The `/reflect` endpoint (available on all provider ports 10000–10005; see
§10.2) MUST include the current max-runs state:

```json
{
  "runs": {
    "enabled": true,
    "max_runs": 5,
    "invocation_count": 3,
    "remaining_runs": 2
  }
}
```

When `maxTurns` is not configured, the `enabled` field MUST be `false` and
`max_runs` and `remaining_runs` MUST be `null`.

## 11a. Permission-Denied Guard

*This section is normative.*

When `apiProxy.maxPermissionDenied` is configured, the API proxy MUST halt
further LLM requests after the upstream returns a configurable number of
`401` or `403` responses, preventing token waste when API credentials are
misconfigured or expired.

### 11a.1 Counting Permission Errors

A permission error is counted each time the proxy receives an HTTP `401` or
`403` response from an upstream LLM provider. Each such response increments
a per-run counter by one.

### 11a.2 Enforcement Behavior

The API proxy MUST enforce the permission-denied limit as follows:

1. **Post-response counting**: After receiving a `401` or `403` from upstream,
   the proxy increments the denied count.

2. **Pre-request check**: Before forwarding each subsequent request to the
   upstream provider, the proxy checks whether the denied count has reached or
   exceeded `maxPermissionDenied`.

3. **Rejection**: When the limit is reached or exceeded, the proxy MUST reject
   the request with:
   - **HTTP status**: `403 Forbidden`
   - **Content-Type**: `application/json`
   - **Response body**:
     ```json
     {
       "error": {
         "type": "permission_denied_limit_exceeded",
         "message": "Permission denied limit exceeded (3 / 3). The run has been stopped due to repeated permission errors — check that all API keys and tokens are correctly configured.",
         "denied_count": 3,
         "max_permission_denied": 3
       }
     }
     ```

4. **Finality**: Once the limit is reached, all subsequent requests in the
   same run MUST be rejected until the configured limit changes (changing `AWF_MAX_PERMISSION_DENIED` resets the counter).

### 11a.3 Introspection

The `/reflect` endpoint (available on all provider ports 10000–10005; see
§10.2) MUST include the current permission-denied guard state:

```json
{
  "permission_denied": {
    "enabled": true,
    "max_permission_denied": 3,
    "denied_count": 1
  }
}
```

When `maxPermissionDenied` is not configured, the `enabled` field MUST be
`false`, `max_permission_denied` MUST be `null`, and `denied_count` MUST be `0`.

### 11a.4 Configuration

`maxPermissionDenied` is a positive integer. It is supplied via the AWF
config file (stdin config) or the `--max-permission-denied` CLI flag, and
maps to the `AWF_MAX_PERMISSION_DENIED` environment variable injected into
the api-proxy container.

**Example**:

```yaml
apiProxy:
  maxPermissionDenied: 3   # stop run after 3 upstream 401/403 responses
```

## 11b. Cache-Miss Guard

*This section is normative.*

When `apiProxy.maxCacheMisses` is configured, the API proxy MUST halt further
LLM requests after the configured number of consecutive responses that had no
prompt-cache hits, preventing runaway token spend caused by a broken or expired
cache (e.g., mismatched cache keys, context window overflow, or prompt drift).

### 11b.1 Counting Cache Misses

A cache miss is counted for a response when **all** of the following are true:

- The response is a successful upstream completion (not a proxy-level error).
- `input_tokens > 0` (zero-input responses such as empty tool calls are
  excluded so they do not inflate the streak counter).
- `cache_read_tokens === 0` (no prompt-cache hit occurred).

A cache *hit* (`cache_read_tokens > 0`) resets the consecutive miss streak to
zero.

### 11b.2 Enforcement Behavior

The API proxy MUST enforce the cache-miss limit as follows:

1. **Post-response counting**: After receiving each successful upstream
   response, the proxy inspects the normalized token usage and increments or
   resets the miss streak counter.

2. **Pre-request check**: Before forwarding each subsequent request to the
   upstream provider, the proxy checks whether the miss streak has reached or
   exceeded `maxCacheMisses`.

3. **Rejection**: When the limit is reached or exceeded, the proxy MUST reject
   the request with:
   - **HTTP status**: `403 Forbidden`
   - **Content-Type**: `application/json`
   - **Response body**:
     ```json
     {
       "error": {
         "type": "max_cache_misses_exceeded",
         "message": "Maximum consecutive cache misses exceeded (3 / 3).",
         "consecutive_cache_misses": 3,
         "max_cache_misses": 3
       }
     }
     ```

4. **WebSocket rejection**: For WebSocket upgrade requests, the proxy MUST
   reject with `HTTP/1.1 403 Forbidden` and include the same JSON error body
   before destroying the socket.

5. **Finality**: Once the streak limit is reached, all subsequent requests in
   the same run MUST be rejected. Changing `AWF_MAX_CACHE_MISSES` resets the
   streak counter.

### 11b.3 Introspection

The `/reflect` endpoint (available on all provider ports 10000–10005; see
§10.2) MUST include the current cache-miss guard state:

```json
{
  "cache_misses": {
    "enabled": true,
    "max_cache_misses": 3,
    "consecutive_cache_misses": 1,
    "remaining_cache_misses": 2
  }
}
```

When `maxCacheMisses` is not configured, the `enabled` field MUST be `false`,
`max_cache_misses` MUST be `null`, `consecutive_cache_misses` MUST be `0`, and
`remaining_cache_misses` MUST be `null`.

### 11b.4 Configuration

`maxCacheMisses` is a positive integer. It is supplied via the AWF config file
(stdin config) or the `--max-cache-misses` CLI flag, and maps to the
`AWF_MAX_CACHE_MISSES` environment variable injected into the api-proxy
container.

**Example**:

```yaml
apiProxy:
  maxCacheMisses: 3   # stop run after 3 consecutive cache misses
```

## 12. Model Multiplier Cap

*This section is normative.*

When `apiProxy.maxModelMultiplierCap` is configured, the API proxy MUST
reject any request whose resolved model multiplier exceeds the cap before
forwarding the request to the upstream provider.

### 12.1 Multiplier Resolution

The proxy resolves the multiplier for the requested model as follows:

1. **Exact match**: if `apiProxy.modelMultipliers` contains the exact model
   name, use its multiplier.
2. **Longest-prefix match**: if any configured model name is a prefix of the
   requested model name (followed by `-`), use the multiplier of the
   longest-matching prefix.
3. **Default**: use `apiProxy.defaultModelMultiplier` if configured, otherwise
   default to `1`.

### 12.2 Enforcement Behavior

Before forwarding each POST/PUT/PATCH request to an upstream LLM provider,
the proxy MUST:

1. Extract the `model` field from the request body.
2. Resolve the model's multiplier (§12.1).
3. If the multiplier exceeds `maxModelMultiplierCap`, reject the request with:
   - **HTTP status**: `400 Bad Request`
   - **Content-Type**: `application/json`
   - **Response body**:
     ```json
     {
       "error": {
         "type": "model_multiplier_cap_exceeded",
         "message": "Model multiplier cap exceeded: model \"claude-opus-4.7\" has multiplier 27 which exceeds the configured maximum of 5.",
         "model": "claude-opus-4.7",
         "model_multiplier": 27,
         "max_model_multiplier": 5
       }
     }
     ```

4. If the model field is absent or the multiplier is within the cap, the
   request MUST be forwarded normally.

### 12.3 Configuration

`maxModelMultiplierCap` is a positive number. It is supplied via the AWF
config file (stdin config) and maps to the `AWF_MAX_MODEL_MULTIPLIER`
environment variable injected into the api-proxy container. The CLI flag
`--max-model-multiplier-cap <number>` may also be used.

**Example**:

```yaml
apiProxy:
  maxModelMultiplierCap: 5       # reject any model with multiplier > 5
  modelMultipliers:
    claude-opus-4.7: 27
    gpt-4o: 2
```

## 13. Model Fallback

*This section is normative.*

When `apiProxy.modelFallback` is enabled (and no explicit
`apiProxy.fallbackModels` chain is configured), the API proxy provides automatic
same-provider coding-tier runtime recovery when a requested model is retired or
unavailable. Legacy pre-dispatch `middle_power` fallback and hardcoded
`gpt-5.<minor>` rewrites in `model-resolver.js` have been removed.

### 12.1 Configuration

Automatic runtime recovery is controlled via `apiProxy.modelFallback`:

```json
{
  "apiProxy": {
    "modelFallback": {
      "enabled": true,
      "excludeEngines": []
    }
  }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable/disable automatic same-provider coding-tier runtime recovery |
| `strategy` | string | *(deprecated)* | Deprecated no-op (for example `"middle_power"`). Accepted in config and `AWF_MODEL_FALLBACK` for backward compatibility with existing compiled lockfiles and emits a `model_fallback_strategy_deprecated` startup warning. |
| `excludeEngines` | string[] | `[]` | Engines for which automatic runtime recovery is suppressed (e.g. `["openai"]`). Excluded engines fail closed on unavailable models instead of recovering automatically. |

### 12.2 Coding-Tier Runtime Recovery

When no explicit `apiProxy.fallbackModels` chain is configured and
`apiProxy.modelFallback.enabled` is `true` for the provider, runtime recovery
ranks compatible same-provider candidates using AWF's shared coding-tier order
(`standard`, `premium`, `unclassified`, `lightweight`, `none`). Within a tier,
buckets come from each model's recorded vendor in AWF's coding-tier facts:
OpenAI and Anthropic share the first bucket, followed by Google (Gemini), then
all other vendors (models without a recorded vendor sort with other vendors).
Within each bucket, the newest `releaseDate` comes first, undated models come
last, and exact wire model ID breaks ties. Every candidate must satisfy model
policy, automatic-selection eligibility, request protocol/feature
compatibility, reasoning effort constraints, and budget guards.

### 12.3 Activation Conditions

Automatic runtime recovery is activated when:

1. **Retired or catalog-unavailable primary (pre-dispatch)**: The requested
   model is retired or absent from an authoritative Copilot catalogue. Custom
   and BYOK catalogues are not presumed authoritative for deployment absence.
2. **Upstream model error**: The upstream returns a `400`/`404` reporting
   `model_not_supported`, `model_not_found`, or `model_endpoint_incompatible`.

Automatic runtime recovery is **NOT** activated when:
- An exact model match or explicit `apiProxy.models` alias resolves and the
  upstream accepts it
- An explicit `apiProxy.fallbackModels` chain is configured (the explicit chain
  owns recovery exclusively)
- Recovery is disabled (`enabled: false`)
- The provider is in the `excludeEngines` list
- The request resolved through an alias with `fallback: false` (see §12.4)
- The request is a scoped-auto request, routing-classifier request, or
  non-inference/WebSocket request

Concrete unavailable models (including unavailable `gpt-5.<minor>` IDs) are not
rewritten in `model-resolver.js`. Explicit `apiProxy.models` aliases (including
explicit `gpt-5` and `apiProxy.models[""]` for model-less custom gateway
requests) continue to resolve directly.

### 12.3.1 Custom-agent selectors at the firewall boundary

Copilot custom agents declare `model` in `.agent.md` frontmatter, not in
`plugin.json`. This applies to both Agent Plugins 1.0
(`com.github.copilot/agents/`) and legacy Copilot plugins (`agents/`).
The loader/surface owns parsing the scalar or prioritized list and must choose
the first available entry in list order for the active surface/account.
AWF does not load plugin files or select from frontmatter arrays; an array sent
as an inference request's `model` is rejected with `unsupported_model_selector`.

The API proxy resolves a selected scalar against the active provider's discovered
IDs and advertised display names before model policy, pricing, upstream inference,
and retry/fallback handling. For example, when Copilot advertises
`name: "GPT-5.6 Terra"` for `id: "gpt-5.6-terra"`, both `GPT-5.6 Terra` and
`GPT-5.6 Terra (copilot)` resolve to `gpt-5.6-terra`. Canonical IDs continue to
work. The vendor qualifier must match the active proxy provider; it does not
switch backends or become part of the upstream model ID.

Unqualified display names must be unique within that provider's available
catalog. Ambiguous or unknown display/qualified selectors fail with an actionable
`unsupported_model_selector` error, including when discovery is unavailable;
they never trigger automatic fallback synthesis. Explicit `apiProxy.models`
aliases take precedence over advertised display names, but canonical catalog IDs
remain authoritative. On Copilot `/responses` and `/chat/completions` requests,
request-time alias expansion (including qualified/spaced selector aliases and
custom `apiProxy.models.auto` overrides) excludes candidates whose advertised
endpoints neither match the requested endpoint nor allow compatible wire-API
translation of the normalized request body, and fails terminally when
compatibility filtering exhausts all candidates instead of falling through to
automatic model recovery. No spaces-to-hyphens rewriting is performed, and catalog
deployment IDs (including IDs with spaces or parentheses) take precedence over
selector syntax. Unknown ordinary API IDs retain existing provider behavior.

The `model_selector_resolution` log/diagnostic event separates
`requested_selector`, `selected_provider`, and `resolved_model`. End-to-end list
availability and cross-provider selection require support in the consuming
Copilot/GH-AW surface; they are not implemented by the firewall.

### 12.4 Extended Alias Syntax

Model aliases support an extended syntax that permits per-alias recovery
opt-out:

**Legacy syntax** (string array):
```json
{
  "models": {
    "sonnet": ["copilot/*sonnet*", "openai/*sonnet*"]
  }
}
```
Automatic runtime recovery is **enabled** by default for legacy syntax.

**Extended syntax** (object with patterns):
```json
{
  "models": {
    "sonnet": {
      "patterns": ["copilot/*sonnet*"],
      "fallback": false
    }
  }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `patterns` | string[] | — | Glob patterns to match against available models |
| `fallback` | boolean | `true` | Enable automatic runtime recovery for requests resolved through this alias |

When `fallback: false`, requests resolved through that alias do not activate
automatic runtime recovery on failure.

### 12.5 Introspection

The `/reflect` endpoint includes `model_fallback` and `model_fallback_effective`
fields describing the active runtime recovery configuration and per-provider
suppression (for example via `excludeEngines` or when an explicit
`apiProxy.fallbackModels` chain owns recovery):

```json
{
  "model_fallback": {
    "enabled": true,
    "excludeEngines": []
  }
}
```

### 12.6 Pre-Startup Model Validation

When `apiProxy.requestedModel` is configured, the API proxy validates at startup
that the specified model is available in at least one provider's model catalogue.

**Configuration:**

```json
{
  "apiProxy": {
    "requestedModel": "gpt-4o"
  }
}
```

**Mapping:** `apiProxy.requestedModel` → `AWF_REQUESTED_MODEL` *(config-only; set by AWF CLI)*

**Behavior:**

1. After `fetchStartupModels()` completes, the proxy checks `AWF_REQUESTED_MODEL`
   against all cached provider model lists.
2. If the model is found directly or resolves via model aliases, a confirmation
   `model_validation` log is emitted.
3. If the model is NOT found, a `model_unavailable_at_startup` error log is
   emitted listing available models as a diagnostic aid.
4. Validation is **non-blocking** — the proxy continues serving requests regardless
   of the outcome, so agents that ignore the model hint are not affected.

This enables workflow authors to get clear, early feedback when a retired or
misspelled model is specified, rather than waiting for the first API request to
fail with an opaque error.

This non-blocking proxy check is separate from gh-aw's **pre-engine-startup**
resolution of Claude/Codex inline sub-agent models. The gh-aw harness resolves
declared aliases in the engine's provisioned provider scope, checks the configured
AWF `/reflect` catalogue and endpoint support, and records `model.resolution`
events. An unresolvable workflow-declared sub-agent model stops engine startup;
AWF's non-blocking `requestedModel` check does not override that decision.
See [sub-agent model resolution](api-proxy-sidecar.md#gh-aw-inline-sub-agent-model-resolution).

### 12.7 Ordered Fallback Models

When `apiProxy.fallbackModels` is configured, the API proxy uses this ordered
list as the exclusive recovery chain for both pre-dispatch retired/unavailable
checks and upstream model failures.

```json
{
  "apiProxy": {
    "fallbackModels": ["gpt-5.4", "claude-sonnet-4.6"]
  }
}
```

**Mapping:** `apiProxy.fallbackModels` → `AWF_FALLBACK_MODELS` (JSON array; a
comma-separated list is also accepted when the variable is set directly)

**Behavior:**

1. Fallback triggers only on model-specific failures:
   - any upstream `5xx` response (`504` is reported as `upstream_timeout`)
   - a connection error or timeout before any upstream response
     (`upstream_connection_error`)
   - a `400`/`404` whose body says the model is unsupported, not found, or not
     accessible, such as `model_not_supported`, `model_not_found`, or
     `not accessible via the … endpoint` (`model_not_supported`)
2. `401`, `403`, and `429` responses never trigger a fallback. A generic `400`
   validation error, such as a bad tool schema or a too-long context, is
   returned to the client unchanged.
3. The proxy rewrites the request body's `model` field (OpenAI, Anthropic,
   Copilot). For Gemini, where the body has no `model`, it rewrites the
   `/models/<model>:<method>` path segment instead. The proxy strips a
   redundant `<provider>/` prefix on fallback entries.
4. Entries are tried in order. The proxy skips models already attempted for the
   request and models rejected by the model-policy, retired-model,
   multiplier-cap, or budget guards. When the chain is exhausted, the proxy
   returns the last upstream error to the client.
5. Each switch emits a `model_fallback` warning log with `from_model`,
   `to_model`, `from_provider`, `to_provider`, `requested_model`,
   `requested_provider`, `attempt`, `reason`, and `status`. The token-usage
   record for the successful response holds the model and provider that served
   the request in `model` and `provider`, plus a `model_fallback` object with
   `requested_model`, `requested_provider`, `model`, `provider`, `attempt`,
   `reason`, `status`, `from_model`, `from_provider`, and `failures` (every
   failed attempt in order). gh-aw can report that model in `GH_AW_INFO_MODEL`
   and telemetry.
6. Copilot's existing transient `model not supported` retries and the alias
   endpoint-blocked candidate retry still run first. The ordered chain applies
   only after those have been exhausted.
7. WebSocket (Responses API) upgrades and AWF-internal routing classifier
   requests are not covered.

#### 12.7.1 Cross-Provider Fallback Chains

An entry qualified with a different provider than the one whose listener
received the request (`openai/…`, `anthropic/…`, `copilot/…`; `github/…` and
`github-copilot/…` are aliases for `copilot`) switches the upstream provider as
well as the model, without restarting the agent:

```json
{
  "apiProxy": {
    "fallbackModels": ["openai/gpt-5.4", "anthropic/claude-sonnet-4.6"]
  }
}
```

1. The attempt uses the target provider's configured endpoint (including a
   custom target/base path), credentials, request signer, and body transforms.
   Client headers that identify the originating provider (`copilot-*`,
   `openai-*`, `x-github-*`, `editor-*`, `x-initiator`, …) are not forwarded.
2. The proxy translates the protocol where needed and translates the response
   back, so the agent keeps the protocol and live session it started with:

   | Agent protocol | `openai` | `copilot` | `anthropic` |
   |---|---|---|---|
   | Chat Completions | native | native | translated to Messages |
   | Responses | native | native | translated to Messages (via Chat) |
   | Anthropic Messages | — | native (`/v1/messages`) | native |

   Translation covers system prompts, text and image content, tool definitions,
   tool choice, assistant tool calls, tool results, stop sequences, usage, and
   streaming (SSE) responses including tool-call deltas. A request that uses a
   feature with no faithful equivalent (for example `n > 1`, `logprobs`, or a
   JSON-schema `response_format` sent to Anthropic) is not translated: that
   candidate is skipped with a `model_fallback_skipped` log.
3. Guards run against the *target* provider: model policy (`openai/*` style
   patterns), retired models, multiplier caps, and budgets. A candidate that a
   guard rejects is skipped; switching providers never bypasses a veto.
4. Only configured entries are used, in order. When a target body transform
   (such as alias resolution) would substitute a
   different model, the configured model is kept and a
   `model_fallback_substitution_blocked` warning is logged.
5. Failure eligibility is unchanged: only failures that occur before any
   response byte has been sent to the agent advance the chain, so no partial
   response is replayed and no tool call is duplicated.
6. A qualified entry for an unconfigured provider is a configuration error:
   the API proxy refuses to start and logs `fallback_models_invalid` with the
   credential to configure. Entries for providers that cannot serve the
   request's protocol (for example `gemini/…` from a Chat Completions request)
   are skipped at request time with a `model_fallback_skipped` log.
7. Unqualified entries, and entries qualified with the receiving provider, keep
   the existing same-provider behavior, including after a cross-provider
   attempt. To send a model ID that itself contains a provider-like prefix (for
   example an OpenRouter ID on an OpenAI-compatible endpoint), qualify it with
   the serving provider: `openai/anthropic/claude-sonnet-4`.

### 12.1 Alias Candidates Are Restricted to Configured Providers

Alias resolution MUST only consider provider slots that are actually configured
for the run. Before an alias is expanded (and before aliases are advertised via
`/reflect` and `models.json`), the cached model lists of providers that report
`configured: false` are treated as empty. A provider-scoped pattern such as
`copilot/*sonnet*` therefore yields no candidate when no Copilot credential is
present, even if a model list was cached earlier in the run.

Configuration is determined from each provider's reflected `configured` slot,
not from request readiness. A configured OIDC provider remains eligible while
its token is being minted. When configured providers have no model catalogue
yet, aliases scoped only to unconfigured providers are still omitted, while
aliases that can target a configured provider remain advertised until model
data is available.

Without this filter, a Copilot-first alias group would steer every request to a
slot that answers `provider_not_configured`, producing a 100% call-failure rate
and, for retry-happy clients, a non-terminating retry loop.

A `provider_not_configured` response is a terminal run-level misconfiguration:
it is returned with HTTP `403` and `"retryable": false` so clients fail fast.
Only transient OIDC readiness states, such as a token that has not been minted
yet, use HTTP `503` and `"retryable": true`.

### 12.8 Automatic Selection Is Restricted to Models That Can Serve an Agent

Whenever the proxy chooses a model the caller did not name, it MUST consider
only models that can be selected automatically. This covers models matched by
an alias pattern containing `*`, provider-scoped `auto`, Copilot `auto` on
Responses, and automatic recovery. It also governs which aliases are advertised
via `/reflect` and `models.json`.

A model cannot be selected automatically when the provider's own model list
for the run says so:

| `automatic_selection_reason` | Evidence |
|------------------------------|----------|
| `model_picker_disabled` | The provider reports `model_picker_enabled: false` (Copilot) |
| `non_chat_model` | The provider reports a live `capabilities.type` other than `chat` (for example `embeddings` or `completion`) |
| `tool_calls_unsupported` | The provider reports `capabilities.supports.tool_calls: false` |
| `no_agent_endpoint` | The provider lists `supported_endpoints`, and none of them is Chat Completions, Responses, or Messages (for example a Decisions-only or embeddings-only model, or an empty list) |

Absence of evidence is not a reason to exclude a model. A model whose provider
publishes no picker state, no live `type`, no `tool_calls` flag, and no
endpoint list stays selectable, so incomplete metadata never empties a
catalogue. An empty endpoint list is evidence, not absence: it advertises no
endpoint. Maintained catalogue data is not used for this decision. Endpoint
names may be bare or use `/` or `/v1/` prefixes; `chat_completions` is also
recognized. WebSocket-only endpoints do not qualify as an HTTP agent endpoint.

The rule never changes an explicit choice. A model ID requested directly, and
an alias entry written without `*` (for example
`evals: ["copilot/gpt-6-luna-decisions"]`), resolve as written.

Each `/reflect` `routing_models` entry publishes the decision as
`automatic_selection_eligible` (boolean), with `automatic_selection_reason`
present when it is `false`. Clients that resolve models before calling the
proxy, including the gh-aw Copilot harness resolving `auto`, MUST consume this
decision rather than independently infer eligibility. A `true` value does not
guarantee compatibility with a particular request; endpoint, capability,
policy, and harness checks still apply.

Without this rule, a wildcard such as `copilot/gpt-6*` can match an evaluation
model that only serves `/v1/decisions`, and every agent turn then fails before
producing output
([github/gh-aw#76961](https://github.com/github/gh-aw/issues/76961)).

## 13a. Task-Level Model Routing

Task-level model routing is **experimental and opt-in**. To enable it, set
root-level `experimental.modelRouting: true` alongside the compiler-authored
`apiProxy.routing` request. An existing config containing `apiProxy.routing`
without this gate must add the `experimental` block shown below; otherwise
validation fails rather than silently ignoring the request. The gate alone,
without `apiProxy.routing`, is valid but does not activate routing. Omitting
the gate (or setting it to `false`) without a routing request preserves normal
operation without routing infrastructure or environment.

As of this release, both the proxy-side and host-side halves of task-level
routing are wired and shipped on `main`. The API proxy's routing controller
is wired into the running server
([PR #8966](https://github.com/github/gh-aw-firewall/pull/8966)): when
`AWF_ROUTING_CONFIG` is present, a routing session starts after key
validation and model discovery and selects one model/effort for the run.
The host workflow stages and validates `apiProxy.routing` input before
the proxy starts ([PR #8985](https://github.com/github/gh-aw-firewall/pull/8985)):
it writes the task conversation into a private per-run routing directory,
rejects unsupported configurations (non-Linux, an unsupported container
runtime, disabled API proxy, `--keep-containers`, DinD/split filesystems,
Docker-socket exposure, or an unpinned router image),
and waits for `selection.json` before starting the agent.

**Backend capability contract.** Primary-agent routing is admitted on the
default Docker `runc` runtime and, in AWF releases after v0.29.11, on the
`cloud-hypervisor` microVM runtime (still subject to its own preview,
eligible-host and artifact gates). Every other `containerRuntime` — including
`nvx`, `sbx`, and `gvisor`/`runsc` — is rejected before any infrastructure or
workload starts with an error that names the runtime and links
[gh-aw-firewall#10335](https://github.com/github/gh-aw-firewall/issues/10335).
Compilers should reject other explicit runtime/routing combinations, and
`cloud-hypervisor` with AWF v0.29.11 or older, at compile time. On Cloud
Hypervisor the router and API proxy stay on the host as Compose
infrastructure: the guest reaches only the API proxy (including
`GET /reflect`), never the router, and the routing selection completes before
the microVM is created. AWF refuses to boot a guest whose resolved directory
exports overlap the private routing state. See the
[cross-backend capability inventory](enclaves-architecture.md#capability-inventory).

The selection is **advisory**, not admitted-only. The agent is seeded with the
selected model, effort, and endpoint, but the proxy does not pin requests to
it: an agent (or a sub-agent that declares its own `model:`) MAY send any model
that model policy permits, and such a request completes normally. Model choice
is not a containment boundary — `allowedModels` / `disallowedModels`
(`AWF_ALLOWED_MODELS` / `AWF_DISALLOWED_MODELS`) remain the enforcement
surface that bounds cost and policy, independently of routing, and a request
for an excluded model is still rejected by that policy guard. WebSocket
upgrades are proxied normally while a routing session exists. For each
inference request the proxy logs a `model_routing` event with
`stage: "request"`, recording the requested and selected provider, model,
effort, and endpoint, `routed: "as_selected"` or `"deviated"`, and the list of
`deviations`, so routing quality stays measurable without enforcement.

For gh-aw workflows, `models.allowed` and `models.blocked` define the request
policy enforced by AWF (`apiProxy.allowedModels` and
`apiProxy.disallowedModels`). On AWF v0.28.33 or later,
`engine.model-routing.allowed-models` is only a router-candidate list: it
narrows router choices without restricting agent requests. Older AWF releases
require this field and also use it as the admitted-model allowlist. When the
field is omitted on a supported release, the router uses the policy-filtered
catalogue; gh-aw additionally limits Claude and Codex candidates to their
engine model families. Routed Claude and Codex workflows must set
`engine.model-provider: github`. See the
[gh-aw model-routing reference](https://github.github.com/gh-aw/reference/model-routing/)
for the workflow-side configuration.

A genuine routing failure still surfaces as host exit code `78` instead of the
run silently continuing: no selection could be produced (an empty eligible pool,
a policy that excludes every model, an unavailable provider catalogue, an
invalid staged conversation, a used-up run limit such as an exhausted budget,
cancellation, or the overall deadline), or an upstream failure on a
request that used the selected provider and model (a native provider error
code, an SSE error event, or a prematurely closed response). A request that
uses another model is not a routing failure, and neither is its upstream
error or a model-policy rejection of it.

**Second request for the model list.** If the routing provider's model list is
missing or empty when startup discovery ends, AWF waits two seconds and asks that
provider once more before routing starts. The wait and the second request count
toward the overall deadline. If the second request returns models, routing
continues as normal. Otherwise the run stops with `provider_unavailable`. AWF
does not ask again when key validation reported a rejected credential, or after
cancellation. Everything that reads the model list uses the final one, including
`/reflect`, sub-agent classification, and `models.json`, which AWF writes again
after the second request. Runs without a routing `task` ask only once.

**Router fallback and selection guarantee.** The API proxy depends on the
router container with `condition: service_started` rather than
`service_healthy`, builds the eligible pool before contacting the router, and
bounds the router phase so time remains for fallback before the overall
deadline. Whenever the router returns a valid rank, AWF tries the ranked
choices in order and selects the first one that passes the pre-primary guards.
If ranking fails for any reason while the run is still active (such as an
unreachable router, a timeout, an invalid response, `422 no_route`, or an error
AWF does not recognize), or if the guards reject every router-ranked choice, AWF
walks the remaining eligible pool in deterministic fallback order:

1. Coding tier from `shared/model-information/sources/coding-tiers.json`
   (looked up by normalized lookup ID): `standard`, `premium`, `unclassified`,
   `lightweight`, `none` for `balanced` and unclassified `auto`; `lightweight`,
   `standard`, `unclassified`, `premium`, `none` when the objective mode is
   `economy` (configured explicitly or chosen by classification under
   `mode: auto`); or `premium`, `standard`, `unclassified`, `lightweight`,
   `none` when the objective mode is `robust` (configured explicitly or chosen
   by classification under `mode: auto`).
2. Within a tier: buckets come from each model's recorded vendor in
   `shared/model-information/sources/coding-tiers.json`: OpenAI and Anthropic
   first in a shared bucket, then Google (Gemini), then all other vendors
   (models without a recorded vendor sort with other vendors). Within each
   bucket: newest `releaseDate` first, undated models after dated ones, with
   ties broken by exact wire model ID.
3. Per model: `medium` effort, else the nearest offered effort (the higher
   effort on a tie), else no effort when the model takes none.

During the fallback walk only, native-provider (`openai`, `anthropic`) choices
whose endpoint evidence comes solely from a family glob pattern (such as
`gpt-4o-transcribe` under `gpt-4o*`) are skipped; explicitly named models and
router-ranked choices keep their existing behavior. The guarantee is that a
selection is made if and only if at least one eligible choice passes its
guards before the run is cancelled or reaches the overall deadline. A choice
rejected for any reason is skipped, and if every choice is rejected, the run
ends with the first reason. A used-up run limit (such as an exhausted budget or
max runs) rejects every choice, so it still ends the run. Fallback selections do
not produce `routeOptions` and do not count as router-ranked history.

The agent learns the selected model, effort, and endpoint from the API proxy's
`GET /reflect` `routing` field (see
[api-proxy-sidecar.md](api-proxy-sidecar.md)); the private `selection.json`
is not visible to the agent.

```yaml
experimental:
  modelRouting: true
apiProxy:
  routing:
    provider: copilot
    objective:
      goal: cost
      mode: balanced
    task:
      conversationFile: /tmp/gh-aw/routing-conversation.json
```

| Field | Allowed values | Description |
|-------|----------------|-------------|
| `provider` | `copilot` (default), `openai`, `anthropic` | Restricts routing to one configured native API-proxy provider; AWF does not switch credentials or translate across providers. |
| `candidateModels` | non-empty array of model glob patterns | Limits agent and generative classifier choices without widening the request policy; defaults to `apiProxy.allowedModels`. Decision classifiers come from the router's separate decision list and still obey the configured provider and API proxy model policy. |
| `endpoints` | non-empty array of unique endpoint paths (`/responses`, `/chat/completions`, `/v1/messages`) | Unordered allowlist of inference endpoints the engine speaks. Keeps only choices served on one of those endpoints in the candidate pool and chooses each candidate's protocol from that list. Omit to keep the default provider protocol behavior. |
| `supportedEfforts` | non-empty array of unique reasoning efforts (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) | Unordered allowlist of reasoning effort values the engine driver accepts. Keeps only reasoning choices whose effort is in this list across both router ranking and fallback, while still admitting naturally effort-free models unless `allowNoEffort` is `false`. Omit to keep all provider-supported efforts. |
| `allowNoEffort` | boolean (default `true`) | Whether naturally effort-free models remain eligible in the candidate pool. Set to `false` when the engine driver cannot omit reasoning effort. |
| `topK` | integer from 1 to 32 | Reports up to K distinct eligible models in the private result. The pilot requests `3`. Omit for no list. |
| `adaptiveSummaryFile` | non-empty string | Host path to gh-aw's evidence summary. Enables adaptive selection (§13a.2); must not be in an agent-visible path. Requires `task`. |
| `subagentsFile` | non-empty string | Host path to a private JSON file mapping routed sub-agent role names (1 to 16 entries, excluding reserved `main`) to `{ provider, conversation }` where `provider` is explicitly `copilot`, `openai`, or `anthropic` and `conversation` matches the router conversation contract. Must not be in an agent-visible path. May be configured alongside `task` or on its own without `task`. |
| `objective.goal` | `cost` | Optimization goal used by the router; `cost-speed` is unsupported and MUST NOT be aliased to `cost` |
| `objective.mode` | `economy`, `balanced`, `robust`, `auto` | Fixed routing profile, or `auto` classification |
| `task.conversationFile` | non-empty string | Host path to the task conversation whose description the router classifies |

Router `0.6.0` packages only the three `cost` routing tables (`economy`, `balanced`, and
`robust`) and rejects retired `cost-speed` table files at load time. Stale `cost-speed`
config values and route requests continue to fail explicitly without aliasing to `cost`.

The task conversation must be written by the workflow host before AWF starts.
Callers are responsible for preparing task-relevant conversation content before
AWF starts. AWF classifies the supplied conversation as-is; it does not parse
workflow prompt markup or remove injected system instructions. If a rendered
prompt contains a system block, the caller should provide the task conversation
without that unrelated block.
The conversation is a JSON array in the router's
conversation format, for example
`[{"role":"user","parts":[{"text":"Fix the failing unit test."}]}]`, with at
least one non-blank `user` message and at most 1 MiB. Its user messages form the
task **description**, which the router classifies once per run. The resulting
**classification** (task type, scope, complexity, and, for `mode: auto`, the
routing profile) selects the one model and effort the agent is seeded with for
the whole run.

When `subagentsFile` is configured (either alongside `task` or on its own for a
pinned main agent), AWF stages a private copy in the same routing input
directory (up to 1 MiB total, 1 to 16 role entries, role names matching
`^[A-Za-z0-9_.:/-]{1,128}$` and excluding reserved `main`). Each staged role
must declare its own explicit `provider` (`copilot`, `openai`, or `anthropic`)
with no implicit inheritance from `apiProxy.routing.provider`. During API-proxy
startup, AWF starts the same `router` service, classifies each staged sub-agent
prompt once in parallel (under bounded concurrency and startup timeout) using
the role's bound provider catalogue, caches `{ provider, conversation,
classification }` in proxy memory, and signals readiness (`subagents-ready.json`)
before the agent container launches. Sub-agent classification failures or
timeouts degrade non-fatally to a `null` classification while keeping the staged
conversation in memory; when `task` is configured, main-agent routing retains
its existing strict startup and completion gates unchanged.

The routing object is closed: at least one of `task` (paired with `objective`)
or `subagentsFile` is required. Main-agent fields (`provider`, `candidateModels`,
`endpoints`, `supportedEfforts`, `allowNoEffort`, `topK`, and
`adaptiveSummaryFile`) require `task`; `provider` defaults to `copilot` when
`task` is present.
Unknown properties are rejected.
Omitting `provider` preserves Copilot routing. OpenAI and Anthropic routing
require the matching provider to be configured for the agent and currently
require the native `api.openai.com` or `api.anthropic.com` target; AWF does not
route custom gateways or translate or forward requests across provider
boundaries. A supported routed run also requires a complete
`container.images` manifest containing digest-pinned references for `router`
and every other enabled image role. Without a manifest, the router image
resolves like the other AWF images, from `--image-registry` and `--image-tag`
(`ghcr.io/github/gh-aw-firewall/router:<tag>` by default), and routing still
fails unless that reference is pinned by digest. With `--build-local`, AWF
builds the router from `containers/router` in the same checkout instead, and
no digest pin is required.

The candidate pool uses models discovered for the selected native provider.
Because native OpenAI and Anthropic `/models` APIs do not publish per-model
endpoint lists, automatic selection on native providers (both router-ranked
choices and fallback) admits an endpoint only when AWF has affirmative exact
`(provider, model ID, protocol)` evidence in maintained `modelProtocols`
(or live `supportedEndpoints` from the provider). Neither family wildcard
patterns (such as `gpt-4o*` matching `gpt-4o-transcribe`) nor reasoning/context
metadata entries in `routingPatterns` grant endpoint eligibility without an
exact protocol fact, and a model with an exact record for one endpoint (such as
Chat Completions) does not inherit another endpoint (such as Responses) from a
matching family wildcard during automatic selection. Copilot's live endpoints
never vouch for native OpenAI or Anthropic APIs. Family patterns continue to
resolve models that a workflow names explicitly (`model: openai/...` or
`model: anthropic/...`).

The `/reflect` `model_api_mapping` includes maintained routing metadata for
selected model families where provider `/models` endpoints do not publish
context limits or reasoning-effort support. On native OpenAI, reasoning-effort
admission is strictly exact-ID (matching `routingPatterns`, never family
wildcards) and sourced from `shared/model-information/sources/mapping.json`,
covering active reviewed coding models (`gpt-6.2-astra`, `gpt-6.2-sol`,
`gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`,
`gpt-5.6*` exact IDs, `gpt-5.5`/`gpt-5.5-2026-04-23`, `gpt-5.4`/`gpt-5.4-mini`
exact IDs, and `gpt-5.3-codex`), alongside Anthropic `claude-opus-5-5`,
`claude-opus-5`, `claude-fable-5-1`, `claude-fable-5`, `claude-mythos-5-1`,
`claude-mythos-5`, `claude-mythos-preview*`, `claude-sonnet-5-5`,
`claude-sonnet-5`, `claude-opus-4-6`/`4-7`/`4-8`, and `claude-sonnet-4-6`. This
is deliberately not exhaustive: discovered IDs are eligible only when endpoint
and effort support are known from runtime metadata or an exact maintained
mapping, and unreviewed variants such as `-pro`, `-cyber`, `-research`,
`-healthcare`, or `-decisions` remain excluded from automatic selection. Where a
model has verified exact-ID effort support without a verified context window,
`contextWindowTokens` may be omitted in source metadata so tier fallback can
admit the model without inventing a capacity; positive context limits are
maintained in `/reflect`, and without one a model is excluded from classifier
preflight while remaining available for tier fallback.

An explicitly empty effort list (or explicit lack of reasoning-effort support)
allows one effortless choice. OpenAI uses its mapped Responses or Chat
Completions protocol; Anthropic uses Messages. Unsupported effort values are
discarded, and a model with no remaining advertised effort is excluded rather
than converted into an effortless choice.

When `apiProxy.routing.endpoints` is provided (for example `["/responses"]` for
Codex, `["/v1/messages"]` for Claude, `["/responses", "/chat/completions"]` for
Copilot CLI, or all three for Pi), AWF treats it as an unordered allowlist and
intersects each model's endpoints that are suitable for an agent with that list
before offering candidates to the classifier, the router, or the routing
fallback. For native OpenAI and Anthropic models without live endpoint
capabilities, tool-using automatic launches require an exact reviewed
`features.tool_calls.state === "supported"` fact on the endpoint (projected into
`modelProtocols` from `native-protocols.json` and `decisions.json`). For
example, native OpenAI `gpt-6.2-sol`, `gpt-6.2-astra`, and `gpt-6.1-terra`
support Chat Completions for plain requests, but are only eligible on
`/responses` for tool-using launches because their reviewed facts record that
tool calling requires Responses. A model with no eligible
endpoint in the list is excluded from the pool (failing with
`no_route` if no choice remains), and each surviving candidate's protocol is
chosen from the intersection using AWF's deterministic effort-aware preference
order (Chat Completions, Responses, then Messages for effortless choices;
Responses, Chat Completions, then Messages for reasoning choices; Anthropic
always requires `/v1/messages`). Omitting `endpoints` preserves the existing
default protocol behavior for backwards compatibility. This field restricts
AWF's candidate pool and selected endpoint only; engines that maintain their
own per-model API catalog checks (such as Pi) still apply those checks when
launching.

When `apiProxy.routing.supportedEfforts` is provided (for example
`["low", "medium", "high"]` for Copilot CLI), AWF treats it as an unordered
allowlist and filters reasoning choices directly inside the single candidate
pool before offering candidates to the classifier, the router, or the routing
fallback. Reasoning models whose advertised efforts have no overlap with
`supportedEfforts` are excluded rather than converted into effortless choices.
Naturally effort-free models (such as `claude-haiku-4.5`) remain eligible
whenever `allowNoEffort` is omitted or `true`; setting `allowNoEffort: false`
excludes them from the candidate pool. Omitting both fields preserves the
existing candidate pool unchanged, and filtering every remaining choice out of
the pool fails with `no_route`.

Request guards and alias resolution use the provider-aware
`allowedModels` / `disallowedModels` policy. Candidate filtering additionally
uses `apiProxy.routing.candidateModels` when supplied; those patterns only
narrow the router/classifier pool and never widen the request policy. When
omitted, candidates continue to be derived from `allowedModels`. Native patterns
such as `gpt-*` match the native model name; qualified patterns such as
`github-copilot/gpt-*` match that provider only. Copilot recognizes the existing
`copilot`, `github-copilot`, and `github` provider aliases. Matching remains
case-insensitive with `*` wildcards, and deny rules take precedence. A
provider-prefixed `auto` remains subject to dynamic-model verification: under
a denylist it must also match an explicit allow rule.

`topK` requests a list. It does not change the primary pick, narrow the
classifier candidates, or add a router or classifier call.
For a validated rank of `A:low, A:medium, A:high, B:high, C:medium` from the
configured provider, the ordinary pick is `A:low`:

| Routing fields | Primary pick | Private list |
|---|---|---|
| `topK` omitted | `A:low` | Not reported |
| `topK: 1` | `A:low` | `A:low` |
| `topK: 3` | `A:low` | `A:low, B:high, C:medium` |

The proxy walks the full validated rank in order, skipping models blocked by
the configured multiplier cap and keeping the first effort for each distinct
provider-qualified base. If only two bases are eligible, asking for three
returns two. It never widens discovery or runs an alternative when the primary
fails its final guard. An empty policy pool or invalid rank still fails.

Only `topK` adds `routeOptions` to the trusted host's private `selection.json`.
`ordinaryPick` is the original pair and `options` is the ordered list. A pair contains
only `model` and the offered `effort`, if present. The summary shares the
existing 16 KiB result limit and is not exposed by `/reflect`. A summary
request rejects different choice IDs for the same model and effort.
Without `topK`, those IDs retain their ordinary wire mappings.
See the [synthetic rank fixture](../containers/api-proxy/fixtures/routing-options/three-efforts.json)
for the exact input and output pairs.

### 13a.1 Model-routing audit records

When task-level or sub-agent routing is active, the proxy MUST attempt to persist `model-routing.jsonl`
in `apiProxy.logging.tokenLogDir` (`AWF_TOKEN_LOG_DIR`, default
`/var/log/api-proxy`) independently of diagnostic logging. Records MUST include
`_schema: "model-routing/v<AWF_VERSION>"`, `timestamp` as specified in §13.4,
`event: "model_routing"`, and `stage` equal to `classification`, `selection`,
`subagent_classification`, `subagent_selection`, `failure`, or `request`.

Every selection record MUST include:

- `selected_model` as the canonical provider-qualified ID, `selected_effort`
  (or `null`), and `selected_provider`;
- `wire_model` and `endpoint` matching the selected route advertised in
  `/reflect`;
- `selection_source` (`router` or `fallback`), `fallback_reason` (the routing
  error code that triggered fallback, or `null` for a router selection), and
  `fallback_tier` (the tier the fallback chose from, or `null` for a router
  selection); these three fields also appear in the private `selection.json`
  record;
- `labels` and `mode` from validated classification, or `null` when
  classification did not succeed;
- `classifier_model` and `classifier_effort` identifying the successful
  classifier, or `null` when no classifier succeeded;
- `router` containing `name` and `version`, or `null` when the router could not
  supply capabilities before fallback;
- `ranked_choices` in router preference order, each with `model` and `effort`,
  or `null` when the router did not return a validated rank (fallback never
  invents a rank);
- `model_list_attempts` (`1` or `2`), how many times AWF asked the routing
  provider for its model list, and `model_list_result`, what the run ended up
  with: `loaded`, `empty` (the provider offered no models), `error`, or
  `auth_rejected`. A `failure` record written before a selection carries the same
  two fields. Both are omitted when the routing provider is not configured;
- the routing `objective` and configured `provider`;
- `conversation_sha256`, the SHA-256 digest of the UTF-8 `JSON.stringify`
  serialization of the validated staged conversation;
- `interaction_id` from the existing Copilot interaction-ID builder; and
- `github_repository` and `github_workflow_ref` when available.

`ranked_choices` records the original router order, not the bounded options.
Inspect `selected_model` and `selected_effort`
for the guarded primary pick.

Protected `subagent_selection` records are written only by `POST /select-model`
when a `selected` response matches a host-staged role in `subagentsFile` on its
bound provider, carrying `role`, `provider`, `wire_model`, `effort` (or `null`),
and `selection_source` (`router` or `tier_fallback`). Unstaged or
provider-mismatched roles MUST NOT write `subagent_selection` records.

Every request record MUST retain the advisory comparison (`routed`,
`deviations`, `unavailable`, `selected_model`, `selected_effort`, `selected_provider`,
`selected_endpoint`, `requested_model`, and `requested_effort`, with `provider`
and `pathname` identifying the requested provider and endpoint) and
include `request_id`, terminal `outcome` (`completed`, `rejected`, `failed`,
`aborted`, or `client_closed`), and `status` (final HTTP status). Request-side model fields
use the wire representation used for comparison, unlike canonical selection
model fields. A resolved custom-agent selector uses its canonical wire ID for
comparison; the original selector is retained in `model_selector_resolution`
diagnostics. Before the request body is observed, body-dependent comparisons
MUST be listed in `unavailable` and omitted from `deviations`; known provider
and endpoint differences remain reportable. Endpoint differences are
informational and MUST NOT by themselves make `routed` `deviated`. A known
provider difference makes `routed` `deviated`, even when body-dependent
comparisons remain unavailable. Otherwise, `routed` is `unobserved` when
body-dependent comparisons remain unavailable.
A model-policy rejection MUST NOT be reported as successful
completion. Stream errors and premature closure MUST NOT be treated as
completion merely because HTTP headers indicated success. A 2xx streamed
response whose client closed the connection before AWF finished writing is
recorded as `client_closed`, not `aborted`, only after the upstream sent its
protocol terminal success event (`response.completed`, `message_stop`, or
the Chat Completions `[DONE]` sentinel) and no stream error; it MUST NOT be
reported as a provider failure. A client cancellation before terminal success
remains `aborted` and MUST NOT itself be reported as a provider failure or as
successful completion. Genuine upstream resets, SSE errors, and clean upstream
EOF without streaming terminal success remain failure evidence.
Primary-request failures MUST remain provisional until all observed responses
and SSE inspection drain. A later fully completed 2xx request (or `client_closed`
after protocol terminal success) on the same selected provider and model
recovers an earlier failure in fully inspected response-completion order.
Another provider/model, preliminary HTTP 200, or cancellation MUST NOT recover
a failure. Only an unrecovered failure publishes the terminal private runtime
failure and primary `stage: "failure"` record; failed request telemetry MUST
remain intact. Independent nonzero harness exits MUST remain nonzero. When token usage is
available, `request_id` MUST correlate with the corresponding
`token-usage.jsonl` record; not every rejected or aborted call produces usage.
A `failed` request record MUST include `error_code` and `error_type` when an
identifier-shaped value matching `^[A-Za-z0-9_.:-]{1,64}$` is available, and
`error_source` whenever either is present: `upstream` when taken from the
provider's JSON error body (decoded when it is `gzip`, `deflate`, or `br`
encoded) or first SSE error event, or `awf` whenever AWF produced the error
body in the response, including when AWF replaced a provider's rejection with
its own envelope. These fields MUST NOT contain the provider's error `message`
and MUST be omitted, not `null`, when no valid value exists.

A request record MUST carry the same `purpose`, `agent_name`, and
`caller_source` as the `token-usage.jsonl` record with the same `request_id`.
A trusted AWF purpose (router classifier calls) MUST be recorded as
`purpose: "routing_classification"` with `caller_source: "awf"` and no
`agent_name`, regardless of any caller header. Otherwise, a valid optional
`x-awf-caller` request header MUST be recorded as `purpose: "agent"` for
`main`, or `purpose: "subagent"` with `agent_name: "<agentName>"` for
`subagent/<agentName>`, each with `caller_source: "caller_header"`. A value is
valid only when it is at most 128 characters and fully matches
`^(?:main|subagent/[A-Za-z0-9_.:/-]+)$`; any other value MUST be treated as
absent and MUST NOT be logged. With no valid header and no AWF purpose, all
three fields MUST be omitted. The header MUST always be stripped before
forwarding upstream. It is an unauthenticated declaration from inside the
sandbox: consumers MUST take credits, token counts, and served models from
AWF's own record and use the caller fields only to attribute that record, and
the header MUST NOT change routing, model policy, steering, guards, budget
accounting, or cost.

These records MUST NOT contain raw conversation or prompt text, raw classifier
output, or request/response bodies. Optional conversation capture is not
implemented and remains outside the routing audit contract. AWF MUST attempt to preserve
the audit file alongside the other API-proxy logs described in §13.4.
Audit writes are synchronous and best-effort; disk success is not guaranteed,
and logging errors MUST NOT change routing or inference behavior. The writer
MUST use owner-only file permissions (`0600`)
and MUST NOT follow symbolic links. No explicit flush is required.

### 13a.2 Adaptive selection

`apiProxy.routing.adaptiveSummaryFile` lets a workflow's own routing evidence
choose the primary pair among the models the router already permits. gh-aw's
trusted prepare step writes the **evidence summary** to that host file before AWF
starts: for the workflow, its incumbent pair, and, for each pair with a record,
discounted success and failure counts over its last 50 outcomes within 60 days,
its test count, its average measured cost and tokens on this workflow, and an
optional boolean-or-null `last_ok` flag indicating whether its most recent
counted outcome succeeded, together with whether this run may explore. AWF makes
one deterministic choice, records it, and keeps no state of its own. Without the
option, routing, logs and router calls are unchanged.

AWF reads the file once during the routing bootstrap, before the agent starts,
and stages a private copy that only the proxy can read. The path MUST NOT be
inside an agent-visible path (the work directory, the workspace, `/tmp`, the
home tool directories AWF mounts such as `~/.cache`, `${RUNNER_TEMP}/gh-aw`, the
session state directory or any agent volume); AWF refuses to start otherwise.
`${RUNNER_TEMP}` outside its `gh-aw` tree qualifies. The proxy accepts the summary
only if it has version `2`, `mode: "live"`, at most 32 pairs and at most 16 KiB
of `JSON.stringify` output, and names
the job AWF runs in: the workflow ID (the `GITHUB_WORKFLOW_REF` file name
without `.lock.yml`), `GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT`. A missing file
routes ordinarily with reason `summary_missing`, and an invalid one, including a
file that holds JSON `null`, with `invalid_evidence`; neither fails the run.

The summary's `level` sets the failure price the selector uses (`economy`: 100
credits, `balanced`: 500 credits, `robust`: 2,500 credits). When
`apiProxy.routing.objective.mode` is `"auto"`, the summary may set `"level":
"auto"`; the proxy resolves it to `classification.mode` when the classifier
returns `economy`, `balanced`, or `robust`, and falls back to `"balanced"` (500
credits) when classification is degraded (`classification` is unavailable) or
`classification.mode` is `"unknown"`. When `apiProxy.routing.objective.mode` is
fixed (`economy`, `balanced`, or `robust`), a summary with `"level": "auto"` is
rejected as `invalid_evidence`.

Pairs are named `<provider>/<wire model>@<effort>`, with the Copilot provider
written `github-copilot` and `none` for a route without an effort. The selector
works on the full validated rank permitted by per-model guards (such as the
multiplier cap, retired or disallowed models, pricing resolution, or harness
eligibility), where a pair the router ranks twice counts once at its first
passing choice (only `topK` requires the router's pairs to be unique), and the
**ordinary pick** is the first guard-permitted choice in that rank.

Each pair entry accepts an optional `last_ok` field (`true`, `false`, or
`null`); any non-boolean, non-null `last_ok` value is rejected as
`invalid_evidence`.

The selector uses these rules:

- **Incumbent.** It keeps the summary's incumbent while it is eligible,
  regardless of its own `last_ok` value. Otherwise it chooses among eligible
  pairs that have at least one counted win (`wins > 0`) and whose `last_ok` is
  not `false` (`true`, `null`, or omitted): the pair with the lowest expected
  cost per success among those with a measured cost, else the highest-ranked
  such pair. If no usable incumbent exists and no eligible ranked pair qualifies
  for promotion, the selector uses the first eligible ranked pair as a
  provisional scoring baseline without installing an incumbent
  (`incumbent.after` stays equal to `incumbent.before`, so no pair's test budget
  resets) and without running direct takeover comparisons against it.
- **Switch.** Against an established or promoted incumbent (never a provisional
  baseline), a rival with its own record, at least one counted win (`wins > 0`),
  and `last_ok !== false` takes over when its expected success rate exceeds its
  need, the rate at which it would cost no more per success than the incumbent's
  optimistic rate. Switching needs no permission to explore. A rival that won on
  an estimate and cannot price itself keeps that estimate.
- **Test.** The shortlist is the first effort of up to three distinct base models
  in rank order, with the incumbent (or provisional baseline) representing its
  own base if that base is on the shortlist. When the incumbent or provisional
  baseline has a measured cost or priceable token evidence, the rival with the
  best optimistic score is tested if its optimistic rate exceeds its need and it
  has fewer than 20 tests; a rival with `last_ok: false` or zero wins remains
  eligible for challenger tests within its 20-test cap. On an untried
  provisional baseline with no cost or token evidence and no counted failure,
  the selector serves the first eligible ranked pair directly so the opening run
  establishes baseline evidence. When a provisional baseline has failed without
  measurable cost or priceable tokens (`last_ok: false` or `losses > 0`), the
  selector instead targets the next eligible distinct ranked shortlist pair with
  fewer than 20 tests without promoting it.
- **Permission.** A test needs `explore.allowed`, attempt 1, a test turn
  (`explore.turn`), and zero earlier turn-holders in flight
  (`explore.in_flight === 0`), with a fixed recorded concurrency `capacity` of
  `1`. Otherwise the run serves the incumbent (or provisional baseline) with the
  first unmet requirement as its reason; it never falls back to a lower-scored
  rival.

Each cost the decision uses is `measured` (the pair's average AWF-priced cost on
this workflow) or `estimated`. An estimate prices the incumbent's average tokens
at the pair's own tariff and scales only the incumbent model's share of the cost:
`credits(incumbent) + model_credits(incumbent) × (price(pair) / price(incumbent) − 1)`.
If the incumbent has a measured total `credits` and `model_credits` exceeds
`credits`, or if a computed estimate is negative or non-finite, the selector
refuses the estimate (returning no cost for that rival) without invalidating the
summary. A zero baseline tariff permits token-only estimates for an unmeasured
provisional baseline, but not for an incumbent or for repricing measured cost.
Prices use the meter's semantics at the default tier and list price,
with one cross-family adjustment for `cache_write` tokens: when the incumbent
has non-zero `cache_write` tokens and a challenger's verified tariff has an
explicit `cacheWrite` rate, `cache_write` tokens are priced at that rate; when
the challenger's verified tariff explicitly has no separate cache-write charge
(`cacheWrite: null` from the same tariff source and tier as `input`), those
uncached prompt tokens are repriced at the challenger's verified `input` rate
instead of zero; and when the challenger's `cacheWrite` component is
`unavailable` (unknown or omitted in an operator overlay or imported tariff),
borrowed as `null` from a different source on a partial tariff, or comes from a
fallback source, no estimate is produced. A dynamic-selector, configured-default,
median or built-in fallback price gives no estimate, including one that fills a
component the estimate uses when the model's own tariff is partial, and a pair
without a cost is never chosen on cost.

An evidence summary changes only which permitted pair runs, never whether a run
starts. If adaptive selection itself fails, AWF runs the ordinary pick and
records an `ordinary` receipt with reason `selection_rejected`. Router-ranked
choices rejected by a per-model guard (such as a retired
or disallowed model, the multiplier cap, pricing resolution, or harness
eligibility) are excluded before selection, so `ordinary`, `selected`, and adaptive
`topK` `routeOptions` only reflect guard-permitted pairs. When per-model guards reject
every router-ranked choice, AWF falls back to ordinary routing's eligible
fallback pool (never trying a rejected choice twice) and records an `ordinary`
receipt with reason `selection_rejected`. When the router
cannot choose, AWF serves a fallback pair as ordinary routing does (§13a.1) and
records an `ordinary` receipt with reason `router_fallback`. On both receipts,
`generation`, `mode`, `scope`, `explore_allowed`, and `concurrency` (`turn` and
`in_flight`, with `capacity` `null`) come from the summary; `selected` and
`ordinary` both name the pair that runs; `incumbent` stays
`{ "before": <summary incumbent>, "after": <summary incumbent> }` without
moving the incumbent; and `costs` is `{}`. With a missing or invalid summary,
ordinary routing (including the router's next passing choice or a fallback pair)
likewise writes an `ordinary` receipt naming the pair that runs, with reason
`summary_missing` or `invalid_evidence`. Cancellation, the overall deadline, or
a pool where no pair passes (such as after an exhausted credit budget) still
fails before the primary starts without a receipt. Whenever the
receipt has role `ordinary`, any `topK` shortlist is computed as ordinary
routing computes it, from the choice that runs.

After the selection passes its final guard and before the primary starts, the
proxy appends one **selection receipt** to `adaptive-selection.jsonl` in
`apiProxy.logging.tokenLogDir`, with the same owner-only, no-follow semantics as
`model-routing.jsonl`, plus `timestamp`. The write is best effort and nothing
waits for an acknowledgment: gh-aw counts a run only when it finds a receipt
bound to it. The selection record in `model-routing.jsonl` names the pair the
receipt selected. Receipts share that directory with AWF's token-usage and
routing records, so they are as trustworthy as it is: keep the proxy logs out of
agent-writable paths, as gh-aw's firewall log directory, which AWF masks from the
agent, already is.

| Field | Meaning |
|---|---|
| `event`, `v` | `adaptive_selection`, version `2` |
| `workflow`, `run.id`, `run.attempt` | The job AWF runs in |
| `generation`, `mode`, `scope` | Copied from the summary (`null` without a valid one) |
| `role` | `serve`, `test` or `ordinary` |
| `explore_allowed` | Whether the summary allowed exploration on attempt 1 |
| `selected`, `ordinary` | The pair AWF asked the harness to run and the first guard-permitted router pick (or the pair that runs on an `ordinary` receipt) |
| `incumbent.before`, `incumbent.after` | The summary's incumbent and the incumbent after this decision; they differ only when the rule chose or switched one, and stay equal on provisional baselines, `selection_rejected`, and `router_fallback` receipts (`null` as a whole without a valid summary) |
| `costs` | For the incumbent (or provisional baseline) and each pair compared: `credits` and `basis` (`measured` or `estimated`), or `{}` on an `ordinary` receipt |
| `concurrency` | `turn` and `in_flight` from the summary, and the fixed `capacity` of `1` when a challenger is considered (or `null`); `null` as a whole without a valid summary |
| `reason` | One of the reasons below |

| Role | Reasons |
|---|---|
| `ordinary` | `summary_missing`, `invalid_evidence`, `selection_rejected`, `router_fallback` |
| `serve` | `incumbent_chosen`, `incumbent_switched`, `no_challenger`; or, when a test could not run, `explore_denied`, `attempt_not_first` or `no_turn` |
| `test` | `challenger_hopeful_clears_need` |

For example, at `balanced` (a failure weighs 500 credits), incumbent B has 40
clean runs at a measured 28 credits. A has never run here, and B's average tokens
cost 12/28 as much at A's rates, so A's estimate is 12 credits. A needs a success
rate above 0.999 × 512 / 528 ≈ 0.969, which its optimistic rate of 0.999 clears,
so a run with permission tests A with `capacity` 1. A run without a turn, or with
an earlier turn-holder in flight, serves B with reason `no_turn`. The
[oracle vectors](../containers/api-proxy/fixtures/adaptive/fw2-selector.json),
generated from gh-aw's reference bandit, pin every selector decision and reason
(outside the controller's `selection_rejected` and `router_fallback` fallback
receipts).

## 13. Model Alias Logging

The API proxy emits structured logging events during model alias resolution.
These events are critical for debugging model routing decisions in production.
The proxy's `model_resolution` event is distinct from the gh-aw harness's
`model.resolution` startup event described in §12.6.

### 13.1 Always-On Events (stdout)

The following events are emitted as JSON lines to the API proxy's stdout
(captured by Docker logging). They are **always active** when model aliases
are configured (`apiProxy.models`):

| Event | Trigger | Key fields |
|-------|---------|------------|
| `model_resolution` | Every request where a model alias resolves | `message`, `provider` |
| `model_rewrite` | Every request where the model field is rewritten | `original_model`, `resolved_model`, `provider` |
| `model_fallback` | Runtime recovery or ordered fallback switched models | `requested_model`, `from_model`, `to_model`, `provider`, `reason` |
| `model_fallback_skipped` | A fallback candidate was skipped due to policy, compatibility, or guard checks | `reason`, `provider`, `model` |
| `model_fallback_strategy_deprecated` | Legacy `apiProxy.modelFallback.strategy` was supplied at startup (ignored as a no-op) | `strategy`, `message` |

These events are written by `logRequest()` in `containers/api-proxy/logging.js`.

### 13.2 Diagnostic Events (token-diag.jsonl)

When `apiProxy.logging.debugTokens` is `true` (or `AWF_DEBUG_TOKENS=1`),
additional diagnostic events are written to `token-diag.jsonl` in the directory
specified by `apiProxy.logging.tokenLogDir` (default: `/var/log/api-proxy`):

| Event | Description |
|-------|-------------|
| `model_alias_resolution_step` | Each step in the alias resolution chain (input → pattern match → candidate) |
| `model_alias_rewrite` | Final rewrite decision with before/after model names and matched pattern |

Each diagnostic record follows the `token-diag/v<version>` schema:

```json
{
  "_schema": "token-diag/v0.25.40",
  "timestamp": "2025-01-15T10:30:00.000Z",
  "event": "model_alias_resolution_step",
  "data": {
    "alias": "sonnet",
    "pattern": "anthropic/*sonnet*",
    "candidate": "claude-sonnet-4-5",
    "provider": "anthropic"
  }
}
```

### 13.3 Configuration

```yaml
apiProxy:
  models:
    sonnet: ["copilot/*sonnet*", "anthropic/*sonnet*"]
  logging:
    debugTokens: true
    tokenLogDir: "/var/log/api-proxy"
  diagnostics:
    captureBlockedRequests: summary  # false | summary | redacted | full
    maxCapturedBytes: 250000
```

| Property | Type | Default | Env var | Description |
|----------|------|---------|---------|-------------|
| `apiProxy.logging.debugTokens` | boolean | `false` | `AWF_DEBUG_TOKENS` | Enable diagnostic token/model-alias logging to file |
| `apiProxy.logging.tokenLogDir` | string | `/var/log/api-proxy` | `AWF_TOKEN_LOG_DIR` | Directory for `token-usage.jsonl`, `model-routing.jsonl`, and `token-diag.jsonl` |
| `apiProxy.diagnostics.captureBlockedRequests` | string \| boolean | `false` | `AWF_CAPTURE_BLOCKED_LLM_REQUESTS` | Capture body-shape info for guard-blocked requests (`false`/`true`/`summary`/`redacted`/`full`; `true` is an alias for `summary`) |
| `apiProxy.diagnostics.maxCapturedBytes` | integer | `250000` | `AWF_MAX_BLOCKED_CAPTURE_BYTES` | Max bytes per record in `full` capture mode |

### 13.4 Log File Inventory

AWF produces the following structured and unstructured log files at runtime.
All JSONL files use the `.jsonl` extension.

All AWF JSONL records **MUST** include the following top-level fields:

- `timestamp` (string, required): ISO 8601 UTC with milliseconds (`YYYY-MM-DDTHH:mm:ss.SSSZ`).
- `event` (string, required): Stable snake_case record discriminator.
- `_schema` (string, required): Schema identifier in the form `<record-type>/v<version>`.

#### Squid Proxy Logs

Directory: configured by `logging.proxyLogsDir` (default: `<workDir>/squid-logs/`)

| File | Format | Description | Always written |
|------|--------|-------------|----------------|
| `access.log` | Custom text (`firewall_detailed` logformat) | L7 HTTP/HTTPS traffic decisions with timestamps, client IP, domain, status, and decision codes | Yes |
| `audit.jsonl` | JSONL (`audit/v<version>` schema) | Structured version of access log; preferred for programmatic consumption | Yes |
| `cache.log` | Squid native text | Squid internal diagnostics (startup, shutdown, errors) | Yes |

#### API Proxy Logs

Directory: configured by `apiProxy.logging.tokenLogDir` / `AWF_TOKEN_LOG_DIR`
(default: `/var/log/api-proxy/`; must be `/var/log/api-proxy` or a subdirectory to be preserved by AWF's default bind mount)

On the runner, these files are preserved under `<logging.proxyLogsDir>/api-proxy-logs/`
(or `/tmp/api-proxy-logs-<ts>/` when `proxyLogsDir` is not set). After cleanup AWF logs
`Token usage log available at: <path>` and, when `$GITHUB_ENV` is set, exports
`AWF_TOKEN_USAGE_LOG=<path>` so later workflow steps can locate `token-usage.jsonl`
without hardcoding a path (see [ARC + DinD](arc-dind.md#locating-api-proxy-token-usage-logs)).

| File | Format | Description | Always written |
|------|--------|-------------|----------------|
| `token-usage.jsonl` | JSONL (`token-usage/v<version>` schema) | Per-API-call token usage and cost records | Yes (when API proxy is active) |
| `model-routing.jsonl` | JSONL (`model-routing/v<AWF_VERSION>` schema) | Routing classification, selection, sub-agent classification and selection, failure, and terminal request audit records; metadata only | Yes (when task-level or sub-agent routing is active) |
| `token-diag.jsonl` | JSONL (`token-diag/v<version>` schema) | Diagnostic events: model resolution steps, alias rewrites, token budget decisions | Only when `apiProxy.logging.debugTokens: true` |
| `blocked-request-diag.jsonl` | JSONL (`blocked-request-diag/v<version>` schema) | Body-shape diagnostics for guard-blocked requests (AI credits, run limits, etc.) | Only when `apiProxy.diagnostics.captureBlockedRequests` is set |
| `otel.jsonl` | JSONL (OpenTelemetry spans) | Distributed tracing spans; written as local fallback when no OTLP collector is configured | Only when OTEL is active and no collector endpoint set |

#### CLI Proxy Logs

Directory: `/var/log/cli-proxy/` (or `AWF_CLI_PROXY_LOG_DIR`)

| File | Format | Description | Always written |
|------|--------|-------------|----------------|
| `access.jsonl` | JSONL | CLI proxy request audit records (gh CLI invocations routed through DIFC proxy) | Yes (when CLI proxy is active) |

#### Router Logs

Directory: `<logging.proxyLogsDir>/router-logs/` (or `/tmp/router-logs-<ts>/` when `proxyLogsDir` is not set)

The model router logs only to stderr. At the end of a routed run, AWF stops the router before
`docker compose down`, so that the router writes its shutdown records, and then copies the
container's complete log stream into this directory. No container mounts it. The directory
(`0700`) and the file (`0600`) belong to the user who ran AWF (`SUDO_UID` when AWF runs under
`sudo`), because a custom router image could log more than the bundled one does. For the same
reason, `--diagnostic-logs` collection, whose copies become world-readable, leaves the router
out, and a path whose components include a symlink is refused. Cleanup makes the audit,
session-state and `<workDir>/diagnostics` directories readable by everyone, so if either the
capture or preservation destination would be inside any of those trees (including their
preserved locations), or contain one, AWF doesn't save the router's logs and warns. Protected
paths containing a `..` component are also refused rather than normalized past a symlink. If the
router can't be stopped or read within 5 s, AWF logs a warning, keeps whatever it saved and
continues teardown. AWF writes at most 16 MiB and then stops reading.

| File | Format | Description | Always written |
|------|--------|-------------|----------------|
| `router.jsonl` | JSONL (the router's own records: `time`, `level`, `msg`, with no `_schema`) | Startup, routing table load, telemetry setup, one `request` record per router call with its `trace_id`, and shutdown. Never request bodies, headers or model ids; see the [router README](../containers/router/README.md#serving) | Yes (when model routing is active) |

#### API Proxy stdout (Docker logs)

The API proxy also emits JSON lines to stdout (captured by `docker logs`).
These are always active and include model resolution events (`model_resolution`,
`model_rewrite`, `model_fallback_*`). Use `docker logs awf-api-proxy` or
the AWF diagnostic log collection to access them.

### 13.5 Availability

Model alias logging was introduced in **v0.25.40** (PR #2329). The diagnostic
file mechanism (`token-persistence.js`) was refactored into a dedicated module
in v0.25.50 but the logging events and their format have been stable since
initial release.

### 13.6 Blocked Request Diagnostics (blocked-request-diag.jsonl)

When a guard hard-rails a request (e.g. `ai_credits_limit_exceeded`,
`max_runs_exceeded`), the api-proxy can write a
structured diagnostic record to `blocked-request-diag.jsonl`.  This is
**opt-in and disabled by default**.

#### Enabling

Set the environment variable or config key before starting the container:

```sh
# Minimal (body-shape only, no content):
AWF_CAPTURE_BLOCKED_LLM_REQUESTS=summary

# Include first 200 chars of each message (for debugging over-large tool results):
AWF_CAPTURE_BLOCKED_LLM_REQUESTS=redacted

# Full body up to AWF_MAX_BLOCKED_CAPTURE_BYTES (default 250 000 bytes):
AWF_CAPTURE_BLOCKED_LLM_REQUESTS=full
AWF_MAX_BLOCKED_CAPTURE_BYTES=250000
```

Or via config YAML:

```yaml
apiProxy:
  diagnostics:
    captureBlockedRequests: summary   # false | summary | redacted | full
    maxCapturedBytes: 250000
```

#### Capture modes

| Mode | Content | Use case |
|------|---------|----------|
| `false` (default) | Nothing written | Production default |
| `summary` | Counts, sizes, hashes — **no content** | Safe for normal debugging; identify which message/tool-result was large |
| `redacted` | Summary + first 200 chars per message | Debug prompt growth without full disclosure |
| `full` | Full body up to `maxCapturedBytes` | Local/private runs only; explicitly document and review |

#### Record format

Each record follows the `blocked-request-diag/v<version>` schema:

```json
{
  "_schema": "blocked-request-diag/v0.26.0",
  "timestamp": "2025-01-15T10:30:00.000Z",
  "event": "blocked_request_diag",
  "capture_mode": "summary",
  "request_id": "bc446626-a67b-4a78-a8c3-7293a2bc7306",
  "provider": "anthropic",
  "path": "/v1/messages",
  "guard_type": "ai_credits_limit_exceeded",
  "guard_totals": {
    "total_ai_credits": 250,
    "max_ai_credits": 250
  },
  "body_transformed": true,
  "inbound_bytes": 184320,
  "body_bytes": 185040,
  "body_sha256": "a3f2b1c8d9e0f1a2",
  "model": "claude-opus-4.7",
  "streaming": true,
  "message_count": 52,
  "tool_result_count": 14,
  "message_sizes": [
    { "role": "user",      "content_type": "text",        "chars": 312,   "bytes": 312,   "estimated_tokens": 78 },
    { "role": "assistant", "content_type": "text",        "chars": 1840,  "bytes": 1840,  "estimated_tokens": 460 },
    { "role": "user",      "content_type": "tool_result", "chars": 94321, "bytes": 94321, "estimated_tokens": 23580, "tool_blocks": 3 }
  ]
}
```

#### Security considerations

- `summary` mode captures **no message content** and is safe for shared/public
  workflow runs.
- `redacted` mode includes short previews; review before attaching to public
  issues.
- `full` mode captures potentially sensitive prompt and tool-result content.
  Use only for private runs and rotate or delete the artifact promptly.
- The file is written to `AWF_TOKEN_LOG_DIR` alongside `token-usage.jsonl`
  and is governed by the same artifact-retention policy.

## 14. Unified Enclaves

The optional top-level `enclaves` array selects either repository execution, a standalone HTTP server (§14.1b), or an on-demand Testcontainers broker (`enclaves[].testcontainers`, which must be the only entry). Repository and server entries use one AWF-owned `enclave-mcp-server` behind compiler-launched `gh-aw-mcpg`. Static repository entries declare a `script` or `agent` executor, a non-empty `repos` list, and entry-level controls including `timeout`, `runtime`, `image`, resource limits, and disclosure limits. AWF stages immutable repository seeds on the host and maintains one shared per-repository ledger for the run.

Dynamic repository-policy entries (`dynamic` in place of `repos` on an `agent`
entry, per `docs/adr/0001-agent-enclaves.md`) select one canonical repository at
runtime, receive one short-lived `github-repository-read-v1` identity, and read
that repository through GitHub MCP without cloning or mounting a seed. They run
only when the gh-aw compiler has started mcpg's
`github-repository-delegation-v1` controller and handed AWF its private control
endpoint and capability; otherwise AWF rejects the run. See §14.1a for the
envelope, the handoff, and the identity lifecycle.

### 14.1 Executors and shared configuration

```yaml
container:
  containerRuntime: gvisor
enclaves:
  - script: {}
    repos:
      - repo: octo-org/private-service
        sensitivity: confidential
    timeout: 45
  - agent:
      model: gpt-5
      maxModelRequests: 3
      maxModelTokens: 10000
      tools:
        github:
          allowed:
            - list_issues
            - issue_read
          allowedRepos:
            - octo-org/private-service
          minIntegrity: none
    memoryLimit: 256m
    maxOutputBytes: 2048
    maxInvocations: 3
    repos:
      - repo: octo-org/private-service
        sensitivity: confidential
    timeout: 180
```

- **Script executor** — an entry keyed by `script`; launches a no-network, read-only, single-use Python sandbox. An empty `script: {}` object is valid and selects AWF's pinned defaults.
- **Agent executor** — an entry keyed by `agent`; launches bounded single-use Copilot, Codex, or Claude. `agent.model` is REQUIRED. Codex requires `agent.profile: openai` and Claude requires `agent.profile: anthropic`; neither receives real provider credentials. GitHub MCP and dynamic repository admission currently require Copilot. Optional Copilot `agent.tools.github` (or the deprecated legacy `agent.github.cli: issues-read-v1` marker; the two are mutually exclusive) adds compiler-owned shared mcpg as the only additional peer.
- **Entry-level controls** — `runtime`, `image`, `memoryLimit`, `cpuLimit`, `pidsLimit`, `tmpfsLimit`, `maxOutputBytes`, and `maxInvocations` apply to the entry's selected executor. `script.maxScriptBytes` and agent `maxTaskBytes`, `maxModelRequests`, and `maxModelTokens` remain executor-specific. Network and interpreter are AWF-owned invariants, not input fields.

Docker enclaves support an unprivileged AWF host process (`gh-aw --rootless`)
using the version-matched, narrowly authorized storage helper from `install.sh`.
Install or upgrade the helper with
`bash ./install.sh vX.Y.Z --install-enclave-storage-helper`; ordinary CLI
installation does not provision it.
This does **not** support a rootless Docker daemon. Docker script and agent
enclaves require a `tmpfsLimit` of at least 4096 bytes. AWF rounds the host
allocation down to whole 4096-byte pages and budgets container mounts at the
original limit. For example, `65537k` allocates 64 MiB on the host.
Helper-backed `tmpfsLimit`
has a hard 4 GiB host-allocation ceiling. Preflight requires noninteractive
helper authorization and private host-only allocation paths; no configuration
or environment variable may select another helper or weaken mount/network
checks. See [unprivileged Docker orchestration](enclaves-architecture.md#unprivileged-awf-orchestration-with-rootful-docker)
for installation, ownership and recovery requirements.

At most one entry MAY exist per executor kind, and each entry MUST declare exactly one executor key. Every entry's `repos` list is merged into one trusted repository catalog: a repository shared by both entries MUST declare the same `sensitivity`, because sensitivity fixes one shared per-run information budget that both executors debit.

`timeout` is the guest execution wall-clock bound in seconds. It defaults to `30` for `script` entries and `120` for `agent` entries, and values above `4740` are rejected. It does not bound end-to-end response time: admission, startup, cancellation/settlement, cleanup, selection of a disclosure bucket, and padding/jitter happen outside guest execution. Responses use fixed timing buckets at 100 ms, 1 second, 10 seconds, 60 seconds, 120 seconds, 180 seconds, 240 seconds, 300 seconds, 600 seconds, 1200 seconds, 2400 seconds, and 4800 seconds, followed by a cryptographically random, secret-independent delay from 0 through 1000 ms. The canonical enclave MCP tools advertise `toolTimeout: 4860` seconds, covering the maximum bucket, jitter, and a bounded transport allowance. This is distinct from the MCP connection timeout and readiness/startup timeouts. The smoke lock pins `github/gh-aw-actions/setup@26e5d7e7d2345ae4c8dfa3d9017ca2ff9bbf2c82`; its `setup/js/mcp_cli_bridge.cjs` owns the client HTTP JSON-RPC call and sets `TOOL_CALL_TIMEOUT_MS` to 120,000 ms. `getToolCallTimeoutMs` applies that fixed deadline to every non-`logs` tool, including `enclave_run_agent`, and `httpPostJSON` destroys the HTTP request at expiry. The checked-in workflow does not override this bridge constant. Thus the effective caller deadline is shorter than the configured gateway `toolTimeout`, and the caller can time out before finite disclosure releases the canonical response. The bridge's timeout is distinct from its 15-second default HTTP timeout for short gateway operations, the 120-second `connectTimeout`, and readiness/startup timeouts. Do not shorten or bypass finite disclosure to fit the caller deadline.

`maxModelRequests` and `maxModelTokens` are enforced by the dedicated enclave API proxy for each admitted agent invocation. AWF signs an invocation-scoped capability containing the invocation identity and configured limits; the guest receives only that capability, and the proxy rejects an invalid capability or an exhausted budget. A budgeted enclave also requires a proxy health response that advertises model-budget enforcement, so an older proxy image fails startup rather than silently running without enforcement.

- **Request count** — each agent `POST` inference attempt admitted at the proxy boundary consumes one request before upstream signing/dispatch, including provider errors and every retry/fallback attempt. Model-discovery `GET`s are excluded. Requests rejected before admission do not count. An upstream failure with unknown token usage exhausts a configured token budget, so retries cannot reset or bypass it.
- **Token count** — only the supported chat-completions and responses endpoints are accepted when a token ceiling is configured. Before dispatch, the proxy uses the UTF-8 request-body byte count as a conservative input reservation and clamps the provider's output-token limit (`max_tokens`/`max_completion_tokens` or `max_output_tokens`) to the remaining allowance. It permits only one token-limited inference in flight per invocation. On completion, the proxy accounts normalized input, output, cache-read, and cache-write usage using the existing provider-specific usage normalizer; absent optional cache counters normalize to zero when that provider's usage shape omits them. Cache-read is not added a second time when the provider's input count already includes it, and reasoning tokens are not added separately from output. Exact-limit usage is accepted and exhausts later requests. Missing input/output usage, partial or unsupported accounting shapes, and failed responses exhaust the token budget rather than counting as zero. These usage counts are enforcement counters, not billing units. Because providers report usage after inference, a provider that ignores its output cap or reports usage beyond the reservation can overshoot on that one response; AWF records the invocation as exhausted and rejects subsequent inference.
- **Streaming, retries, and cancellation** — streaming chat requests ask for final usage, and the invocation reservation remains held until the response is accounted or the stream/caller is cancelled. A cancellation or transport failure with no trusted usage settles the token reservation as exhausted; dispatched attempts remain counted. WebSocket inference is rejected while model budgets are enabled because it does not use this accounting path.

These guarantees require the AWF-owned enclave server and dedicated API proxy implementations that support the capability/health contract. Older independently pinned AWF/proxy images may retain advisory settings; do not infer enforcement from positive-value validation or successful usage logging alone.

`gvisor` requires an exactly registered `runsc` runtime and never falls back. `sbx` remains fail-closed for both executors until the audited capability proof lands.

**One workload backend per run:** omitted repository executor `runtime` values inherit the
primary selection in `container.containerRuntime`. An omitted primary selection
means Docker/runc. Explicit enclave selections must match that backend; gVisor
is distinct from Docker even though both use Docker orchestration. A mismatch
fails before seed staging or infrastructure startup, rather than changing either
selection or falling back. Each workload still uses its own isolated instance.
Supporting Squid, proxy, and MCP infrastructure may remain in Docker.
Cloud Hypervisor supports a standalone HTTP server (§14.1b). Repository
executors retain their acceptance gates. NVX enclaves remain unsupported.

`cloud-hypervisor` selects the trusted host enclave executor governed by
[ADR 0002](adr/0002-cloud-hypervisor-enclave-executor.md), not the primary-agent
VM backend. AWF owns the per-run authenticated private Unix listener, staged
seed paths, release-attested role artifacts, launch policy, and recovery state.
The broker uses the unchanged protocol v2 without caller-selectable launch
controls. Supported GitHub-hosted Ubuntu x86_64 KVM host/artifact preflight and
the hard-bounded aggregate writable-storage provider from
[#9394](https://github.com/github/gh-aw-firewall/issues/9394) are mandatory.
The production provider is installed and is selected only after the supported
host and package-matched release-attested artifact preflight pass. Unsupported
hosts fail explicitly before staging/listener/VM creation; there is no bypass
flag.
The initial scope is static script and static agent entries only. Dynamic
entries, custom `image` overrides, mixed container/VM enclave runtimes,
Docker host path prefixes, primary sbx/NVX combinations, and static
GitHub tools lacking a scoped executor bearer handoff are rejected.
No unavailable configuration falls back to another runtime.

Selecting `cloud-hypervisor` on an enclave does not switch the primary agent.
Even a static VM agent enclave requires a Cloud Hypervisor primary.

Static GitHub tools on VM agents require the trusted compiler's
`AWF_ENCLAVE_GITHUB_EXECUTOR_CAPABILITY` handoff and a gateway enforcing that
capability's run/executor identity, exact tools, repositories, integrity policy
and expiry. AWF consumes this host-only handoff before spawning children and
exports only the scoped bearer to the guest's private read-only session handoff.
There is no identity-only or gateway-wide-key fallback. See the
[capability contract and lifetime](enclaves-architecture.md#cloud-hypervisor-scoped-executor-capability)
for the closed JSON format, one-hour lifetime bound, cleanup obligations and
compiler/gateway coordination. gh-aw v1.0.1 does not implement this contract.

The agent executor additionally requires `enableApiProxy`, a configured provider route for its fixed engine/profile, a configured `model`, and the absence of `enableDind`. AWF validates those requirements before repository staging.

**Public diagnostic retention:** top-level `enclaveDebugPublic` is an OPTIONAL
boolean, not an enclave-entry field or MCP argument. An omitted value defaults on
only for homogeneous built-in-image default Docker or attested Cloud Hypervisor
static public-only executors. Every repository MUST have declared `public`
sensitivity and positive credential-free GitHub visibility verification before
capture. `false` disables retention; explicit `true` MUST NOT authorize private,
mixed, dynamic, custom-image, runsc or unattested development scopes.
Unavailable or unverified metadata disables capture without changing execution.
Top-level values override the legacy Cloud Hypervisor-only
`cloudHypervisor.enclaveDebugPublic` alias, including `false`.
The protected, bounded four-file diagnostic envelope MUST NOT enter normal
audit uploads, workload mounts or the canonical result channel. See the
[retention, operator-path and controlled-sharing contract](cloud-hypervisor-foundation.md#public-fixture-enclave-debugging).

### 14.1a Dynamic repository admission (agent-only)

```yaml
enclaves:
  - agent:
      model: gpt-5
    dynamic:
      allowedOwners:
        - octo-org
      allowedRepositories: []
      sensitivity: confidential
      executor: agent
      githubPolicy:
        version: github-repository-read-v1
        tools:
          - list_issues
          - issue_read
      maxRepositories: 4
      limits:
        timeoutSeconds: 180
        memoryLimit: 256m
        cpuLimit: "1"
        pidsLimit: 128
        tmpfsLimit: 256m
        maxOutputBytes: 2048
        maxTaskBytes: 4096
        maxModelRequests: 8
        maxModelTokens: 4096
      quotas:
        maxInvocations: 100
        maxOutputBytes: 100000
        maxExecutionSeconds: 3600
      auditLabels:
        - awf-enclave-dynamic
      expiresAt: "2030-01-01T00:00:00Z"
```

The `dynamic` object is byte-for-byte the envelope the gh-aw compiler emits. An agent entry MUST declare exactly one of `repos` or `dynamic`, never both, and a `script` entry MUST NOT declare `dynamic`. The object is closed (unknown fields are rejected) and every field is REQUIRED:

- `allowedOwners` / `allowedRepositories` — exact canonical lowercase ASCII owner scopes (`owner`) and/or `owner/repo` selectors. Either list MAY be empty, but at least one selector MUST be reachable for the envelope to admit anything. AWF performs no trimming, case folding, Unicode normalization, or URL decoding before matching; a selector that is not already in this exact canonical form is rejected.
- `sensitivity` — one of `public`, `trusted`, `internal`, `confidential`, `sealed`; fixes the shared per-repository information budget an admitted repository debits (§14.4). An admitted repository opens its balance in the same run-wide ledger the static executors debit, so re-admitting a repository can never refill a budget it has already spent.
- `executor` — fixed to `agent`; any other value is rejected.
- `githubPolicy` — fixed to `{ version: "github-repository-read-v1", tools: ["list_issues", "issue_read"] }`. Any other version, tool set, or additional tool is rejected; this is the sole supported dynamic GitHub policy.
- `maxRepositories` — integer `1..1000`: distinct repositories this envelope may admit for the run.
- `limits` — per-invocation trusted bounds, all REQUIRED: `timeoutSeconds` (`1..4740`, whole seconds), `memoryLimit`, `cpuLimit`, `pidsLimit` (`1..4096`), `tmpfsLimit`, `maxOutputBytes` (`1..8192`), `maxTaskBytes` (`1..65536`), `maxModelRequests` (`1..64`), `maxModelTokens` (`1..32768`). These are the same resource and response controls a static agent entry declares at entry level.
- `quotas` — run-wide totals debited across every admission under this envelope, all REQUIRED: `maxInvocations` (`1..10000`), `maxOutputBytes` (`1..1048576`), `maxExecutionSeconds` (`1..86400`).
- `auditLabels` — a non-empty, unique array of at most 32 opaque labels matching `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`. Labels are what AWF and mcpg reconcile dynamic state against at shutdown; they are never repository names or credentials.
- `expiresAt` — an absolute ISO-8601 timestamp, never later than the workflow job lifetime; admission at or after this time is denied.

#### Runtime prerequisites

A dynamic entry runs only when the gh-aw compiler has started mcpg's
`github-repository-delegation-v1` controller and handed AWF **both** private
values:

- `AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_ENDPOINT` — the loopback-only control
  endpoint, published by Docker on the runner's own `127.0.0.1`
  (`http://127.0.0.1:<port>/internal/awf-enclave-mcp-control/github-repository-delegation-v1`).
  AWF accepts only the literal loopback hosts `127.0.0.1` and `[::1]`; a
  resolver-dependent name such as `localhost`, a routable or wildcard address,
  embedded credentials, a query string, a fragment, or any other path is
  rejected. An omitted or explicit `:80` is accepted as port 80 (the WHATWG URL
  parser normalizes both to the same value).
- `AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY` — the AWF-only 256-bit
  hex control capability.

A missing, partial, or malformed handoff is a hard failure. AWF never falls
back to a static seed catalog, a job-lifetime identity, or a broader policy.

Because the control listener is published on host loopback, only the AWF host
process can reach it **through the published port**, which is why the control
client runs there rather than in a container. That is a property of the
publication rather than a general routing guarantee: under network isolation the
in-container listener binds `0.0.0.0`, and a peer co-attached to a Docker
network with mcpg addresses the container IP directly without traversing the
published port. The control plane is therefore protected by authentication —
every request must carry the AWF-only capability, and mcpg rejects anything else
with `403 delegation_access_denied`.

AWF takes custody of both values before any inherited
environment is assembled, stages them into the `0700` enclave private root with
exclusive `0600` files, and never mounts either one into the enclave MCP broker,
the single-use executor, the model sidecar, the general MCP route, or the
delegated data plane. Both variables are also in the primary agent's environment
exclusion set.

For Docker, the broker routes `enclave_run_agent` through the authenticated
host-executor protocol. The host owns admission, invocation-scoped bearer
staging, execution, quota settlement and revocation; the bearer never returns
to the broker. The broker retains its disclosure ledger and admission lane.
The unmigrated gVisor path uses the existing `0700` request/response directory
bound only into the broker. Neither transport carries the control endpoint,
control capability, identity handle, compiler envelope, mcpg state path or
policy generation to the broker.

#### Dynamic-only runs stage nothing

A dynamic-only entry needs no `GH_TOKEN`/`GITHUB_TOKEN`, clones no repository,
writes no seed catalog (not even an empty one), and mounts neither `/awf/seed`
nor a seed map. A run that also declares a separate static entry keeps the full
static staging path unchanged.

#### Admission semantics (enforced by the AWF registry)

Admission runs in `src/enclave/dynamic-registry.ts` before any repository
content is exposed and before any control call is made:

- Admission is idempotent by `(run, enclave entry, invocation id, canonical repository)`. A retried request with the same key returns the previously recorded outcome, and joins an in-flight admission rather than reserving capacity a second time. A different repository under an already-bound invocation id is rejected rather than rebinding.
- `maxRepositories` and all three quotas are reserved synchronously before any asynchronous lookup, so concurrent admissions can never both observe capacity and both commit. `maxOutputBytes` and `maxExecutionSeconds` are reserved at their per-invocation worst case (`limits.maxOutputBytes`, `limits.timeoutSeconds`) and replaced by the actual reported usage once the invocation settles. Charges committed after admission stay committed even if the invocation later fails.
- Every outcome — malformed selector, policy denial, resolution failure, or success — is delayed to the same fixed timing bucket (§14.3's bucket list) plus secret-independent jitter, so elapsed wall-clock time cannot distinguish failure causes. Every failure returns one non-disclosing canonical denial.

#### Identity lifecycle

For each admitted invocation AWF calls mcpg's control API, authenticated with
the capability in `Authorization`, using bounded request/response bodies,
explicit timeouts, and strict JSON validation:

| Operation | Path |
| --- | --- |
| create or confirm | `/internal/awf-enclave-mcp-control/create-or-confirm` |
| status | `/internal/awf-enclave-mcp-control/status` |
| reconcile | `/internal/awf-enclave-mcp-control/reconcile` |
| revoke | `/internal/awf-enclave-mcp-control/revoke` |
| revoke by labels | `/internal/awf-enclave-mcp-control/revoke-by-labels` |

Operation paths are siblings of the controller name in the exported endpoint,
not children of it. `requested_ttl` is a positive whole number of seconds,
matching the user-configured `limits.timeoutSeconds` and mcpg's
`max_identity_ttl` unit; timestamps are RFC 3339.

Every create-or-confirm response is verified before it is trusted: non-empty
handle and executor bearer, an exact repository match against the admitted
selector, `tool_policy` equal to `github-repository-read-v1`, tools exactly
`list_issues` and `issue_read`, an admitted SHA that matches when one was
requested, and an expiry no later than the requested TTL or the invocation
deadline. Only the executor bearer leaves the AWF host process; the handle stays
in AWF-private state.

At startup AWF calls `status`, revokes any stale labelled identity, and only
then calls the transactional `reconcile`. New admissions stay blocked until that
sequence succeeds. Every terminal path — success, agent failure, schema failure,
timeout, cancellation, broker error — settles the reserved quota and revokes the
identity, and `revoke-by-labels` sweeps the run at teardown. An unresolved
revocation re-blocks admissions and downgrades the invocation to the canonical
error rather than returning a success-shaped result.

#### Live versus pinned reads

`admitted_default_branch_sha` is optional in both the ADR and mcpg's contract.
AWF has no already-authorized, repository-confined path to resolve a
default-branch SHA before the delegated identity exists, and
`github-repository-read-v1` grants only `list_issues` and `issue_read`
afterwards. AWF therefore omits the field, never widens a token or tool to
obtain one, and audits every repository read as a **live** read. A read is
marked `pinned` only when the control binding actually carries a resolved SHA.

### 14.1b Job-scoped HTTP server

Use one `server` entry, without `repos`, `script`, or `agent`. Supply a registry-qualified
OCI digest and an image whose default command starts the service. Replace the
example digest with the one produced by your build.

```yaml
container:
  containerRuntime: cloud-hypervisor
cloudHypervisor:
  previewEnabled: true
  # Supply the release artifact settings described below.
enclaves:
  - server:
      image: ghcr.io/example/services/content-api@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
      port: 3000
      healthcheck: /healthz
      readiness_timeout: 30
      writable_paths: []
      runtime: cloud-hypervisor
      receipts: true
      limits:
        max_requests: 500
        requests_per_second: 10
        request_timeout_ms: 10000
        max_request_bytes: 65536
        max_response_bytes: 65536
        memory_limit: 512m
        cpu_limit: "1"
        pids_limit: 128
        tmpfs_limit: 64m
    timeout: 600
```

The example shows the default limits and lifetime in seconds. For the default
`cloud-hypervisor` runtime, configure the top-level `cloudHypervisor` preview
with the attested primary kernel, rootfs, server-capable `awf-supervisor`, VMM
and manifest from the same release. The primary and server run in separate
microVMs. Use a GitHub-hosted Ubuntu x86-64 KVM runner with a local Docker daemon. AWF verifies
the boot artifacts and fails closed; it never switches to Docker execution.

Docker pulls and exports the pinned Linux/amd64 image **without starting it**.
AWF streams the export and execution metadata into a second read-only disk.
Guest init unpacks the filesystem into a RAM-backed `tmpfs`, remounts it
read-only, brings up only loopback, and runs `Entrypoint` followed by `Cmd` with the image's
`Env`, `WorkingDir` and `User`. Omitted or root identities use 65534; use an
explicit nonzero `UID:GID` to control both. The workload runs without Linux
capabilities, with no new privileges and an `RLIMIT_NPROC` process limit.
The VM has no NIC or host filesystem shares. The broker connects over vsock
to a guest relay fixed to `127.0.0.1:<port>`.

Set `memory_limit` to 256–8192 whole MiB. The uncompressed image filesystem
resides in guest RAM and must fit within half this limit; the remaining budget
is shared by the guest OS, service, and writable mounts. Each `tmpfs_limit`
must also individually fit within half the limit. Allow extra room for
filesystem metadata and peak service use; larger images require a proportionally
larger `memory_limit`. A block-backed guest root filesystem is a future
optimization; until then, image size and service memory compete for VM RAM.
`cpu_limit` accepts 0.01–8 CPUs; AWF rounds up to whole
vCPUs and enforces the fractional quota on the VMM cgroup.

For shared-kernel execution, set `server.runtime: docker` and use the default
Docker primary (omit `containerRuntime` and the `cloudHypervisor` section). Only this
backend requires static BusyBox at `/usr/bin/busybox` on the daemon host.
Docker contexts must select a Unix socket. A direct `DOCKER_HOST` may instead
select a loopback TCP endpoint without TLS for Docker execution; TLS-dependent TCP endpoints are
not supported.

Both backends provide a read-only root with no external network, published port,
workspace, repository, Docker socket or runner credentials. Images declaring
`VOLUME` are rejected; use memory, the private `/tmp` tmpfs, or optional
`writable_paths` (up to 8 absolute non-system paths mounted as private,
ephemeral, `noexec,nosuid,nodev` tmpfs volumes, each sized by `limits.tmpfs_limit`, default
`64m`) for state. Only Docker execution mounts the read-only BusyBox relay
and uses `docker exec` standard I/O instead of vsock. Both transports use
the same private broker socket, request limits and receipts. The service
must answer a GET to `healthcheck` with 2xx within `readiness_timeout` seconds
(default 30, maximum 300, capped by `timeout`). Readiness probes do not count
against the request quota. The lifetime includes startup. AWF removes the
instance at expiry or job cleanup; start a new run for clean state. A separate
watchdog retries expiry cleanup if AWF exits unexpectedly. If the watchdog is
itself terminated (for example by a host reboot), a later server-enclave startup
reconciles expired containers using Docker labels. Cloud Hypervisor also
records the VMM identity, disks and sockets in its durable cleanup registry
for recovery by the watchdog or the next VM startup.

Configure the trusted gateway (§14.3) to expose only `enclave_http_request`.
For example, call it with:

```json
{"method":"POST","path":"/items","query":{"validate":"true"},"headers":{"Content-Type":"application/json"},"body":"{\"name\":\"sample\"}","redirect":"manual","timeoutMs":2000}
```

Only `path` is required. Use an origin-relative path, string maps for query
parameters and headers, and an optional string `body`. Methods are GET (default), HEAD,
POST, PUT, PATCH, DELETE and OPTIONS. GET and HEAD cannot carry a body.
`bodyEncoding` requires `body` and accepts `"utf8"` (default) or `"base64"`.
For binary uploads, use canonical standard base64 with required padding and
no whitespace. For example, `{"method":"POST","path":"/upload","body":"/wCA","bodyEncoding":"base64"}`
sends three bytes. `limits.max_request_bytes` and `Content-Length` apply to
the decoded bytes. Response limits likewise apply before base64 encoding.

By default AWF normalizes dot segments in the path. Set `rawPath: true` to
forward the original printable ASCII target (for example, `/a/../b?x=1`)
before appending encoded `query` parameters. Percent-encode non-ASCII text.
The target must start with a single `/`, contain no whitespace, controls,
backslashes or fragments, and fit in 8192 bytes including the query.
Origin checks still apply, and redirects use normal URL resolution.

AWF controls the destination, framing, hop-by-hop, and `Proxy-*` headers;
`Host` (non-empty, without whitespace), `Forwarded`, and `X-Forwarded-*`
headers may be supplied for virtual-host and reverse-proxy header testing while
the transport remains pinned to the guest loopback port. `redirect` accepts `manual`
(default), `error`, or `follow` (up to five same-origin redirects). Each hop
counts toward the request and rate limits and shares the call deadline.
`timeoutMs` can shorten but not extend the configured timeout.

Responses include `status`, `headers` and `body`. Non-UTF-8 bodies use
`bodyEncoding: "base64"`. Oversized bodies fail rather than being truncated.
Tool errors include `status: "error"` and a safe `reason`: `invalid_request`,
`rate_limited`, `quota_exhausted`, `timeout`, `cancelled`,
`response_too_large`, or `request_failed`. A rate-limited call may be retried;
an exhausted quota cannot be reset within the run.
Treat all responses as untrusted test data. With `receipts: true` (off by
default), each completed call also returns a `receipt` with the image,
method, status and SHA-256 hashes of the initial request and final response.
The request hash includes the forwarded target and any explicit `bodyEncoding`.
The MCP server records these receipts as `server-http-receipt` events in
`enclave-host-executor.jsonl`, without the bodies or headers.

#### Paired Cloud Hypervisor browser enclave (`enclaves[].server.browser`)

When `enclaves[].server.runtime` is `cloud-hypervisor`, you may optionally pair
a dedicated browser enclave microVM via `enclaves[].server.browser`. Both the
server and browser require `cloud-hypervisor`; no Docker fallback is permitted.

```yaml
enclaves:
  - server:
      image: ghcr.io/example/services/web-app@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
      port: 8080
      healthcheck: /healthz
      runtime: cloud-hypervisor
      browser:
        image: ghcr.io/example/services/browser-runner@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210
        runtime: cloud-hypervisor
        readiness_timeout: 60
        receipts: true
        redact_headers:
          - authorization
          - cookie
          - set-cookie
          - proxy-authorization
          - x-api-key
        limits:
          memory_limit: 2g
          cpu_limit: "2"
          pids_limit: 512
          tmpfs_limit: 256m
          shm_limit: 256m
          max_requests: 512
          max_static_asset_requests: 2048
          max_request_bytes: 131072
          max_response_bytes: 4194304
          requests_per_second: 50
          request_timeout_ms: 15000
    timeout: 600
```

- **Browser image:** `browser.image` is optional. Each AWF release publishes
  the reference runner (`containers/enclave/browser-runner`) as the signed,
  SBOM-attested, `linux/amd64`-only image
  `ghcr.io/github/gh-aw-firewall/browser-runner` and lists its digest in the
  release's `containers.txt`. When `browser.image` is omitted, AWF uses that
  image, but only if its digest is pinned by `container.images.browserRunner`
  or by a `browser-runner=sha256:<digest>` entry in `--image-tag` (for example
  `--image-tag 0.30.1,browser-runner=sha256:...`); otherwise startup fails
  closed. AWF never resolves the browser image from a mutable tag. An explicit
  `browser.image` takes precedence only without `container.images`; manifest
  mode rejects that override and requires `container.images.browserRunner`.
- **Isolation:** The browser runs in its own zero-NIC Cloud Hypervisor microVM
  with a read-only rootfs, bounded `/tmp` (`tmpfs_limit`, default `256m`) and
  `/dev/shm` (`shm_limit`, default `256m`) `noexec,nosuid,nodev` tmpfs mounts,
  no virtiofs shares, and seccomp blocking `AF_VSOCK` for guest code.
- **Mandatory proxy & origin pinning:** Guest PID 1 exposes a local relay on
  `127.0.0.1:3128` backed by guest→host vsock port `5003` (`<vsock>_5003`) and
  forces `HTTP_PROXY`/`HTTPS_PROXY=http://127.0.0.1:3128` and `NO_PROXY=""`.
  Chromium must also be launched with
  `--proxy-server=http://127.0.0.1:3128 --proxy-bypass-list='<-loopback>'`:
  Chromium otherwise implicitly bypasses the proxy for loopback destinations,
  regardless of `NO_PROXY`, so those requests would not reach the mandatory
  proxy.
  The host `BrowserForwardProxy` forwards exclusively to
  `http://127.0.0.1:<server.port>` (and `ws://127.0.0.1:<server.port>` for
  WebSocket upgrades) over the server's vsock transport, returning `403` for
  `CONNECT`, external domains, IMDS/wrong loopback ports, mismatched `Host`
  headers, or off-origin redirects.
- **Receipts & redacted audit log:** When `receipts: true` (default), AWF mints
  an ephemeral per-run Ed25519 keypair, writes the public key to
  `audit/browser-receipt-public-key.pem`, signs every proxied exchange as
  `awf-enclave-http-receipt-v1` correlated to the host-assigned `actionId`, and
  appends header-redacted JSONL records to `audit/browser-http-audit.jsonl`.
- **Lifecycle:** Startup runs Target Server → BrowserForwardProxy socket bind →
  Browser VM → host control listener (`host-executor/browser.sock`). Teardown
  and expiry reaping proceed in reverse order (Browser VM + proxy → Server VM).

### 14.1c Testcontainers image builds

Leave `enclaves[].testcontainers.builds` unset or `false` to start dependencies
from allowed images. Setting it to `true` requests an isolated builder. **No
current Testcontainers runtime provides one**, so AWF rejects the configuration
before starting the broker rather than silently running without build support.

- **`docker`** uses the runner's daemon. Even a session-less build with
  `networkmode=none` cannot guarantee per-run cache isolation or cleanup.
  AWF does not start a privileged buildx builder or prune shared cache.
  The broker refuses `/build`, `/session`, and `/grpc` before forwarding
  any context. No Dockerfile instructions are supported, including a
  `FROM scratch` and `COPY` build without `RUN`.
- **`cloud-hypervisor`** is not implemented for Testcontainers. Selecting it
  does not provision a guest Docker daemon. No Dockerfile instructions,
  BuildKit sessions, or buildx features are available. Sessions would require
  a disposable per-run daemon and enforcement of the build limits.

The broker omits images labelled `awf.enclave.run` from image listings.
It refuses inspection and container creation for images labelled with another
run's ID, even through an allowed tag. Container creation uses the inspected
image ID. Image deletion is not exposed through the broker.

### 14.2 MCP-only tool surface

The primary agent reaches private-repository execution only through these MCP tools:

```text
enclave_run_script({
  privateRepo: "owner/repo",
  schema: <finite disclosure schema>,
  script: <bounded UTF-8 Python source>
})

enclave_run_agent({
  privateRepo: "owner/repo",
  schema: <finite disclosure schema>,
  prompt: <bounded UTF-8 task prompt>
})
```

Both tool schemas are closed (`additionalProperties: false`). A call can never provide or override images, runtimes, models, engines, profiles, mounts, network settings, credentials, repository catalogs, budgets, timeouts, or any other trusted control.

The primary agent MUST NOT receive a broker socket, wrapper binary, direct server URL, capability token, repository seed, ledger state, or alternate enclave transport.

### 14.2a Optional tool-call cap (cost control)

`rateLimiting.maxNumToolCalls` (CLI: `--max-num-tool-calls <n>`) caps the number of enclave tool calls the primary agent may make in one AWF run. It is OPTIONAL and defaults to **unlimited**: when omitted, `enclave-mcp-server` keeps no counter, persists no state, and publishes no advisory text. Setting it without any configured enclave is a startup error.

When configured:

- **Scope** — one run-wide budget shared by `enclave_run_script` and `enclave_run_agent`, independent of each entry's `maxInvocations` and of the per-repository disclosure ledger. Dynamic repository admission is performed by the broker inside an `enclave_run_agent` call and does not consume additional units; tool calls made *inside* an enclave agent are bounded by `maxModelRequests`/`maxModelTokens` instead.
- **Counting** — every attempted, well-formed `tools/call` to a published enclave tool consumes one unit before any other admission decision, including calls later rejected as busy, oversized, invalid, or failed. Malformed JSON-RPC requests that never name a published tool do not count.
- **Advisory** — each published tool description, and the `initialize` result's `instructions`, state: "You are allowed to make at most N enclave tool calls in this run. After that, the system will deny any further enclave tool calls."
- **Denial** — once exhausted, calls never reach an executor and return an in-band `isError` result whose text is "Max tool call count reached, no more tool calls are allowed. Make a decision based on what you already have in context." The decision depends only on the caller's own call count and trusted configuration, so it discloses no repository information. On the first denied call the broker logs one warning, `Max tool call count reached. {"toolName":…,"agentName":<executor kind>,"sessionID":<run id>,"maxToolCalls":N}`, so repeated retries cannot flood the logs.
- **Persistence** — the count is persisted (mode `0600`) in the broker's private control directory keyed by the AWF run id. Successfully persisted counts are restored, but persistence is best-effort: write failures warn, and unreadable or corrupt state resets the count. This is not a fail-closed cross-restart budget guarantee. The information ledger and executor-local invocation counters remain in-memory; host execution journals and container recovery records do not restore them.
- **Exemptions** — the enclave server publishes no final-answer or structured-result submission tool; the agent's own result/safe-output tools are served elsewhere and are never counted or denied by this cap.

### 14.3 Topology, gateway contract, and readiness

`enclave-mcp-server` joins only the private `awf-enclave-mcp-control` network. The compiler launches `gh-aw-mcpg`, labels it for the run, and passes AWF the private gateway endpoint plus a run-unique capability/identity handoff. The server is reachable **only** through that gateway.

When the agent executor is enabled, each invocation joins only the dedicated
`internal` `awf-enclave-agent` network. Its mandatory peer is the dedicated
enclave API proxy. When GitHub access is configured (`agent.tools.github` or
the deprecated legacy `agent.github.cli: issues-read-v1` marker), the only
additional peer is compiler-owned shared mcpg.
AWF attaches that existing container directly at `172.31.0.40` under the fixed
alias `awf-enclave-github-mcp`; the enclave uses `/mcp/github` on port 8080.
Squid, the primary agent, general proxies, safe outputs, and the enclave MCP
server itself remain excluded.

The base compiler handoff from `github/gh-aw#50920` and late backend
rediscovery from `github/gh-aw-mcpg#10784` are present in mcpg v0.4.15, which
reports MCP Gateway spec 1.16.0. The base floor remains spec 1.15.0 and a
post-v0.4.8 mcpg release. That floor covers static entries only; dynamic
repository admission requires mcpg v0.4.18 or newer for the whole-second
delegation duration encoding (see §14 and `docs/enclaves-architecture.md`).

GitHub access additionally requires compiler support for mcpg multi-agent
identities and policies, tracked by `github/gh-aw#57787`. The compiler MUST gate
or pin the first supporting AWF release. Older AWF versions reject the closed
`github`/`tools.github` fields; AWF has no compatibility fallback.

While the backend is still starting, mcpg may return retryable HTTP `503 backend_unavailable`. AWF retries `initialize` with bounded backoff until `AWF_ENCLAVE_MCP_READINESS_TIMEOUT_MS` expires, then fails closed before the primary agent starts.

The gateway has two separate authorization hops. AWF's upstream
`Authorization` header authenticates mcpg to the AWF-owned enclave server with
`AWF_ENCLAVE_MCP_CAPABILITY`. mcpg then generates the client-facing gateway
`Authorization` header from its gateway agent ID/API key; this is the header
present in mcpg's rewritten gateway output consumed by engine config adapters.
That downstream credential is distinct from the AWF capability.

Adapters consuming mcpg's rewritten output MUST keep the client-facing
`Authorization` value runtime-only: they must not resolve it while generating
configuration or persist the resolved credential under `GITHUB_WORKSPACE` (or
any other agent-readable path). The AWF upstream contract cannot enforce this
requirement on the downstream output/converter path.

When GitHub access is configured, the compiler supplies the shared gateway
contract (`AWF_ENCLAVE_MCP_GATEWAY_CONTAINER`, `AWF_ENCLAVE_MCP_GATEWAY_ENDPOINT`, and
`AWF_ENCLAVE_MCP_GATEWAY_IDENTITY`) plus a distinct
`AWF_ENCLAVE_GITHUB_MCP_AGENT_ID`. The compiler configures that identity in
mcpg `gateway.agentIds` and restricts it with `gateway.agentPolicies` to the
`github` server, `agent.tools.github.allowed` (or the legacy marker's fixed
`list_issues`/`issue_read` pair), and the trusted enclave repository catalog
named in `agent.tools.github.allowedRepos`:

- `list_issues`
- `issue_read` with method `get`
- `issue_read` with method `get_comments`

AWF itself only validates the closed `agent.tools.github` contract — that
`allowed` is a non-empty subset of the two supported tools, that
`allowedRepos` is a non-empty list of exact `owner/repository` slugs each
present in this same agent entry's own `repos` list (not the run-wide merged
catalog shared with the script executor), and that `minIntegrity` (when set)
is one of `none`, `unapproved`, `approved`, or `merged` — and wires the shared
gateway connection. The legacy `agent.github.cli: issues-read-v1` marker has
no `allowedRepos` field of its own; its repository scope comes entirely from
the compiler-defined trusted catalog baked into that fixed marker, not from
anything AWF validates. Repository and integrity enforcement live entirely in
the compiler-created, enclave-specific mcpg identity; AWF never broadens or
replaces that policy.

AWF stores the enclave identity in a mode-0600 private file, removes it from
the host environment, and gives each invocation a read-only private copy. The
enclave sends the identity directly as `Authorization` to
`http://172.31.0.40:8080/mcp/github`. The shared toolchain includes `gh`, but the
enclave receives no GitHub CLI credentials or direct GitHub network route;
GitHub reads must use the repository-scoped MCP tools. Tool presence is not a
security boundary. Before primary-agent work begins, AWF initializes
the endpoint and fails closed unless `tools/list` advertises exactly the
configured `allowed` tools — no more, no fewer.

This mcpg identity lasts for the job rather than one invocation. Its repository
policy therefore covers the union of trusted repositories configured for the
enclave agent; it is not independently expired, revoked, or narrowed to the
repository assigned to a particular invocation. This is an explicit tradeoff
of direct shared-mcpg connectivity. AWF's per-invocation process, seed,
admission, shared-ledger debit, finite output schema, and timing controls remain
in force.

### 14.4 Shared ledger and disclosure

Script and agent calls debit the same live per-repository balance and share one AWF-owned admission lane. Switching executor kinds never resets or forks the ledger.

Repository sensitivity selects the response schema and per-run disclosure policy:

| Sensitivity | Per-run budget | Response schema |
|-------------|----------------|-----------------|
| `trusted` | Unmetered | Structured schemas, including free-form `string` nodes |
| `public` | Unmetered | Finite schemas only |
| `internal` | 64 bits | Finite schemas only |
| `confidential` | 8 bits | Finite schemas only |
| `sealed` | 0 bits | No invocation can be admitted |

The `trusted` class is intended only for repositories whose content may be
returned to the primary agent without confidentiality accounting. It permits
an exact `{ "type": "string" }` schema node at any otherwise valid schema
position. Strings remain bounded by `maxOutputBytes` and the global 8192-byte
result ceiling. The schema remains strict and structured: floats, optional
fields, extra properties, `$ref`, recursion, regex schemas, and untagged unions
are unsupported. Every other sensitivity rejects a schema containing a
free-form `string` node before launching an enclave.

`enclave_run_agent` necessarily sends repository-derived content to the configured model provider through the dedicated API proxy. The ledger bounds what the **calling agent** learns; it does not bound what the **provider** sees.

### 14.5 Validation coverage

Legacy bounded smoke and runtime-matrix workflow assets have been removed from the owned surface. Until a unified gh-aw enclave smoke workflow exists, local coverage remains unit-focused:

- `src/services/enclave-mcp-service.test.ts`
- `src/services/enclave-agent-service.test.ts`
- `src/enclave/script-runner-spec.test.ts`
- `src/enclave/agent-runner-spec.test.ts`
- `src/enclave/manager.test.ts`
- `src/enclave/mcp-server.test.ts`
- `src/enclave/agent-mcp-server.test.ts`

See [Unified Enclave Architecture](enclaves-architecture.md) for the operator-facing summary.

## Normative References

- [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119) — Key words for use in
  RFCs to Indicate Requirement Levels
- `docs/awf-config.schema.json` — Machine-readable JSON Schema for
  configuration documents (normative)

## Runtime JSONL Schemas

AWF emits structured JSONL artifact files at runtime. Most record types have
a corresponding JSON Schema in the `schemas/` directory; opt-in diagnostic
formats are documented inline in this spec instead:

| Schema | JSONL file | Description |
|--------|------------|-------------|
| [`schemas/audit.schema.json`](../schemas/audit.schema.json) | `audit.jsonl` | L7 HTTP/HTTPS traffic decisions (allowed/denied) from the Squid proxy |
| [`schemas/token-usage.schema.json`](../schemas/token-usage.schema.json) | `token-usage.jsonl` | Per-API-call token usage records from the api-proxy sidecar |
| [`schemas/otel-span.schema.json`](../schemas/otel-span.schema.json) | `otel.jsonl` | OpenTelemetry span records emitted by the local file exporter |
| [`schemas/cli-proxy-access.schema.json`](../schemas/cli-proxy-access.schema.json) | `access.jsonl` (cli-proxy) | CLI proxy request audit records |
| *(inline, see §13.2)* | `token-diag.jsonl` | Model alias resolution steps and diagnostic events (opt-in via `apiProxy.logging.debugTokens`) |
| *(inline, see §13.6)* | `blocked-request-diag.jsonl` | Body-shape diagnostics for guard-blocked requests (opt-in via `apiProxy.diagnostics.captureBlockedRequests`) |

### Versioning

Schema files do not carry an independent version. The repository release
tag serves as the version:

- The `$id` field in each schema resolves to a stable release download URL.
- Each JSONL record includes a `_schema` wire-format field encoding the
  record type and AWF version (e.g., `"_schema": "audit/v0.26.0"`).
- Consumers SHOULD use a prefix match (`_schema.startsWith("audit/")`)
  rather than an exact match to handle future versions gracefully.

### Published locations

**Versioned (release assets):**
```
https://github.com/github/gh-aw-firewall/releases/download/<tag>/awf-config.schema.json
https://github.com/github/gh-aw-firewall/releases/download/<tag>/audit.schema.json
https://github.com/github/gh-aw-firewall/releases/download/<tag>/token-usage.schema.json
https://github.com/github/gh-aw-firewall/releases/download/<tag>/otel-span.schema.json
https://github.com/github/gh-aw-firewall/releases/download/<tag>/cli-proxy-access.schema.json
```

**Latest (main branch):**
```
https://raw.githubusercontent.com/github/gh-aw-firewall/main/docs/awf-config.schema.json
https://raw.githubusercontent.com/github/gh-aw-firewall/main/schemas/audit.schema.json
https://raw.githubusercontent.com/github/gh-aw-firewall/main/schemas/token-usage.schema.json
https://raw.githubusercontent.com/github/gh-aw-firewall/main/schemas/otel-span.schema.json
https://raw.githubusercontent.com/github/gh-aw-firewall/main/schemas/cli-proxy-access.schema.json
```

## Informative References

- [docs/arc-dind.md](arc-dind.md) — ARC/DinD split-filesystem architecture, sysroot
  staging, and end-to-end configuration examples
- [docs/environment.md](environment.md) — Usage guide for environment
  variables
- [docs/authentication-architecture.md](authentication-architecture.md) —
  Credential isolation architecture and diagrams
- [docs/api-proxy-sidecar.md](api-proxy-sidecar.md) — API proxy sidecar
  configuration including OIDC authentication for Azure OpenAI
- [schemas/README.md](../schemas/README.md) — JSONL schema directory with
  validation examples and versioning policy
