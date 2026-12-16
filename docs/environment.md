# Environment Variables

For mount destinations, service identities, host modes and runtime-specific
sharing, see the [Filesystem Sharing Contract](filesystem-sharing-contract.md).

## Host configuration: `AWF_CONFIG`

Set `AWF_CONFIG` in the host environment to a complete AWF configuration
document as JSON text, without creating a file or consuming stdin:

```bash
AWF_CONFIG='{"network":{"allowDomains":["github.com"]}}' \
  awf -- curl https://api.github.com
```

This source accepts JSON only, not YAML or base64. It uses the same schema,
validation, and configuration mapping as `--config`. An unset, empty, or
whitespace-only variable is ignored.

Explicit `--config <path>` or `--config -` selects the file or stdin instead
of `AWF_CONFIG`; the documents are not merged, and the environment document
is not parsed in that case. Explicit CLI flags override values in the
selected document, and AWF defaults supply any remaining values.
Invalid JSON or invalid configuration aborts before agent startup with a
diagnostic identifying `AWF_CONFIG`, without echoing its contents.

Use this variable for **non-secret configuration only**. Keep API keys,
tokens, and other credentials in their existing dedicated environment
variables or credential mechanisms, not inside `AWF_CONFIG`.
`AWF_CONFIG` is host-only and is not forwarded to the agent, including through
`--env-all`, `--env`, or `--env-file`.
This is a host configuration source, distinct from `--env` and `--env-file`,
which configure the agent's environment. When using `sudo`, ensure
`AWF_CONFIG` is preserved, for example with `sudo --preserve-env=AWF_CONFIG awf`.

### GitHub Actions example

With AWF already installed:

```yaml
- name: Run with JSON configuration
  env:
    AWF_CONFIG: >-
      {"network":{"allowDomains":["github.com"]},"logging":{"logLevel":"info"}}
  run: sudo --preserve-env=AWF_CONFIG awf -- curl https://api.github.com
```

## Docker agent output: `AWF_JWT_MASK_ONLY`

By default, AWF masks suspected GitHub tokens and JWTs in the Docker agent's
stdout and stderr and stops the container (often exit 143). This includes
tool results printed by the engine, such as signed Linear upload URLs in PR
comments, even when the model did not generate the text.

To mask JWTs without stopping the container, set `AWF_JWT_MASK_ONLY=1` in
the host environment that launches AWF, not in the agent's `--env` options:

```bash
# Preserve the host setting through sudo; add it to any existing --preserve-env list.
AWF_JWT_MASK_ONLY=1 sudo --preserve-env=AWF_JWT_MASK_ONLY awf --allow-domains api.github.com -- gh pr view 123 --comments
```

This applies to **all JWT matches**, including real credentials, not just
signed URLs. GitHub token matches still trigger masking and a stop. Any value
other than `1` keeps the default behavior.

## Usage

```bash
# Pass specific variables
awf -e MY_API_KEY=secret 'command'

# Pass multiple variables
awf -e FOO=1 -e BAR=2 'command'

# Pass all host variables (development only)
awf --env-all 'command'

# Read variables from a file
awf --env-file /tmp/runtime-paths.env 'command'

# Combine file and explicit overrides (--env takes precedence over --env-file)
awf --env-file /tmp/runtime-paths.env -e MY_VAR=override 'command'
```

## Default Behavior

When using `sudo -E`, these host variables are automatically passed: `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_PERSONAL_ACCESS_TOKEN`, `USER`, `TERM`, `HOME`, `XDG_CONFIG_HOME`, `CHROME_CONFIG_HOME`.

GitHub Actions supplies `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` when the job grants `id-token: write`. Never print or inspect either value. AWF excludes them from the agent environment. It forwards them directly to the API-proxy sidecar when `AWF_AUTH_TYPE=github-oidc`, and also when `GH_AW_OTLP_WORKLOAD_IDENTITY` is set to enable OIDC workload identity for the OTLP trace exporter (`buildOtelEnv()` in `src/services/api-proxy-env-config.ts`).

The following are always set/overridden: `PATH` (container values).

**Temporary directory:** Compose agents default `TMPDIR` to their writable,
private `/tmp`, rather than inheriting the host value through `--env-all`.
AWF warns when it discards a non-default host `TMPDIR`, unless an explicit
sandbox value or `--exclude-env TMPDIR` already expresses that choice.
The host `TMPDIR` still controls AWF's host-side temporary files. To use a
different sandbox temp directory, set `TMPDIR` explicitly with `--env-file`
or `--env`; that path must exist and be writable inside the sandbox.

**Chromium configuration (Compose Docker/chroot and gVisor):** Unless a nonempty
`CHROME_CONFIG_HOME` is supplied, the entrypoint tries to create a unique mode-`0700`
directory at `/tmp/awf-chromium.*` as the command user. If creation fails, the
command still starts without an AWF override. If Chromium needs writable storage
on such a runner, set `CHROME_CONFIG_HOME` explicitly as described below.
The default directory uses sandbox-private
tmpfs storage, removed when the container stops, not host `/tmp`. Chromium's
Crashpad database uses this default config root even when Playwright supplies a
temporary `--user-data-dir`. No host Chrome configuration or credentials are
copied. `XDG_CONFIG_HOME` remains unchanged for other tools; Chromium uses the
more specific `CHROME_CONFIG_HOME`.

`CHROME_CONFIG_HOME` from `--env` takes precedence over `--env-file`, which
takes precedence over the host value. A nonempty value is preserved, not cleaned up by AWF, and must
be an absolute directory writable inside the sandbox. The entrypoint creates
the directory if needed and checks an actual temporary-directory create/remove
as the command user; an unusable override fails startup with an actionable
diagnostic rather than silently falling back. For example, use
`--env CHROME_CONFIG_HOME=/tmp/my-browser-config`. This grants no additional
mount access. Host executable/install paths remain read-only, including a
covering home `.config` bind when a protected child cannot be mounted safely.
Other tools needing writable sibling state must use their own narrowly scoped
runtime-state settings if AWF cannot [reserve the protected subtree](filesystem-sharing-contract.md).
This entrypoint default does not establish support for sbx, NVX, or Cloud
Hypervisor browser configuration.

### Self-hosted runner home directory support

AWF derives the effective home directory at runtime from the host environment (`$HOME`, with sudo-aware handling), not from a hardcoded `/home/runner` path.

This means self-hosted Linux runners with non-standard service-account homes are supported, as long as `$HOME` is set correctly before invoking `awf`.

For Compose agents on runners with an NFS or shared home, use `--home <path>`
to select an existing, runner-writable, job-scoped directory on local disk:

```bash
job_home="$(mktemp -d /var/tmp/awf-home.XXXXXX)"
awf --home "$job_home" --allow-domains github.com -- copilot
# Remove "$job_home" after collecting this job's outputs.
```

AWF uses this path for the agent's `HOME`, allowlisted home-directory mount
sources, and credential-mask destinations. It does not change the host process's
`HOME`, copy the runner's caches, credentials, or Copilot history, or mount the
entire selected directory. The resolved directory must be owned by the invoking
user (or by root or `SUDO_UID` when running as root) and must not be writable by
group or other users. Provision required tools in system paths or the
selected home's allowlisted tool directories. Copilot session state remains
bound to this run's session directory (`--session-state-dir` /
`AWF_SESSION_STATE_DIR` when configured). `--home` takes precedence over
environment-supplied `HOME`; any `chroot.identity.home` must match.
External microVM runtimes and ARC/DinD sysroot staging reject this option.

Permission failures preparing home paths or inspecting credential masks fail
closed and identify the path. On NFS, root-squash can deny root access even
when the runner user can write; use a local job home rather than disabling
credential masks. Masks for files confirmed absent are omitted without
creating placeholder credential files on the host; permission errors are
never treated as absence.

The gh-aw `copy_copilot_session_state.sh` collector is maintained in
`github/gh-aw`, not AWF. It must collect only the current run's session directory,
without falling back to the runner's global `$HOME/.copilot/session-state`;
that upstream change is tracked by [github/gh-aw#76904](https://github.com/github/gh-aw/issues/76904).

For Docker/gVisor Compose agents whose effective home is on **root-squashed NFS**,
AWF stages allowlisted home tool directories in its local, disposable chroot
home instead of bind-mounting them from NFS. Credential stores are excluded
before copying; Docker does not create credential-mask mountpoints in the real
home. The runner user must be able to read the tool state. No sudo or home
ownership changes are required.
Allowlisted tool roots must be real directories, not symlinks; symlinks within
them are preserved without copying their targets.

Use a private `--work-dir` on a **local filesystem outside the NFS home**,
writable by the runner and accessible to the Docker daemon (the default
`/tmp/awf-*` normally meets this requirement). Allow enough space for the
allowlisted tool caches and installations, including any runner tool cache
under the home directory. Home-state changes in the sandbox
are discarded at cleanup rather than written back to NFS; configured session
state and log directories remain separate live mounts. Workspace, tool-cache
sources outside the home, custom mount, session-state, and log sources must
still be accessible to Docker; use local workspace/log storage when NFS denies
Docker access.
This automatic staging does not apply to ARC/DinD or non-compose runtimes. Using
`--home` selects a job-scoped home without copying the runner's tool state or
credentials.

Variables from `--env` flags override other environment values, except the home
identity selected by `--home`.

**Proxy variables set automatically:** `HTTP_PROXY`, `HTTPS_PROXY`, and `https_proxy` always point to Squid (`http://172.30.0.10:3128` by default). curl and wget ignore uppercase `HTTP_PROXY` for plain HTTP. Standard Compose agents leave `http_proxy` unset and rely on iptables DNAT. Network-isolated Compose agents have no DNAT fallback, so AWF also sets `http_proxy` to the same Squid URL.

## Security Warning: `--env-all`

Using `--env-all` passes all host environment variables to the container, which creates security risks:

1. **Credential Exposure**: All variables (API keys, tokens, passwords) are written to `/tmp/awf-<timestamp>/docker-compose.yml` in plaintext
2. **Log Leakage**: Sharing logs or debug output exposes sensitive credentials
3. **Unnecessary Access**: Extra variables increase attack surface (violates least privilege)
4. **Accidental Sharing**: Easy to forget what's in your environment when sharing commands

**Excluded variables** (even with `--env-all`): `PATH`, `PWD`, `OLDPWD`, `SHLVL`, `_`, `SUDO_*`, `ACTIONS_RUNTIME_TOKEN`, `ACTIONS_RESULTS_URL`, `ACTIONS_ID_TOKEN_REQUEST_URL`, and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`. Actions OIDC variables are forwarded directly to the api-proxy sidecar in `github-oidc` mode, and also when `GH_AW_OTLP_WORKLOAD_IDENTITY` is configured for OTLP exporter workload identity; they are never forwarded to the agent.

`--env-all` is not a safe way to troubleshoot authentication. Do not expose Actions OIDC request variables to the agent to support HTTP MCP `auth.type: github-oidc`: gh-aw launches mcpg separately from a runner-owned step. [github/gh-aw#50053](https://github.com/github/gh-aw/issues/50053), which tracked that boundary and existing-lock compatibility, is resolved by [github/gh-aw#50054](https://github.com/github/gh-aw/pull/50054). The [Auth Doctor Updater workflow](../.github/workflows/auth-doctor-updater.md) audits this guidance without running credential probes.

**Unmounted `RUNNER_TEMP` paths:** `--env-all` drops any host variable whose value is an absolute path strictly inside `$RUNNER_TEMP` that no agent mount covers (for example setup-uv's `UV_CACHE_DIR=$RUNNER_TEMP/setup-uv-cache` and `UV_PYTHON_INSTALL_DIR=$RUNNER_TEMP/uv-python-dir`), logging each at debug level. Tools then fall back to their defaults under the allowlisted `$HOME/.cache` and `$HOME/.local`. Paths under mounted subtrees such as `$RUNNER_TEMP/gh-aw` are kept, and an explicit `--env VAR=...` still overrides the filter.

**Proxy variables:** `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy`, `https_proxy`, `NO_PROXY`, `no_proxy`, `ALL_PROXY`, and `FTP_PROXY` (all case variants) from the host are **excluded from container passthrough** when using `--env-all`. The firewall sets its own proxy variables pointing to Squid inside the container. However, host proxy variables **are read** for upstream proxy auto-detection — if the host has `https_proxy`/`http_proxy` set, AWF configures Squid to chain outbound traffic through that corporate proxy (see [Upstream Proxy Support](#upstream-corporate-proxy-support)).

## `--env-file` Support

`--env-file <path>` reads environment variables from a file and injects them into the agent container. This is useful when variables are written to a file rather than exported into the current shell (e.g., step outputs from earlier GitHub Actions steps).

**File format:**
- One `KEY=VALUE` pair per line
- Lines starting with `#` are comments and are ignored
- Blank lines are ignored
- Values are taken literally (no quote stripping, no variable expansion)

**Precedence (lowest → highest):**
1. Built-in framework variables (proxy, DNS, etc.)
2. `--env-all` host variables
3. `--env-file` variables
4. `--env` / `-e` explicit variables (highest priority)

**Excluded variables** in `--env-file` (same list as `--env-all`): `PATH`, `PWD`, `HOME`, `SUDO_*`, Actions runtime credentials, etc. Explicit `--env` cannot override credential exclusions.

**Example use case — Safe Outputs MCP:**
```bash
# Step output written to a file by the compiler
echo "GH_AW_SAFE_OUTPUTS_CONFIG_PATH=/tmp/config.json" >> /tmp/runtime-paths.env

# AWF picks it up via --env-file
awf --env-file /tmp/runtime-paths.env --allow-domains github.com -- agent-command
```

## Azure Foundry decision and OpenAI-compatible endpoints

Set `FOUNDRY_API_TARGET` to your resource hostname (for example
`my-resource.services.ai.azure.com`), and supply `FOUNDRY_API_KEY`
in the host environment or AWF's `--env`/`--env-file`
inputs. AWF sends the credential only to the API-proxy sidecar and automatically
adds the configured resource hostname to the allowlist; it does not allowlist
all Azure resources. No separate agent engine is required to make a decision call.

The agent receives `FOUNDRY_BASE_URL=http://172.30.0.30:10005` (with the
appropriate sidecar address for its sandbox). The adapter defaults to the
resource root, preserving native Decision-1 and OpenAI-compatible paths.
For example, with credentials already exported in the trusted host shell:

```bash
sudo --preserve-env=FOUNDRY_API_TARGET,FOUNDRY_API_KEY awf -- \
  'curl --fail-with-body --silent --show-error \
    "$FOUNDRY_BASE_URL/providers/microsoft/v1/systemone" \
    -H "Content-Type: application/json" \
    --data-binary @decision-request.json'
```

`decision-request.json` contains the deployment name in `model`, the input
`state`, and typed `questions`, following the
[Decision-1 API documentation](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision).
No authentication header is needed inside the sandbox. To use OpenAI-compatible
APIs instead, call `$FOUNDRY_BASE_URL/openai/v1/chat/completions`. An optional
`FOUNDRY_API_BASE_PATH` prefixes upstream requests; when configured, send paths
relative to that prefix (or already containing it), not a duplicate prefix.

`FOUNDRY_ENTRA_TOKEN` authentication is disabled to avoid exposing token fragments
through shared Authorization-header debug logging. Token-only configuration
does not enable the adapter. The adapter does not perform token exchange, model
discovery, or billable startup probes.

Only HTTP `POST` inference requests are forwarded: the native Decision-1 path
above and `chat/completions`, `completions`, `embeddings`, and `responses` under
the resource root, `/v1`, `/openai`, `/openai/v1`, or the configured base path.
Deployment-scoped variants (`deployments/<name>/<inference-path>`) are also
supported under those prefixes. Other routes, methods, and WebSocket upgrades
are rejected before credential injection.

Responses with `usage.input_tokens`/`output_tokens` or
`usage.prompt_tokens`/`completion_tokens` are recorded in `token-usage.jsonl`
with provider `foundry`, including zero-output-token classification calls.
For AI-credit accounting, supply your deployment's rates through the existing
`apiProxy.modelPricingCatalog` under provider `foundry`, covering both the
deployment name and the response's underlying model name when different.
Alternatively, a decision-only run can use the existing fallback:

```yaml
apiProxy:
  defaultAiCreditsPricing:
    input: 0.042
    output: 0
```

These example rates are USD per million tokens; verify your deployment's current
rates. Fallback pricing applies to **all otherwise unpriced models** in the run.
Without matching catalog rates or a configured fallback, token counts are still
logged, but unpriced usage is excluded from AI-credit totals. See the
[pricing configuration](awf-config-spec.md#1032-default-ai-credits-pricing-fallback).
Confidence gates and decision frontmatter belong to the gh-aw compiler, not AWF.

## Best Practices

✅ **Use `--env` for specific variables:**
```bash
sudo awf --allow-domains github.com -e MY_API_KEY="$MY_API_KEY" 'command'
```

✅ **Use `sudo -E` for auth tokens:**
```bash
sudo -E awf --allow-domains github.com 'copilot --prompt "..."'
```

⚠️ **Use `--env-all` only in trusted local development** (never in production/CI/CD)

❌ **Avoid `--env-all` when:**
- Sharing logs or configs
- Working with untrusted code
- In production/CI environments

## AI-credit hard cap (operator only)

Set `AWF_AI_CREDITS_HARD_CAP` in the **host environment** before invoking AWF
to lower or raise the per-run AI-credit ceiling (default: 10,000). Preserve it
when using sudo, for example `sudo --preserve-env=AWF_AI_CREDITS_HARD_CAP awf ...`.
Only positive finite numbers are accepted; missing, empty, invalid, zero,
negative, or non-finite values keep the default. The guard always remains active.
AWF forwards this variable only to the api-proxy, not the agent, even with
`--env-all`; `--env` and `--env-file` do not configure it. A positive
`apiProxy.maxAiCredits` can impose a lower budget but cannot raise the hard cap.
See [AI-credit hard cap](api-proxy-sidecar.md#ai-credit-hard-cap) for details.

## Provider-neutral API key (API proxy)

Set `AWF_AGENT_API_KEY` and `AWF_AGENT_API_PROVIDER` in the **host environment**
to supply a BYO-endpoint key without changing its secret name when switching
engines. The API proxy is always enabled; the deprecated `--enable-api-proxy`
flag is not needed. AWF resolves the key before starting the sidecar; only the
selected provider receives it.

| `AWF_AGENT_API_PROVIDER` | Native variable (takes precedence when non-empty) |
|---|---|
| `openai` (Codex/OpenAI-compatible clients) | `OPENAI_API_KEY` |
| `anthropic` (Claude) | `ANTHROPIC_API_KEY` |
| `copilot` (Copilot BYOK) | `COPILOT_PROVIDER_API_KEY` |
| `gemini` | `GEMINI_API_KEY` |
| `vertex` | `GOOGLE_API_KEY` |

```bash
export AWF_AGENT_API_PROVIDER=openai
export AWF_AGENT_API_KEY="$AGENT_API_KEY"
sudo -E awf --allow-domains api.openai.com 'codex exec "..."'
```

Provider names are case-insensitive. A non-empty neutral key requires an explicit
supported provider; AWF does not infer it from the command or endpoint, and does
not distribute it to other providers. Endpoint configuration is unchanged.
For Copilot this is a **provider API key**, not a `COPILOT_GITHUB_TOKEN`.

The API proxy cannot be disabled. Both `AWF_AGENT_API_KEY` and the compiler's
`AGENT_API_KEY` source variable are excluded from the agent environment,
including `--env-all`, `--env`, and `--env-file` passthrough. Supply the key on
the host, not through agent environment flags. The agent receives the existing
provider-specific placeholders and proxy URLs.

The workflow-level `AGENT_API_KEY` secret declaration and mapping for the selected
`engine.id` belong to the gh-aw compiler; this AWF alias does not change compiler
validation or reusable workflow secret declarations.

## Copilot tool images (API proxy)

AWF runs Copilot in offline BYOK mode through the API proxy, including when
using `COPILOT_GITHUB_TOKEN`. AWF defaults `COPILOT_PROVIDER_VISION=true` so
images returned by tools (for example, viewing a PNG) reach vision-capable models.
This setting requires **Copilot CLI 1.0.106 or later**; older versions do not
support it. For gh-aw workflows, ensure the compiler's `DefaultCopilotVersion`
or the workflow's Copilot version override selects 1.0.106 or later.

An explicit value supplied through `--env`, `--env-file`, or `--env-all` takes
precedence. For example, use `--env COPILOT_PROVIDER_VISION=false` to disable
vision for a text-only provider.

## `COPILOT_GITHUB_TOKEN` and Classic PAT Compatibility

When `COPILOT_GITHUB_TOKEN` is set in the host environment, AWF injects it into the agent container so the Copilot CLI can authenticate against the GitHub Copilot API.

### ⚠️ Classic PAT + `COPILOT_MODEL` Incompatibility (Copilot CLI 1.0.21+)

Copilot CLI 1.0.21 introduced a startup model validation step: when `COPILOT_MODEL` is set, the CLI calls `GET /models` before executing any task. **This endpoint does not accept classic PATs** (`ghp_*` tokens), causing the agent to fail at startup with exit code 1 — before any useful work begins.

**Affected combination:**
- `COPILOT_GITHUB_TOKEN` is a classic PAT (prefixed with `ghp_`)
- `COPILOT_MODEL` is set in the agent environment (e.g., via `--env COPILOT_MODEL=...`, `--env-file`, or `--env-all`)

**Unaffected:** Workflows that do not set `COPILOT_MODEL` are not affected — the `/models` validation is only triggered when `COPILOT_MODEL` is set.

**AWF detects this combination at startup** and emits a `[WARN]` message:
```
⚠️  COPILOT_MODEL is set with a classic PAT (ghp_* token)
   Copilot CLI 1.0.21+ validates COPILOT_MODEL via GET /models at startup.
   Classic PATs are rejected by this endpoint — the agent will likely fail with exit code 1.
   Use a fine-grained PAT or OAuth token, or unset COPILOT_MODEL to skip model validation.
```

**Remediation options:**
1. Replace the classic PAT with a **fine-grained PAT** or **OAuth token** (these are accepted by the `/models` endpoint). Since [PR #8038](https://github.com/github/gh-aw-firewall/pull/8038), fine-grained PATs (`github_pat_*`) always authenticate to every Copilot target (github.com, GHEC, GHES, Business) with the standard `Bearer` prefix. Classic PATs/OAuth tokens use `token` on enterprise and business targets, while GHEC data-residency targets use `Bearer` — see [docs/auth-matrix.md](auth-matrix.md#auth-header-prefix-rules).
2. Remove `COPILOT_MODEL` from the agent environment to skip model validation entirely.

## OpenAI WIF environment notes

When using OpenAI native Workload Identity Federation (`AWF_AUTH_TYPE=github-oidc`, `AWF_AUTH_PROVIDER=openai`), the API proxy exchanges the GitHub OIDC token for an OpenAI access token. AWF supports:

- `AWF_AUTH_OPENAI_IDENTITY_PROVIDER_ID` (required)
- `AWF_AUTH_OPENAI_SERVICE_ACCOUNT_ID` (required)
- `AWF_AUTH_OIDC_AUDIENCE` (optional; defaults to `https://api.openai.com/v1`)

The two OpenAI IDs are consumed by the sidecar and excluded from the agent environment. `AWF_AUTH_OIDC_AUDIENCE` configures the audience used by the sidecar. See [auth-matrix.md](auth-matrix.md#openai-native-workload-identity-federation).

## Anthropic WIF environment notes

When using Anthropic Workload Identity Federation (OIDC exchange in the API proxy), AWF supports:

- `AWF_AUTH_ANTHROPIC_FEDERATION_RULE_ID`
- `AWF_AUTH_ANTHROPIC_ORGANIZATION_ID`
- `AWF_AUTH_ANTHROPIC_SERVICE_ACCOUNT_ID`
- `AWF_AUTH_ANTHROPIC_WORKSPACE_ID` (optional)
- `AWF_AUTH_ANTHROPIC_TOKEN_URL` (optional override; defaults to `https://api.anthropic.com/v1/oauth/token`)

### Credential precedence warning

Anthropic SDK credential precedence favors `ANTHROPIC_API_KEY` ahead of federation configuration.
If both are set in the same runtime, the API key can silently shadow WIF/OIDC auth.

In AWF API-proxy mode this is mitigated by placeholder values (`sk-ant-placeholder-key-for-credential-isolation`) in the
agent container, but avoid setting a real `ANTHROPIC_API_KEY` alongside WIF variables in the
same process.

## Gemini CLI compatibility (API proxy)

| Gemini CLI version | Status with `--enable-api-proxy` | Notes |
|--------------------|----------------------------------|-------|
| ≤ 0.43.x | Supported | `GOOGLE_GEMINI_BASE_URL` selects API-key auth directly. |
| ≥ 0.44.0 (incl. 0.55.1) | Supported | Without a pinned auth type the CLI maps `GOOGLE_GEMINI_BASE_URL` to its unsupported `gateway` auth type and exits 41 with `Invalid auth method selected.` ([gemini-cli#27550](https://github.com/google-gemini/gemini-cli/issues/27550)). AWF pins `security.auth.selectedType` to `gemini-api-key` via `GEMINI_CLI_SYSTEM_SETTINGS_PATH`, so these versions run normally and no CLI downgrade is needed. |

The pinned settings file lives at `/etc/awf/gemini-cli/settings.json` inside the Compose agent's chroot, in a root-owned, read-only named volume initialized before agent startup. Gemini requires secure ownership and permissions on every ancestor; settings beneath the writable runner home are rejected. The home remains writable and the host's `~/.gemini` directory is never modified by this system-settings staging. The file is not staged for non-Compose backends, Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=true`), or Google-account (`GOOGLE_GENAI_USE_GCA=true`) runs, whose auth types the CLI resolves before the `gateway` branch. See [api-proxy-sidecar.md](api-proxy-sidecar.md#gemini-cli-exits-41-with-invalid-auth-method-selected).

## Internal Environment Variables

The following environment variables are set internally by the firewall and used by container scripts:

| Variable | Description | Example |
|----------|-------------|---------|
| `HTTP_PROXY` | Squid forward proxy for HTTP traffic | `http://172.30.0.10:3128` |
| `http_proxy` | Lowercase HTTP alias for network-isolated Compose agents | `http://172.30.0.10:3128` |
| `HTTPS_PROXY` | Squid forward proxy for HTTPS traffic (explicit CONNECT) | `http://172.30.0.10:3128` |
| `https_proxy` | Lowercase alias for tools that only check lowercase (e.g., Yarn 4, undici) | `http://172.30.0.10:3128` |
| `SQUID_PROXY_HOST` | Squid proxy hostname (for tools needing host separately) | `squid-proxy` |
| `SQUID_PROXY_PORT` | Squid proxy port | `3128` |
| `AWF_DNS_SERVERS` | Comma-separated list of trusted DNS servers | `8.8.8.8,8.8.4.4` |
| `AWF_CHROOT_ENABLED` | Whether chroot mode is enabled | `true` |
| `AWF_HOST_PATH` | Host PATH passed to chroot environment | `/usr/local/bin:/usr/bin` |
| `AWF_SESSION_STATE_DIR` | Directory for Copilot CLI session state output (equivalent to `--session-state-dir`) | *(unset)* |
| `AWF_DIND` | Operator hint that AWF is running in a split runner/daemon (ARC/DinD) filesystem. Set to `1` to trigger the DinD warning when `--docker-host-path-prefix` is missing. See [arc-dind.md](arc-dind.md). | `1` |
| `AWF_SKIP_CAP_DROP` | Last-resort escape hatch: set to `1`, `true`, or `yes` to remove every `cap_drop` directive from generated Docker Compose configurations, including `ALL` on otherwise capability-free proxy services. Normally AWF filters only capabilities unavailable to the Docker daemon. | `1` |
| `NO_PROXY` | Domains bypassing Squid (host access mode) | `localhost,host.docker.internal` |

**Note:** Most of these are set automatically based on CLI options and should not be overridden manually. `AWF_SESSION_STATE_DIR` is an exception — it is the environment-variable equivalent of `--session-state-dir` and can be set by users to configure a predictable session-state output path. `AWF_SKIP_CAP_DROP` is a host-side emergency escape hatch, not a normal user configuration option.

## GitHub Actions `setup-*` Tool Availability

Tools installed by GitHub Actions `setup-*` actions (e.g., `astral-sh/setup-uv`, `actions/setup-node`, `ruby/setup-ruby`, `actions/setup-python`) are **automatically available inside the AWF chroot**. This works by:

1. `setup-*` actions write their tool bin directories to the `$GITHUB_PATH` file.
2. AWF reads this file at startup and merges its entries (prepended, higher priority) into `AWF_HOST_PATH`.
3. The chroot entrypoint exports `AWF_HOST_PATH` as `PATH` inside the chroot, so tools like `uv`, `node`, `python3`, `ruby`, etc. resolve correctly.

This behavior was introduced in **awf v0.60.0** and is active automatically — no extra flags are required.

**Fallback behavior:** If `GITHUB_PATH` is not set (e.g., outside GitHub Actions or on self-hosted runners that don't set it), AWF uses `process.env.PATH` as the chroot PATH. If `sudo` has reset `PATH` before AWF runs and `GITHUB_PATH` is also absent, the tool's directory may be missing from the chroot PATH. In that case, invoke the tool via its absolute path or ensure `GITHUB_PATH` is set.

**Troubleshooting:** Run AWF with `--log-level debug` to see whether `GITHUB_PATH` is set and how many entries were merged:

```
[DEBUG] Merged 3 path(s) from $GITHUB_PATH into AWF_HOST_PATH
```

If you see instead:

```
[DEBUG] GITHUB_PATH env var is not set; skipping $GITHUB_PATH file merge …
```

the runner did not set `GITHUB_PATH`, and the tool's bin directory must already be in `$PATH` at AWF launch time.

## Token Usage Log in GitHub Actions

When AWF preserves an API-proxy token usage log in GitHub Actions, it exports its runner-visible path as `AWF_TOKEN_USAGE_LOG` via `$GITHUB_ENV`. Later workflow steps can read this variable to locate `token-usage.jsonl`; it is only set when the log file exists. See [ARC/DinD token usage guidance](arc-dind.md#locating-api-proxy-token-usage-logs).

## Debugging Environment Variables

The following environment variables control debugging behavior:

| Variable | Description | Default | Example |
|----------|-------------|---------|---------|
| `AWF_ONE_SHOT_TOKEN_DEBUG` | Enable debug logging for one-shot-token library | `off` | `1` or `true` |

### One-Shot Token Debug Logging

The one-shot-token library protects sensitive tokens (GITHUB_TOKEN, OPENAI_API_KEY, etc.) from environment variable inspection. By default, it operates silently. To troubleshoot token caching issues, enable debug logging:

```bash
# Enable debug logging
export AWF_ONE_SHOT_TOKEN_DEBUG=1

# Run AWF with sudo -E to preserve the variable
sudo -E awf --allow-domains github.com 'your-command'
```

When enabled, the library logs:
- Token initialization messages
- Token access and caching events
- Environment cleanup confirmations

**Note:** Debug output goes to stderr and does not interfere with command stdout. See `containers/agent/one-shot-token/README.md` for complete documentation.

## OpenTelemetry (OTEL) Environment Variables

AWF automatically forwards all `OTEL_*` environment variables and `COPILOT_OTEL_FILE_EXPORTER_PATH` into the agent container — no `--env-all` or explicit `--env` flags are required. This covers the full set of [OpenTelemetry SDK environment variables](https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/).

### Automatic forwarding

Any variable present in the host environment with the `OTEL_` prefix is passed through:

```bash
export OTEL_SERVICE_NAME=my-agent
export OTEL_EXPORTER_OTLP_ENDPOINT=https://otel.example.com
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer $MY_OTEL_TOKEN"
sudo -E awf -- agent-command
```

### Automatic OTLP endpoint allowlisting

AWF automatically allows the OTLP collector endpoint when `OTEL_EXPORTER_OTLP_ENDPOINT` (or a per-signal `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` / `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`) is set. Values are resolved from `--env` first, then `--env-file`, then the host environment, so you no longer need to pass `--allow-domains` for the collector. A debug log line (`--log-level debug`) records the allowed host and port.

Only the **exact hostname and endpoint port** parsed from the endpoint URL are allowed (no wildcard/subdomain expansion). Only `http://`/`https://` URLs are considered — malformed URLs, dangerous ports, and schemes AWF doesn't recognize (e.g. a bare gRPC `host:port` with no `http(s)://` prefix) are skipped and must still be configured separately if reachable over HTTP(S).

### Security: one-shot token protection for OTEL credentials

The following OTEL variables often carry bearer tokens or other credentials and are included in the one-shot token protection list (`AWF_ONE_SHOT_TOKENS`). They are cached on first access and removed from `/proc/self/environ`, preventing exfiltration by compromised subprocesses:

| Variable | Content |
|----------|---------|
| `OTEL_EXPORTER_OTLP_HEADERS` | Global auth headers (e.g. `Authorization=Bearer <token>`) |
| `OTEL_EXPORTER_OTLP_TRACES_HEADERS` | Per-signal auth headers |
| `OTEL_EXPORTER_OTLP_METRICS_HEADERS` | Per-signal auth headers |
| `OTEL_EXPORTER_OTLP_LOGS_HEADERS` | Per-signal auth headers |

### Security: compose snapshots

Audit and diagnostic compose snapshots hide environment values **by default**, using
`[REDACTED]`. One shared policy covers both snapshots, including `GH_AW_OTLP_ENDPOINTS`,
OTLP headers, complete endpoint URLs, and secrets in ordinary or newly introduced variables.

A small allowlist preserves only `true`/`false` for `AWF_CHROOT_ENABLED`, `AWF_DOH_ENABLED`,
`AWF_SSL_BUMP_ENABLED`, and `OTEL_SDK_DISABLED`, and `grpc`/`http/protobuf`/`http/json` for
global and per-signal `OTEL_EXPORTER_OTLP_*PROTOCOL` settings. Unexpected values under
these names are still hidden. Free-form identifiers, addresses, and paths are not exempt.

Variable names, service definitions, images, mounts, and networks remain available for
diagnosis, but other environment values previously visible in snapshots are no longer available.
This is snapshot redaction, not a change to environment forwarding or network policy.
It does not sanitize arbitrary credentials embedded outside the environment section.

The runtime compose file retains the original values so container startup and telemetry
export work unchanged; snapshots are not suitable for replay. Do not upload the runtime
file. Upgrading does not sanitize previously uploaded artifacts. If collector credentials
or job secrets were exposed, revoke or rotate them and remove the affected artifacts.

### Network requirements

- **OTLP/HTTP (`http/protobuf`, default):** Traffic goes through the Squid proxy on ports 80/443. The collector domain is [auto-allowed](#automatic-otlp-endpoint-allowlisting) from `OTEL_EXPORTER_OTLP_ENDPOINT` / `_TRACES_ENDPOINT` / `_METRICS_ENDPOINT` / `_LOGS_ENDPOINT`, so no `--allow-domains` flag is normally required:

  ```bash
  export OTEL_EXPORTER_OTLP_ENDPOINT=https://otel.example.com
  awf -- agent-command
  ```

- **OTLP/gRPC (port 4317):** gRPC clients typically do not respect `HTTP_PROXY` env vars, and port 4317 is not covered by AWF's iptables DNAT rules (only 80/443). Traffic to port 4317 hits the default DROP rule and is blocked. Use `http/protobuf` protocol instead:

  ```bash
  export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
  ```

- **File-based export (`COPILOT_OTEL_FILE_EXPORTER_PATH`):** Writes spans to a local file — no network access needed. AWF forwards this variable automatically. gh-aw uploads the file as an Actions artifact.

### Key OTEL variables by category

| Category | Variables |
|----------|-----------|
| **Sensitive (one-shot protected)** | `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_TRACES_HEADERS`, `OTEL_EXPORTER_OTLP_METRICS_HEADERS`, `OTEL_EXPORTER_OTLP_LOGS_HEADERS` |
| **Network-affecting** | `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, `OTEL_EXPORTER_OTLP_PROTOCOL` |
| **Safe / local config** | `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_SDK_DISABLED`, `OTEL_LOG_LEVEL`, `OTEL_PROPAGATORS`, `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER`, `OTEL_LOGS_EXPORTER`, `OTEL_EXPORTER_OTLP_TIMEOUT`, `OTEL_EXPORTER_OTLP_COMPRESSION` |
| **Copilot-specific** | `COPILOT_OTEL_FILE_EXPORTER_PATH` |

## Workflow-Scope Docker-in-Docker (`DOCKER_HOST`)

When a GitHub Actions workflow enables Docker-in-Docker (DinD) at the **workflow scope** — for example by starting a `docker:dind` service container and setting `DOCKER_HOST: tcp://localhost:2375` in the runner's environment — AWF handles the conflict automatically.

### What happens

AWF's container orchestration (Squid proxy, agent, iptables-init) must run on the **local** Docker daemon so that:
- bind mounts from the runner host filesystem work correctly,
- AWF's fixed subnet (`172.30.0.0/24`) and iptables DNAT rules are created in the right network namespace, and
- port binding expectations between containers are satisfied.

When `DOCKER_HOST` is set to a TCP address, AWF:

1. **Emits a warning** (not an error) informing you that the local socket will be used for AWF's own containers.
2. **Clears `DOCKER_HOST`** for all `docker` / `docker compose` calls it makes internally, so they target the local daemon.
3. **Forwards the original `DOCKER_HOST`** into the agent container's environment, so Docker commands run *by the agent* still reach the DinD daemon.

### Example workflow structure

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    services:
      dind:
        image: docker:dind
        options: --privileged
        ports:
          - 2375:2375
    env:
      DOCKER_HOST: tcp://localhost:2375
    steps:
      - uses: actions/checkout@v4
      - name: Run agent with AWF
        run: |
          # AWF warns about DOCKER_HOST but proceeds with local socket for its own containers.
          # The agent can run `docker build` / `docker run` and they will reach the DinD daemon
          # via the forwarded DOCKER_HOST inside the container.
          awf --allow-domains registry-1.docker.io,ghcr.io -- docker build -t myapp .
```

### Explicit socket override

If your local Docker daemon is at a non-standard Unix socket path, use `--docker-host`:

```bash
awf --docker-host unix:///run/user/1000/docker.sock \
    --allow-domains github.com \
    -- agent-command
```

This overrides the socket used for AWF's own operations. When combined with `--enable-dind`, AWF also mounts that Unix socket into the agent and sets the agent's `DOCKER_HOST` to the same value so in-agent `docker` commands use the matching socket by default.

### ARC / Kubernetes DinD sidecar pattern

On ARC self-hosted runners that expose Docker via a shared Unix socket volume instead of a TCP listener, set `DOCKER_HOST` to that Unix socket and enable DinD passthrough:

```yaml
env:
  DOCKER_HOST: unix:///var/run/docker.sock
steps:
  - name: Run agent with AWF
    run: |
      awf --enable-dind --allow-domains github.com -- docker ps
```

When `DOCKER_HOST` points to a Unix socket, AWF now uses that socket path for DinD exposure instead of assuming `/var/run/docker.sock`. If your runner uses a different socket path, AWF will honor it automatically. If you need an explicit override, `--docker-host unix:///path/to/docker.sock` also becomes the DinD socket exposed to the agent when `--enable-dind` is set, and AWF sets the agent's `DOCKER_HOST` to that same Unix URI.

### Split runner/daemon filesystem (--docker-host-path-prefix)

On ARC runners using the DinD sidecar pattern, the runner pod and the Docker daemon container have **separate filesystems**. The runner sees paths like `/home/runner/work/repo`, but the Docker daemon cannot resolve those paths because they don't exist in its mount namespace.

Use `--docker-host-path-prefix` to tell AWF how the runner's filesystem is visible to the Docker daemon:

```bash
awf --docker-host-path-prefix /host \
    --allow-domains github.com \
    -- agent-command
```

This prefixes all AWF-managed bind-mount source paths so the daemon can resolve them. For example, `/tmp` becomes `/host/tmp`, and `/home/runner/.cache` becomes `/host/home/runner/.cache`.

**Kernel virtual filesystems are excluded from prefixing.** Paths under `/dev`, `/sys`, and `/proc` are provided by the Docker daemon's own kernel and must not be prefixed. AWF handles this automatically.

**Shared `/tmp` staging for ARC + DinD.** When `--docker-host-path-prefix` points at a daemon-visible shared `/tmp` path, AWF automatically stages the invoking CLI binary plus `/etc/passwd`, `/etc/group`, and the generated chroot `/etc/hosts` there. Stale per-run chroot-host staging directories are pruned automatically.

**Config file equivalent:**

```yaml
container:
  dockerHostPathPrefix: /host
```

**When to use this flag:**

| Scenario | Flag needed? |
|----------|-------------|
| Standard GitHub-hosted runner | No |
| Self-hosted runner (single daemon) | No |
| ARC runner with DinD sidecar | Yes — set to the host mount prefix (e.g. `/host`) |
| ARC runner with Docker socket mount | Only if the runner and daemon have different filesystem views |

> **See also:** [docs/arc-dind.md](arc-dind.md) for a complete ARC/DinD configuration guide, including sysroot staging, tool-cache guidance, and end-to-end examples.

### `--mount` and read-only vs. writable output paths

For Docker Compose, `/data` and `/host/data` name the same chroot destination.
If multiple `--mount` entries target that destination, the last one sets both
the source and the access mode.

A `--mount <host_path>:<container_path>[:ro|rw]` entry only grants the access
level given for **that specific mount**. Mounting a directory `:ro` so a tool
can read staged inputs from it does **not** make a subdirectory of that same
path writable — Docker/runc treats each `--mount` as an independent bind
mount, so a tool that tries to write its `--output` (or any other file) inside
a `:ro`-mounted tree will fail even though the path "looks" present.

If a tool needs to both read from and write under a shared parent directory
(a common pattern for ARC/DinD staging under `${RUNNER_TEMP}/gh-aw`), mount
the writable subpath explicitly as `:rw` in addition to the `:ro` parent:

```bash
# Every --mount host path must exist first: AWF aborts with
# "Host path does not exist" before the command runs otherwise.
mkdir -p /tmp/gh-aw/inputs /tmp/gh-aw/my-tool

awf --mount /tmp/gh-aw/inputs:/tmp/gh-aw/inputs:ro \
    --mount /tmp/gh-aw/my-tool:/tmp/gh-aw/my-tool:rw \
    --allow-domains github.com \
    -- my-tool --output /tmp/gh-aw/my-tool/result.json
```

When one mount is nested inside another, Docker applies bind mounts in
destination order, so the more specific `rw` mount for the subdirectory takes
precedence over a broader `ro` mount of its ancestor.

Also double-check that the path a tool **writes** to and the path a later
step (or artifact-upload action) **reads** from are the same path once
`--docker-host-path-prefix` translation is applied — a producer/consumer path
mismatch (e.g. writing under `${RUNNER_TEMP}/gh-aw/...` but reading from
`/tmp/gh-aw/...`, which `--docker-host-path-prefix` does not alias) fails
silently: no error is raised, but the expected output file never appears where
the consumer looks for it. See
[docs/arc-dind.md](arc-dind.md#staging-additional-cli-tools-not-just-the-invoking-engine-binary)
for the full staging + rw-mount pattern, using a threat-detection tool as a
worked example.

### `--mount` does not grant engine file scope

Mount visibility, host permissions, and engine file scope are separate checks.
Neither `:ro` nor `:rw` grants an engine permission to read a mounted directory.
The workload user still needs filesystem read/traverse permission, and engines
such as Copilot require their own scope grant (for example, `--add-dir`).
AWF passes the command through unchanged; it does not add engine scope flags.

When explicit mounts are supplied, AWF emits one advisory about this distinction.
The advisory is not a scope check: AWF cannot infer a wrapper's subprocess policy
from shell command text, and emits it even when scope has already been granted.
It does not change the command, permissions, or exit status.

For example, mount staged inputs read-only and grant Copilot the
**sandbox-visible destination**, not a different host source path:

```bash
# Stage the required input files in this directory before invoking AWF.
mkdir -p "${RUNNER_TEMP}/gh-aw/threat-detection"
awf --mount "${RUNNER_TEMP}/gh-aw/threat-detection:/tmp/gh-aw/threat-detection:ro" \
    --input-dir /tmp/gh-aw/threat-detection \
    --allow-domains github.com,api.githubcopilot.com \
    -- copilot --add-dir /tmp/gh-aw/threat-detection \
       --prompt "Analyze the staged inputs in /tmp/gh-aw/threat-detection"
```

This illustrates a direct Copilot invocation, not the `threat-detect` interface.
When a wrapper launches the engine, it must grant scope to that subprocess;
adding a mount or granting scope to a separate agent invocation is insufficient.

AWF validates mount syntax and host source existence. Opt in to an input-specific
preflight with repeatable `--input-dir <sandbox-visible-path>` flags. Before the
command runs, the sandbox workload user must be able to traverse and list each
declared directory and read every file in its tree. Missing or empty directories,
unreadable files, broken/cyclic symlinks, and non-regular input entries fail with
exit code 1 and an `AWF input preflight failed` error. Symlinks are followed;
file contents are discarded, not logged. The flag does not add mounts, change
permissions, grant engine scope, or validate a detector verdict. Without it,
mount behavior is unchanged. This is a CLI option, not an AWF config-file field.
A host-side check (possibly running as root) cannot prove access under the
sandbox user's identity or the engine's file policy.
Inside the sandbox, `test -r` on each required file and `test -x` on its parent
directories are preliminary checks only: the detector must successfully open
and consume every required input through its actual engine/tool path.
Missing or unreadable inputs, engine permission denials, or a missing/invalid
verdict must fail detection closed, never produce a clean verdict.
An empty directory or a zero engine exit status is not evidence of analysis.

The detector scope grant and fail-closed verdict handling belong to `gh-aw` /
`threat-detect` ([github/gh-aw#72897](https://github.com/github/gh-aw/issues/72897)),
not AWF's mount layer. See also the
[ARC/DinD ownership and verification guidance](arc-dind.md#agent-logs-threat-detection-and-safe-output-ownership).

### Security: procfs and credential isolation

AWF mounts a container-scoped procfs at `/host/proc` with `hidepid=2` to prevent the agent from reading other processes' environment variables. This is critical because:

- PID 1 (the entrypoint) may briefly hold authentication tokens before `unset_sensitive_tokens()` clears them
- Without `hidepid=2`, an agent could race to read `/proc/1/environ` and extract credentials
- The `/dev/fd` → `/proc/self/fd` symlink provides an indirect path to procfs that `hidepid=2` also blocks

### UID/GID remapping and host-side steps that share `/tmp/gh-aw`

AWF's agent container remaps its internal `awfuser` UID/GID to match the
invoking host user (`setup_user_identity()` in
[`entrypoint.sh`](../containers/agent/entrypoint.sh)) so that files the agent
creates on bind-mounted host paths — including the shared scratch tree used by
gh-aw features like `tools.cache-memory` (`/tmp/gh-aw`) — are normally owned by
that same host user.

However, a later **host-side** step that runs after the agent container has
already exited (for example gh-aw's post-agent `validateMemoryStep`, which
writes a validation marker under `/tmp/gh-aw/memory-validation/*.ok`) can still
run under a slightly different effective identity than the one AWF remapped
to inside the container (e.g. when AWF is invoked as native root without
`sudo`, where the real host UID cannot be recovered from `SUDO_UID`/`SUDO_GID`
and AWF falls back to a default unprivileged UID/GID). If that identity
doesn't exactly match the UID that owns the newly created directories, the
host-side step fails with `EACCES: permission denied`.

To reduce this class of failure, AWF's entrypoint:

- Sets `umask 0002` for the user command, so new files/directories the agent
  creates default to being group-writable.
- Adds group write/execute permissions to the `/tmp/gh-aw` handoff root and
  the known host-side `memory-validation` handoff directory (as root, from
  outside the chroot) right after the agent command exits — whether it
  succeeded, failed, or was signaled — so a host-side step that shares the same
  primary group as the mapped agent user can still write into the required
  handoff directories. This intentionally does **not** recurse through the
  whole `/tmp/gh-aw` tree or make it world-writable, to avoid widening access
  to unrelated payload-bearing files on multi-user self-hosted runners.

If a host-side step still cannot write into `/tmp/gh-aw` after the agent
exits (for example because the host step's group also doesn't match), invoke
`awf` with `sudo` rather than as native root so the real host UID/GID can be
recovered from `SUDO_UID`/`SUDO_GID`, or adjust the failing step to run as the
same user/group that invoked `awf`.

### Limitation

The DinD TCP address (e.g., `tcp://localhost:2375`) typically refers to the runner host's localhost interface. From *inside* the agent container, `localhost` resolves to the container's own loopback interface, not the host's. To make docker commands inside the agent reach the DinD daemon you need one of:

- **`--enable-host-access`** — allows the agent to reach `host.docker.internal` and set `DOCKER_HOST=tcp://host.docker.internal:2375` inside the agent.
- **`--enable-dind`** — mounts the local Docker socket (`/var/run/docker.sock`) directly into the agent container (only works when using the local daemon, not a remote DinD TCP socket).

## Upstream (Corporate) Proxy Support

When running on self-hosted runners behind a corporate proxy, AWF can chain Squid
through the upstream proxy using the `cache_peer` directive.

### Auto-detection

If the host has `https_proxy`/`HTTPS_PROXY` or `http_proxy`/`HTTP_PROXY` set, AWF
automatically configures Squid to route outbound traffic through that proxy.
`no_proxy`/`NO_PROXY` domain suffixes are honored as bypass rules (`always_direct`).

```bash
# Auto-detected — no flags needed when host proxy env vars are set
export https_proxy=http://proxy.corp.com:3128
export no_proxy=.internal.corp.com,localhost
awf --allow-domains github.com 'curl https://api.github.com'
```

### Explicit override

Use `--upstream-proxy <url>` to specify the proxy explicitly (overrides auto-detection):

```bash
awf --upstream-proxy http://proxy.corp.com:3128 --allow-domains github.com 'curl https://api.github.com'
```

### Limitations (v1)

- **HTTP proxies only** — Squid `cache_peer` requires an HTTP proxy (HTTPS tunneling uses CONNECT)
- **No proxy credentials** — `user:pass@proxy` URLs are rejected; configure auth on the proxy server
- **No loopback** — `localhost`/`127.0.0.1` proxies are rejected (Squid is in a container)
- **Single proxy** — If `http_proxy` and `https_proxy` differ, use `--upstream-proxy` to disambiguate
- **Domain-only bypass** — `no_proxy` IPs, CIDRs, and wildcards are ignored (only domain suffixes work)

### Proxy environment variable exclusion

Host proxy environment variables (`HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy`, `https_proxy`,
`ALL_PROXY`, `NO_PROXY`, etc.) are **always excluded** from container passthrough, even with
`--env-all`. AWF sets its own proxy variables pointing to Squid (`172.30.0.10:3128`).

## Resource Limits

The agent container has two configurable resource ceilings:

- **Memory** (`--memory-limit`, default `6g`): Docker `mem_limit`. See `docs/usage.md`.
- **Process/thread count** (`--pids-limit`, default `1000`): Docker `pids_limit`, the maximum
  number of processes/threads the container (and everything running inside it) may create.

Concurrent JVM-heavy builds (e.g. `javac`, Android's manifest merger) can spin up many
threads and hit the default 1000-process ceiling, failing with errors like
`unable to create native thread` or `Cannot create worker GC thread` that look like
application bugs rather than a sandbox limit. If you see these errors, raise the ceiling:

```bash
awf --pids-limit 4000 --allow-domains github.com 'command'
```

or via the config file:

```yaml
container:
  pidsLimit: 4000
```

`--pids-limit` is a Docker Compose agent setting. It is unsupported by the
`--container-runtime sbx` and `--container-runtime cloud-hypervisor` microVM
runtimes, so AWF warns and ignores it rather than passing through Docker agent
cgroup metrics. Cloud Hypervisor applies its own fixed, defense-in-depth
`pids.max` limit to the VMM's dedicated cgroup v2 leaf.

## Troubleshooting

**Variable not accessible:** Use `sudo -E` or pass explicitly with `--env VAR="$VAR"`

**Variable empty:** Check if it's in the excluded list or wasn't exported on host (`export VAR=value`)
