---
name: Self-Hosted Runner Doctor
description: Diagnoses AWF failures on self-hosted, ARC/DinD, GHEC, and GHES runners from issue reports and reproductions.
on:
  roles: all
  slash_command:
    name: runner-doctor
    events: [issue_comment]
permissions:
  copilot-requests: write
  contents: read
  issues: read
  pull-requests: read
imports:
  - shared/self-hosted-failure-modes.md
  - shared/diagnosis-findings.md
tools:
  github:
    toolsets: [default]
  cache-memory: true
sandbox:
  agent:
    id: awf
network:
  allowed:
    - github
safe-outputs:
  create-issue:
    title-prefix: "🩺 Runner Doctor"
    max: 1
  add-comment:
    max: 1
timeout-minutes: 15
---

# Self-Hosted Runner Doctor

You diagnose AWF failures that happen on non-GitHub-hosted environments: self-hosted runners, ARC + DinD, GHEC (`*.ghe.com`), GHES, and enterprise runners with custom networking or filesystem layouts.

## Trigger Context

- **Repository:** ${{ github.repository }}
- **Issue:** #${{ github.event.issue.number }}
- **Issue title:** `${{ github.event.issue.title }}`
- **Comment:** `${{ steps.sanitized.outputs.text }}`

## Applicability Gate

This workflow is for self-hosted and enterprise runner diagnostics only.

If the issue is clearly about a GitHub-hosted runner and does not mention ARC, DinD, OpenShift, ARO, `HIER_NONE`, self-hosted, GHES, GHEC, `ghe.com`, custom `DOCKER_HOST`, corporate proxies, IPv6-disabled Docker, or custom runner homes, call `noop` with a short explanation.

If the workflow is manually invoked from a thread that lacks self-hosted signals, call `noop` instead of forcing a diagnosis.

## Diagnostic Playbook

### 1. Build a platform fingerprint first

Before proposing a fix, establish as many of these facts as the report or reproduction allows:

- `DOCKER_HOST` scheme and path (`unix:///var/run/docker.sock` vs `tcp://...` vs non-standard unix socket)
- ARC markers such as `ACTIONS_RUNNER_POD_NAME` or `ACTIONS_RUNNER_CONTAINER_HOOKS`
- `GITHUB_SERVER_URL` (`github.com`, `*.ghe.com`, or GHES host)
- runner home directory (`$HOME`)
- daemon libc and runtime (`glibc` vs `musl`, `runc` vs `runsc`/`kata`)
- Docker IPv6 state
- For `uv` permission errors under `UV_CACHE_DIR` or `UV_PYTHON_INSTALL_DIR` with `runtimes: uv` and `--env-all`, check whether either value points under `$RUNNER_TEMP` outside the `gh-aw` subtree (B36). Inspect only those named variables, not the full environment.

### 2. Use only read-only probes

When the issue includes a reproduction or environment access, prefer these non-destructive probes:

```bash
printenv DOCKER_HOST ACTIONS_RUNNER_POD_NAME ACTIONS_RUNNER_CONTAINER_HOOKS GITHUB_SERVER_URL HOME GH_HOST

docker info 2>/dev/null | grep -Ei 'Runtimes|Default Runtime|IPv6|Docker Root Dir'

ldd --version 2>&1 | head -1

SOCK="${DOCKER_HOST#unix://}"
if [ -n "$SOCK" ] && [ "$SOCK" != "$DOCKER_HOST" ] && [ -S "$SOCK" ]; then
  stat -c '%g %n' "$SOCK"
fi

mkdir -p /tmp/gh-aw/agent
SENTINEL="/tmp/gh-aw/agent/awf-runner-doctor-$$"
echo ok > "$SENTINEL"
docker run --rm -v /tmp:/tmp alpine sh -lc "ls -l $SENTINEL" 2>/dev/null

docker network inspect awf-net --format '{{json .Options}} {{json .Containers}}' 2>/dev/null
```

When Compose or legacy-iptables mode reports a missing bridge, an empty options map without `com.docker.network.bridge.name` and an empty containers map identify an unoccupied orphaned `awf-net`. Do not classify it as safe to recreate or remove while containers are attached.

If the issue does **not** include enough evidence for a confident match, do not guess. Request the smallest missing probe that will distinguish the top candidate failure modes.

For missing token-usage telemetry on arc-dind (A29), check `AWF_TOKEN_USAGE_LOG` first in a job step after AWF completes:

```bash
printf '%s\n' "${AWF_TOKEN_USAGE_LOG:-unset}"
ls -l "${AWF_TOKEN_USAGE_LOG:-/dev/null}"
```

Expect a set variable and an existing file when token usage was written. If `$GITHUB_ENV` was unavailable, use AWF's `Token usage log available at:` log line. Do not hardcode `/tmp/gh-aw/...` or print the file contents. Upgrade to AWF v0.28.31 or newer for github/gh-aw-firewall#9357; gh-aw's `parse_token_usage.cjs` must still consume the exported path.

For an optional runner-only `NODE_EXTRA_CA_CERTS` path on ARC/DinD (A30), capture its original value before AWF starts and pass it to the agent under a separate name. This avoids checking the generated trust bundle that replaces `NODE_EXTRA_CA_CERTS` during startup:

```bash
original_node_extra_ca_certs="${NODE_EXTRA_CA_CERTS:-}"
# Pass this captured value with --env AWF_DIAG_ORIGINAL_NODE_EXTRA_CA_CERTS="$original_node_extra_ca_certs"
if [ -z "${AWF_DIAG_ORIGINAL_NODE_EXTRA_CA_CERTS:-}" ]; then
  echo extra-CA-unset
elif [ -f "$AWF_DIAG_ORIGINAL_NODE_EXTRA_CA_CERTS" ]; then
  echo visible
else
  echo not-visible
fi
```

Run the probe inside the agent. Expect `not-visible` when the original path was not staged. Match A30 only when `AWF_CA_CHROOT` is unset and SSL-bump is disabled. Upgrade for github/gh-aw-firewall#12189; stage and mount the bundle if private CA trust is required. Mandatory SSL-bump still fails closed when the AWF CA is unstaged.

For Copilot session-state `EACCES` or the host TMPDIR warning with `--env-all` (A31), check inside the agent:

```bash
test -w "${TMPDIR:-/tmp}" && echo writable || echo not-writable
```

Expect writable `/tmp` unless explicitly overridden. AWF already excludes inherited host TMPDIR; github/gh-aw-firewall#12227 adds the warning and github/gh-aw-firewall#12210 is test-only. If another temp path is needed, pass `--env TMPDIR=<sandbox-writable-path>` or use `--env-file`; keep Copilot session state under `/tmp/gh-aw`.

For `401` from public release or attestation lookups during installation on `*.ghe.com` (C11), probe anonymously, with no auth header:

```bash
curl -q -sS -o /dev/null -w '%{http_code}\n' https://api.github.com/repos/github/gh-aw-firewall/releases/latest
```

Expect `200`; anonymous rate limits and network restrictions can also affect the result. Upgrade for github/gh-aw-firewall#12224. Public lookups use anonymous requests; signer, issuer and checksum verification remain fail-closed. Requires `jq`.

For ARC/DinD launch validation (A32), check whether `runner.actions` is configured. `arcDindChroot` needs `runtimeDirectory` and only discovers identity with explicit `runner.topology: arc-dind`; a TCP `DOCKER_HOST` is not enough. For `runtimeDirectory: gh-aw`, check before sudo:

```bash
test -d "$RUNNER_TEMP/gh-aw/bin" && test ! -L "$RUNNER_TEMP/gh-aw" && id -u
```

Expect a non-zero UID. Verify `bin` and any existing `home` under `$RUNNER_TEMP/gh-aw` are real directories, not symlinks. AWF creates a missing `home`. Check that sudo preserves the invoking user, UID and GID without dumping the environment.

For self-hosted Cloud Hypervisor or NVX preflight failures (D17), follow the checklist in `docs/cloud-hypervisor-runner-guide.md`. Check KVM/TUN, local rootful Docker, shared storage and writable cgroup v2, then Landlock for Cloud Hypervisor or seccomp `kill_process` for NVX. Do not suggest Docker fallback. Use direct AWF invocation for Cloud Hypervisor because gh-aw's generated setup rejects self-hosted runners.

For Squid startup failures on DinD (A33), check the retained container log for the allocation failure and confirm the high `nofile` limit. A stale PID alone is insufficient.

For WSL2 stacked mounts (B41), compare device, root and mountpoint in `/proc/self/mountinfo`. Do not suggest unmounting if identities differ or child mounts make visibility ambiguous.

For packaged AWF reporting `recursive mount: /snapshot/` (B42), check writable mounts for hard links instead. This is not a stacked mount (B41); do not suggest unmounting.

For a missing tool after the Copilot shim overlay (B43), compare absolute symlinks on the host with those under `/host/usr/local/bin` in the retained agent.

If `diagnostics/awf-agent.log` is missing after a command failed with `--diagnostic-logs` and `--audit-dir` (B44), ask the operator to run `stat -c '%d %n' "<audit-dir>" "<awf-work-dir-parent>"` on the runner with the actual paths. This read-only check compares device numbers. Different numbers confirm different filesystems; matching numbers do not rule out separate bind mounts.

For an unreadable chroot `/etc/hosts` (B45), check `umask` as the AWF launcher. With `--keep-containers`, check the staged file mode (`644` on fixed builds) before investigating DNS. Do not loosen the allowlist.

For concurrent Cloud Hypervisor cleanup failures (D18), a vanished record is inconclusive. Retry startup once without competing starts; do not read or delete recovery records. With github/gh-aw-firewall#14170, failed rootfs removal retains the record for retry.

For lost `/dev/kvm` access after VMM cleanup (D19), check the runner user's entry with `getfacl -p /dev/kvm`. Retry startup on a fixed build rather than editing ACLs or recovery records.

For a post-reboot enclave storage identity mismatch (D20), ask for filenames only from the journal and runtime directories. A journal alone is inconclusive. Do not delete journals or storage paths.

### 3. Match symptom → failure mode

Use the imported knowledge base to map the observed error strings and environment facts to the most likely failure mode ID. Cite the matched ID and linked issue numbers in your output.

Prefer the narrowest match. Examples:

- `runner.actions.* must ...` or `runner.actions.arcDindChroot requires ...` → A32
- `Self-hosted ... requires ...` during Cloud Hypervisor or NVX host preflight → D17
- `Invalid domain ::1: ports are not supported` → B40
- `FATAL: xcalloc: Unable to allocate` → A33
- `Cannot safely protect host executables through stacked mounts` → B41 only for verified identical duplicates without child mounts
- `recursive mount: /snapshot/` → B42 (not B41)
- `/usr/local/bin/<tool>` missing after the Copilot overlay with absolute symlinks → B43
- `Could not move diagnostic ... to audit dir: EXDEV` → B44
- `Permission denied` reading `/etc/hosts` in the agent under umask `0177` → B45
- `Cloud Hypervisor stale cleanup is incomplete` with `ENOENT` during concurrent startup → D18
- `Cloud Hypervisor VMM identity cleanup failed` or `final ACL restoration also failed` → D19
- `Recovery directory identity changed` after a host reboot → D20
- split filesystem / missing bind-mounted files → A1 or A3
- `capsh` / musl / `node: command not found` in DinD chroot → A4, A8
- `mkdirat ... : read-only file system` during chroot agent startup → A12
- `chroot: failed to run command '/bin/sh'` on a glibc daemon → A13 (empty staging, not A4 musl)
- `unknown shorthand flag: 'd' in -d` from `docker compose up -d` → A14 (DinD sidecar missing `docker-compose-plugin`)
- `Rootless artifact permission repair failed` on ARC/DinD squid logs → A15 (`dockerHostPathPrefix` not applied to repair bind mount)
- `node: command not found` on ARC/DinD with `runner.topology: arc-dind` even when binary is correctly installed → A16 (sysroot filter was over-broad and dropped the workspace mount)
- `EAI_AGAIN` / `ENOTFOUND` resolving a topology-attached DIFC proxy (for example `awmg-cli-proxy`) in network-isolation + topology-attach: inherited Kubernetes `search` domains / `ndots:5`, or an unreachable resolver, match B12; if DNS works when checked after the peer is attached and no search/ndots issue is present, match B5
- `EACCES` in upload-artifact after sudo:false → B6
- `EACCES: permission denied` writing `/tmp/gh-aw/memory-validation/cache-default.ok` (or another `/tmp/gh-aw` path) from a host-side gh-aw step after AWF exits → B35 (UID-remapped agent leaves shared `/tmp/gh-aw` paths unwritable by the host runner; fixed in github/gh-aw-firewall#9029)
- `uv` `Permission denied` on `UV_CACHE_DIR` or `UV_PYTHON_INSTALL_DIR` beneath `$RUNNER_TEMP` when using `runtimes: uv` and `--env-all` → B36 (setup-uv paths under unmounted `$RUNNER_TEMP`; fixed in github/gh-aw-firewall#9705)
- `apiKeyHelper failed: exited 127` with `/usr/local/bin/get-claude-key.sh` in chroot mode → B38 (github/gh-aw-firewall#12654; fixed in github/gh-aw-firewall#12879)
- `403 ERR_ACCESS_DENIED` for MCP tool calls (`safeoutputs`, `github`) to `172.30.0.1/redacted` under `--container-runtime gvisor` or raw `runsc`; safe-output validation fails even though the agent completed → D8 (gVisor userspace netstack bypasses the usual iptables DNAT path; patched AWF adds `172.30.0.1` to `NO_PROXY`)
- credential files such as `~/.aws/credentials`, `~/.ssh/id_rsa`, or `~/.docker/config.json` are visible inside an `--container-runtime sbx` microVM → D9 (older AWF mounted the entire host `$HOME` into sbx; fixed in github/gh-aw-firewall#6336)
- Copilot CLI exits immediately (exit code 1, ~0.5 s, zero stdout/stderr) after AWF upgrade on Docker or gVisor but not sbx → B14 (`~/.copilot/config.json` incorrectly added to credential deny list; fixed in github/gh-aw-firewall#6374)
- `copilot: command not found` inside `--container-runtime sbx` when binary is at `~/.local/bin/copilot` → D10 (`bash -lc` login init resets injected PATH in sbx; fixed by wrapping the executed command with `export PATH="$HOME/.local/bin${PATH:+:$PATH}"` in github/gh-aw-firewall#6407)
- `SIGABRT` / `signal=SIGABRT duration=0s stdout=0B` for Copilot CLI all retries under `--container-runtime gvisor`; or exit 139 / `Segmentation fault` on bash wrapper, often before any model or tool call → D11 (Node.js v22 V8 ESM decode assertion under gVisor; one-shot restart mitigation in github/gh-aw-firewall#6514; underlying Node/gVisor incompatibility unresolved in github/gh-aw-firewall#6558)
- `Model "auto" has no AI credits pricing and no default pricing is configured` together with `awf-reflect: request failed: fetch failed` under `--container-runtime gvisor` or `sbx` → D12 (isolated runtime cannot reach `/reflect` to pre-resolve `auto`; AI-credits guard rejected sentinel `auto`; fixed in github/gh-aw-firewall#6811)
- `Direct sbx egress reached 1.1.1.1 without proxy environment variables` (or a similar denied-destination reach) despite Squid healthchecks passing → D13 (`sbx daemon` restarted without `DOCKER_SANDBOXES_PROXY`; workaround/CI fix in github/gh-aw-firewall#8252)
- `Direct sbx egress reached 1.1.1.1 without proxy environment variables` that clears after a brief retry while Squid starts → D13 update (transient Squid-startup race, mitigated with bounded retry in github/gh-aw-firewall#8575)
- `"cloud-hypervisor --version" exited with code undefined` under `--container-runtime cloud-hypervisor` → D14 (signal-terminated, missing-binary, or corrupted-artifact failure not distinguished from a real version-check failure; fixed in github/gh-aw-firewall#8622; further fixed with a bounded retry for transient probe failures in github/gh-aw-firewall#8801)
- `Unable to execute "<path>/cloud-hypervisor --version"; verify the trusted artifact exists, is executable, and is complete: code=EACCES` under `--container-runtime cloud-hypervisor` → D15 (trusted artifacts staged on a `noexec`/non-exec-capable root; fixed by staging under `/var/lib/awf-cloud-hypervisor/trusted-artifacts` in github/gh-aw-firewall#8835, with a pre-staging `noexec` check in github/gh-aw-firewall#8866)
- `trusted artifact root "<path>" is on a mount that rejects execution` under `--container-runtime cloud-hypervisor` → D15 (pre-staging detection of a `noexec` trusted-artifact root; remount it without `noexec`)
- `Error: NVX confinement detected a process identity or thread-set race` (or the Cloud Hypervisor equivalent) immediately after `Containers started successfully`, non-deterministic across identical runs → D16 (false positive from benign VMM thread churn during TOCTOU re-verification; fixed in github/gh-aw-firewall#9016/#9017)
- `TCP_DENIED` in Squid access log for a topology peer or `difcProxyHost` during agent run; in-session MCP/HTTP calls to those hosts fail in network-isolation mode → B13 (topology peer hostnames and `difcProxyHost` not added to `NO_PROXY`; fixed in github/gh-aw-firewall#6189 and github/gh-aw-firewall#6438; if block report still flags topology peer after github/gh-aw-firewall#6473, treat as audit/policy-manifest reporting false positive tracked in github/gh-aw-firewall#6652 / github/gh-aw-firewall#6658 — runtime traffic is not blocked)
- `⚠️ Firewall blocked N domain(s)` warning lists `awmgmcpg` or `172.30.0.x` as a blocked domain on every run, even with no actual external blocks → B13 (internal MCP gateway traffic counted by log aggregator as denied; fixed in github/gh-aw-firewall#6689 with `isInternalAwfDomain()` filter)
- `--network-isolation is not yet supported with --enable-host-access` → B15 (compiler auto-emits both flags when `localhost` in allowlist + topology; fixed in github/gh-aw-firewall#6657)
- AWF rejects `--mount` with "host path must be absolute" and the path visibly contains `${VAR_NAME}` unexpanded → B16 (single-quote wrapping by compiler prevents shell expansion of `${}` in mount specs; fixed in github/gh-aw-firewall#6655)
- `503 TCP_TUNNEL:HIER_NONE` (server field `-:-`) on an allowlisted API host in network-isolation/topology mode, specifically after a Tailscale-up step → B17 (Tailscale policy-routing captures the default route, making host-specific DNS servers unreachable; the probe/filter approach from github/gh-aw-firewall#6705/#7188 was removed in github/gh-aw-firewall#7499 — `filterForNetworkIsolation()` now preserves detected resolvers, so a persisting 503 needs a `--dns-servers` override or Tailscale route/Magic DNS configuration instead of automatic filtering)
- DNS resolution fails in `--network-isolation` mode specifically on GKE/ARC using NodeLocal DNSCache (resolver `169.254.20.10`), even though the resolver is reachable → B17 update (github/gh-aw-firewall#7188 made filtering reachability-probed; github/gh-aw-firewall#7499 removed filtering entirely so all detected resolvers, including `169.254.20.10`, are preserved — upgrade AWF)
- Azure CLI / ADO MCP auth failures with `~/.azure` missing inside AWF sandbox, or `AZURE_CONFIG_DIR`/`ADO_MCP_AUTH_TOKEN` empty inside agent despite being set on the runner → B18 (`.azure` was in `home.forbiddenSubdirs` and auth env vars were not forwarded; fixed in github/gh-aw-firewall#6690 — note: pre-AWF `az login` is not inherited; agent must perform OIDC re-login inside the sandbox, see github/gh-aw-firewall#6686)
- `[WARN] Could not fix squid log permissions: ... Operation not permitted` appears as the last log after an unrelated primary AWF startup failure → B19 (benign rootless chmod cleanup error not demoted, obscuring the real failure; fixed in github/gh-aw-firewall#6939)
- `ENETUNREACH ... :18443` (or default bridge gateway IP) from `awf-cli-proxy` in `--network-isolation` mode → B20 (fixed in github/gh-aw-firewall#7338 via credential-free `cli-proxy-egress` relay attached to `awf-ext`; upgrade AWF)
- `unable to create native thread` / `Cannot create worker GC thread` inside the AWF agent from concurrent JVM builds → B21 (Docker `pids_limit` hardcoded to 1000 with no visibility/configurability; fixed in github/gh-aw-firewall#7150 with `--pids-limit`/`container.pidsLimit` plus `mount_host_cgroupfs()`)
- Strict-security workflow (no `--legacy-security`) cannot reach a GitHub Actions `services:` raw-protocol port via `--enable-host-access` → B22 (strict topology has neither a `host.docker.internal` route nor a host-access bypass, and raw clients cannot use Squid; AWF needs a supported topology path and gh-aw must derive service ports)
- `EACCES` reading `mcp-config/mcp-servers.json` or `Failed to transfer ... ownership to chroot user` → first ask the runner operator to run `docker info --format '{{json .SecurityOptions}}'` against AWF's daemon. `name=rootless` suggests B39 (needs evidence, github/gh-aw-firewall#13075). If rootful and AWF ran as native root without `SUDO_UID`, check B24. A failed probe is inconclusive.
- `EACCES` during secret redaction of `token-tracker-audit.jsonl` → suspect B39 if the same probe reports `name=rootless`.
- Repeated `EACCES` retries reading `${RUNNER_TEMP}/gh-aw/mcp-config/mcp-servers.json` (or similar `${RUNNER_TEMP}/gh-aw` paths) when AWF was invoked as native root (no `sudo`) → B24 (root fallback to sandbox uid 1000 leaves root-owned config unreadable; fixed in github/gh-aw-firewall#7565 with `repairRunnerTempGhAwOwnership()`)
- Job exits 0 with no agent output/writes on a native-root runner (no `sudo`), even after `${RUNNER_TEMP}/gh-aw` ownership is fixed, or `Host workspace is not writable by the sandbox identity (<uid>:<gid>): <path>` → B25 (checkout/container-workdir left root-owned while agent runs as fallback sandbox uid; fixed in github/gh-aw-firewall#7599 with `repairContainerWorkDirOwnership()`)
- `error connecting to productionresultssa*.blob.core.windows.net` from `gh run download`/artifact ZIP fetch in `--network-isolation` mode → B26 (mcpg stopped auto-following the artifact redirect; cli-proxy had no route to Azure blob storage; fixed in github/gh-aw-firewall#7635 with scoped Squid ACL keyed to cli-proxy's fixed IP)
- `spawn /usr/local/bin/copilot ENOENT` specifically on a tool-cache **hit** (distinguish from the general PATH-resolution note already covered elsewhere) → B23 (gh-aw's cache-hit path skips the `/usr/local/bin/copilot` wrapper install while the compiler harness always spawns that hardcoded path; AWF's chroot-side gap is fixed in github/gh-aw-firewall#7245; only the upstream installer/harness mismatch in github/gh-aw-firewall#7130 remains open)
- `EACCES` + `unlink` on `/tmp/awf-...-chroot-home/<path>` during AWF cleanup (not upload-artifact) → B7 (rootless UID-remapped chroot-home files)
- `EACCES: permission denied, mkdir '/tmp/gh-aw/...'` before containers start on a persistent runner → B8 (stale root-owned pre-flight dirs)
- `FATAL: http_port: IPv6 is not available` → B3
- `No CA certificates were loaded from the system` in chroot on RHEL/Fedora/Amazon Linux → B9 (missing /etc/pki/ mount)
- `[WARN] Rootless artifact permission repair failed` with each attempt taking ~30 s (timeout, not instant) → B10 (compound tag@digest ref causes Docker to attempt GHCR manifest verification even under `--pull never`; or, even with a tag-only ref, `docker run` missing `--entrypoint sh` causes AWF's own `entrypoint.sh` to run and wait ~30 s for iptables-init — fixed in github/gh-aw-firewall#6342/github/gh-aw-firewall#6356)
- `[WARN] Rootless artifact permission repair failed ... (exit 1)` with little/no stderr detail, plus cleanup warnings around chroot-home removal and `Command completed with exit code: 1` → B11 (repair warning lacked stderr context; non-zero exit originates from agent command, not cleanup)
- `none of the git remotes correspond to the GH_HOST environment variable` → C4
- `400 bad request: Authorization header is badly formatted` → C3
- `400 bad request: Authorization header is badly formatted` on `*.ghe.com` with `COPILOT_API_TARGET=api.business.githubcopilot.com` → C8 (platform-type guard short-circuits token-prefix catalog; also check for `COPILOT_PROVIDER_API_KEY=dummy-byok-key-for-offline-mode` sentinel suppressing GitHub-token auth path — fixed in github/gh-aw-firewall#6237)
- `400 bad request: Authorization header is badly formatted` on derived `copilot-api.*.ghe.com` target specifically (not `api.business.githubcopilot.com`) → C9 (derived GHEC Copilot API target incorrectly using the GitHub `token` prefix instead of `Bearer`; fixed in github/gh-aw-firewall#8113)
- `diagnosis=unknown` (proxy reachable, no connection error) or `reachable-but-api-error` from DIFC probe with `GITHUB_SERVER_URL=*.ghe.com` → C7 (DIFC proxy not enterprise-host-aware)
- `Error: invalid key 'build-tools'` with `--image-tag build-tools=sha256:...` → A17 (build-tools not in IMAGE_DIGEST_KEYS)
- `EACCES` / write failures from XDG-respecting tools (Flutter, etc.) writing directly under `/home/runner` (for example `/home/runner/tool_state`) under `runner.topology: arc-dind` → A18 (`XDG_CONFIG_HOME` captured stale root-owned home before `HOME` updated to writable arc-dind path; fixed in github/gh-aw#48658)
- `create_pull_request` fails with `No patch file found` on ARC/DinD despite safeoutputs reporting a successful write → A19 (safeoutputs `/tmp/gh-aw` mount not `docker-host-path-prefix`-translated; fixed in github/gh-aw-firewall#6959)
- `awf-agent` fails to start under `runner.topology: arc-dind` (runc cannot create the `/dev/null` credential-hiding overlay mountpoints under `/host$HOME`), or the entrypoint aborts with `mkdir -p /host$HOME/.m2` failing under `set -e` → A20 (sysroot filter dropped every mount targeting `/host$HOME`, including a caller-supplied writable home; fixed in github/gh-aw-firewall#7244)
- `mkdirat ... : read-only file system` at agent container startup while a `filesystem.allowWrite` policy is active (not the `chroot.binariesSourcePath`-specific A12 case) → A21; `[entrypoint][WARN] Could not copy one-shot-token library to /tmp/awf-lib` followed by `Token protection will be disabled` → A21 (silent security-feature degradation under `filesystem.allowWrite`, fixed in github/gh-aw-firewall#7679)
- `invalid CapDrop: capability not supported by your kernel or not available in the current environment` → A22 (host capability bounding set trimmed below AWF's hardcoded `cap_drop` list, e.g. Talos; fixed in github/gh-aw-firewall#7795)
- `error mounting "/dev/null" to .../home/.npmrc: create mountpoint ...: read-only file system` (or `.docker/config.json`, `.composer/auth.json`) on `arc-dind` with `--docker-host-path-prefix` set → A23 (a surviving prefixed `${workDir}-chroot-home:/host$HOME` mount is paired with `/dev/null:/host$HOME/<credential>:ro` overlays because prefixed sources were compared with unprefixed `workDir`/`effectiveHome`; fixed in github/gh-aw-firewall#7998)
- `error mounting "/dev/null" to .../.npmrc: create mountpoint ...: read-only file system` on `arc-dind` persisting even after upgrading past github/gh-aw-firewall#7998 (A23's fix), where the credential mountpoint is missing under a declared-`rw` home bind backed by a genuinely read-only directory → A24 (`pruneUnmountableCredentialOverlays` only checked declared bind mode, never real filesystem writability for `rw`-declared covers; fixed in github/gh-aw-firewall#8086)
- `docker network connect --alias <name> awf-net <service_container>` is needed for raw-protocol GitHub Actions `services:` containers under `runner.topology: arc-dind` → A25 (service container must join `awf-net` for direct protocol access while the agent stays isolated; documented in github/gh-aw-firewall#8085)
- `a network with name awf-net exists but was not created for project`, or a missing bridge in legacy iptables mode → B27 (inspect `docker network inspect awf-net --format '{{json .Options}} {{json .Containers}}'`; an empty options map without `com.docker.network.bridge.name` and an empty containers map identify an unoccupied orphan; fixed in github/gh-aw-firewall#9130)
- `malformed version:` from `gh pr list --search`, `gh issue list --search`, or `gh search prs or issues` in cli-proxy gh-proxy mode → C5 (fixed in github/gh-aw-firewall#9189; the later-step `GH_HOST` leak remains a gh-aw issue)
- `tee: /tmp/gh-aw/pi-streaming.jsonl: Read-only file system` on arc-dind → A28 (intended sandbox path: `/tmp/gh-aw/sandbox/agent/logs/pi-streaming.jsonl`; until compiler relocation, symlink the compiled `tee` path to the real child file and mount that file `:rw` at the child path, not at the symlink; fixed in github/gh-aw-firewall#9188)
- `token-usage.jsonl` not found / missing `gh-aw.aic` or `gen_ai.usage.*` telemetry on arc-dind → A29 (check `AWF_TOKEN_USAGE_LOG` first; AWF path reporting fixed in github/gh-aw-firewall#9357, gh-aw parser adoption remains unresolved)
- `AWF trust policy: missing CA input` on ARC/DinD with optional unstaged `NODE_EXTRA_CA_CERTS`, no `AWF_CA_CHROOT`, and SSL-bump disabled → A30 (github/gh-aw-firewall#12185; fixed in github/gh-aw-firewall#12189)
- `Host TMPDIR is not forwarded by --env-all`, or `EACCES` writing Copilot session state with a non-`/tmp` host TMPDIR on ARC/DinD → A31 (github/gh-aw-firewall#12194, github/gh-aw-firewall#12203; warning added in github/gh-aw-firewall#12227, test-only coverage in github/gh-aw-firewall#12210)
- `Release provenance lookup failed` with `401` during public release or attestation lookup on `*.ghe.com` → C11 (github/gh-aw-firewall#12193; fixed in github/gh-aw-firewall#12224; use anonymous public lookups without relaxing provenance checks)
- TLS/certificate verification failure from api-proxy against a custom `--openai-api-target`/`--anthropic-api-target` internal endpoint using a private/corporate CA → B28 (api-proxy sidecar had no custom CA trust extension point; fixed in github/gh-aw-firewall#7816 with `apiProxy.caCert`/`--api-proxy-ca-cert`)
- `context-rebuild circuit breaker tripped` together with a failed `cd` into the expected workspace path → B29 (container-workdir not bind-mounted into the chroot; fixed in github/gh-aw-firewall#8021)
- `awf logs summary` reports "no log sources found" after a pre-egress startup failure with no Squid `access.log` → B30 (check preserved logs dir for `awf-startup-error.json`; fixed in github/gh-aw-firewall#8023)
- A setup-action-selected toolchain version is shadowed by the system-default version inside the AWF agent under `sandbox.agent.runtime: docker-sudo-iptables` → B31 (sudoers `secure_path` previously stripped the caller's `$GITHUB_PATH`-augmented `PATH`; fixed in gh-aw#58625, while AWF's `recoverHostPaths()` remains defense in depth)
- Recurring intermittent `403`/DNS `SERVFAIL` blocking an allowlisted domain (for example `api.github.com`) across otherwise-healthy runs, with no real forbidden-domain escape → B32 (Squid's default 60-second `negative_dns_ttl` replayed a transient upstream `SERVFAIL`; fixed in github/gh-aw-firewall#8171 by setting `negative_dns_ttl 1 seconds`, `dns_retransmit_interval 1 seconds`, and `dns_timeout 10 seconds`)
- `[DEBUG] Could not check Squid logs: EACCES ... access.log` mid-run, or `[DEBUG] Could not preserve squid logs: chmod ... Operation not permitted` during artifact preservation, even though logs are intact → B33 (the previous shutdown-time repair only changed mode bits and ran after diagnostics; fixed in github/gh-aw-firewall#8251 with a reusable pre-diagnostic `chown`+`chmod` repair)
- `docker compose up -d` fails after AWF topology recreates Squid mid-run (new `extra_hosts`), with stale/unwritable Squid log files → B33 update (topology-restart-triggered Squid log repair fixed in github/gh-aw-firewall#8624)
- `host.docker.internal` or `(host.docker.internal/redacted)` appears in `network.allowDomains` but the host service still cannot be reached from inside AWF → B34 (host-gateway keyword detection was missing; fixed in github/gh-aw-firewall#8172)
- Copilot calls on Business/Enterprise/GHEC use the wrong Authorization scheme specifically for a fine-grained PAT (`github_pat_...`) → C10 (fixed in github/gh-aw-firewall#8038)
- `SIGSEGV` / `SIGABRT` crash with Claude Code (Bun runtime) under `--container-runtime gvisor`; retries all fail → D7 (JSC JIT incompatible with gVisor W^X restrictions; AWF ≥ github/gh-aw-firewall#6276 auto-injects `BUN_JSC_useJIT=0`; for older AWF pass `--env BUN_JSC_useJIT=0`)

### 4. Check for known gaps and notable fixes

If the best match is one of the known open gaps (Kata Containers runtime support, `--enable-dind` cleanup, enterprise header-injection extension points, or the remaining `GH_HOST` leak to user steps), say so explicitly instead of implying there is a shipped fix.

A28 / github/gh-aw-firewall#9183 — gh-aw compiler must relocate Pi's log to `/tmp/gh-aw/sandbox/agent/logs/pi-streaming.jsonl` and align consumers with the runner-side source. The temporary workaround symlinks the compiled tee path to the real child file, then bind-mounts that file `:rw` at the child path; the symlink is not the mount destination. See `docs/arc-dind.md`.

A29 / github/gh-aw-firewall#9352 — gh-aw `parse_token_usage.cjs` must consume `AWF_TOKEN_USAGE_LOG`.

A13 / github/gh-aw-firewall#5693, github/gh-aw-firewall#5696 — ARC/DinD split-fs base-userland staging is **fixed in AWF v0.27.15**: set `runner.topology: "arc-dind"` in the AWF config JSON. The `sysroot-stage` init container copies the signed `build-tools` image filesystem into a `sysroot` volume mounted at `/host:ro` before the agent starts.

A16 / github/gh-aw-firewall#5739 — ARC/DinD sysroot filter over-broad (drops workspace mounts under `_work/`) is **fixed** in AWF version including github/gh-aw-firewall#5739. Filter now only drops dot-directories and the home root; workspace paths under `_work/` now pass through.

A17 / github/gh-aw-firewall#5985, github/gh-aw-firewall#5986 — `build-tools` digest pinning is **fixed** in AWF version including github/gh-aw-firewall#5986. `'build-tools'` is now a valid key for `--image-tag build-tools=sha256:<digest>`.

A18 / github/gh-aw-firewall#6684, github/gh-aw#48658 — Under `runner.topology: arc-dind`, XDG-respecting tools (Flutter, etc.) fail with `EACCES` writing directly under `/home/runner` (for example `/home/runner/tool_state`) because `XDG_CONFIG_HOME` is set to the stale, root-owned `/home/runner` before `HOME` is updated to the writable `${RUNNER_TEMP}/gh-aw/home` path. `engine.env` is sourced before this export, so `XDG_CONFIG_HOME` overrides there are silently overwritten. **Fixed in gh-aw (PR github/gh-aw#48658, merged 2026-07-28):** `XDG_CONFIG_HOME` is now exported after `HOME` is reassigned to the writable arc-dind path. Upgrade gh-aw to the version including github/gh-aw#48658. **Workaround (older gh-aw):** Setting `XDG_CONFIG_HOME` in `engine.env` is ineffective because the later shell export overwrites it; override `HOME` to the writable path instead (e.g. add `HOME=${RUNNER_TEMP}/gh-aw/home` to `engine.env`).

A19 / github/gh-aw#50217, github/gh-aw-firewall#6948, github/gh-aw-firewall#6958, github/gh-aw-firewall#6959 — On ARC/DinD, `create_pull_request` fails with `No patch file found` / `No patch or bundle files found in: /tmp/gh-aw` even though the safeoutputs MCP server inside the agent container reports it successfully wrote `aw-.patch`/`aw-.bundle`. The `/tmp/gh-aw:/tmp/gh-aw:rw` bind mount used for the safeoutputs patch/bundle handoff was not passed through AWF's existing `--docker-host-path-prefix` normalization (`src/services/host-path-prefix.ts`, `translateBindMountHostPath()`), so in DinD split-filesystem topologies the Docker daemon resolves the bind source against its own filesystem rather than the runner's staged path, and writes made inside the container land somewhere the runner-side ingestion step never sees. **Fixed in AWF (PR github/gh-aw-firewall#6959, merged 2026-08-05):** the safeoutputs exchange mount source is now built through the same `docker-host-path-prefix` translation path as other agent bind mounts (container target stays `/tmp/gh-aw`; only the host-side bind source changes when a prefix is configured). Upgrade AWF to include github/gh-aw-firewall#6959.

A20 / github/gh-aw-firewall#7239, github/gh-aw-firewall#7244 — Under `runner.topology: arc-dind`, `filterAgentVolumesForSysroot()` (`src/services/optional-services.ts`) dropped every mount targeting `/host$HOME`, including the compiler-supplied writable home (`${RUNNER_TEMP}/gh-aw/home`), because it could not distinguish AWF's own unshared `${workDir}-chroot-home` mount (correctly dropped) from a caller-supplied, daemon-visible home mount. This caused either `awf-agent` startup failure (runc cannot create the ~30 credential-hiding `/dev/null` overlay mountpoints under `/host$HOME`) or, once worked around, an entrypoint abort at `mkdir -p /host$HOME/.m2` under `set -e`. **Fixed in AWF (PR github/gh-aw-firewall#7244, merged 2026-08-11):** home mounts whose target matches an explicitly supplied `--mount`/`config.volumeMounts` spec now survive the sysroot filter (the caller vouches for daemon-visibility); AWF's own workDir-based chroot-home mount is still dropped. If no writable `/host$HOME` survives, `/dev/null` credential overlays under that path are skipped with a warning instead of failing runc startup. `containers/agent/entrypoint.sh`'s JVM proxy pre-seeding now guards its `mkdir -p .../.m2` call and logs+skips instead of aborting under `set -e` when the chroot home is read-only. `buildCustomVolumeMounts()` (`src/services/agent-volumes/workspace-mounts.ts`) also stops re-prefixing targets that already start with `/host`, fixing a related double-`/host` bug for `--mount src:/host/path:ro` specs. Upgrade AWF to include github/gh-aw-firewall#7244. **Not addressed:** gh-aw emitting `${RUNNER_TEMP}/gh-aw` read-only over the chroot home, and its `DOCKER_HOST` gate on the chroot config patch — both require changes in `github/gh-aw`.

A21 / github/gh-aw-firewall#7678, github/gh-aw-firewall#7679, github/gh-aw-firewall#7681, github/gh-aw-firewall#7728 — When a `filesystem.allowWrite` policy narrows `/tmp` to read-only, `awf-agent` startup can fail with `runc create failed: ... mkdirat ... read-only file system` for nested AWF control-plane mountpoints such as `/tmp/awf-init` or `/tmp/awf-runner-bin`. `/tmp/awf-lib` was helper-copy staging rather than a nested mountpoint; narrowing `/tmp` could silently prevent those copies. runc creates missing bind mountpoints with `mkdirat` against whichever bind already covers that destination; nested mountpoints under a now-read-only `/tmp` therefore fail with `EROFS`. On ARC/DinD split-filesystem runs with a `/tmp`-rooted `--docker-host-path-prefix`, shared-prefix detection also misclassified AWF's own workDir-derived binds as daemon-only and failed closed. **Fixed in AWF (PR github/gh-aw-firewall#7679, merged 2026-08-24):** init-signal moved to `/run/awf-init`; nested mountpoints are planned/created ahead of time via `planNestedMountpoints()`/`ensureNestedMountpoints()`; `isSharedDockerHostPathPrefix` now treats only literal `/tmp` as shared in ARC/DinD detection; legacy `/tmp/awf-init` compatibility binds remain for older pinned agent images; and `/tmp/awf-lib` helper staging (one-shot token protection library, Claude API key helper, `gh` CLI proxy wrapper, CA bundles, runner shims) moved to `/run/awf-lib`, eliminating silent degradation under `filesystem.allowWrite`. Startup now fails closed if the one-shot token library cannot be staged or if CLI proxying is enabled but the `gh` wrapper cannot be installed. Upgrade AWF to include github/gh-aw-firewall#7679.

A22 / github/gh-aw#56127, github/gh-aw-firewall#7788, github/gh-aw-firewall#7795 — `arc-dind` topology fails to start when Docker rejects AWF's compose `cap_drop` list with `invalid CapDrop: capability not supported by your kernel or not available in the current environment: "CAP_SYS_MODULE"` (or similar) on hosts such as Talos Linux that trim capabilities from the container capability bounding set. `src/services/squid-service.ts` and `src/services/agent-service.ts` hardcoded `cap_drop` entries for the Squid and agent containers without filtering them against the host/daemon's effective bounding set, so Docker Compose validation could fail before containers started. **Fixed in AWF (PR github/gh-aw-firewall#7795, merged 2026-08-28):** `cap_drop` is filtered against the effective host capability bounding set (read daemon-side from `/proc/self/status` `CapBnd` via a privileged probe container) before writing `docker-compose.yml`; capabilities already absent are omitted as safe no-ops. Upgrade AWF to include github/gh-aw-firewall#7795. Probe: `getHostCapabilityBoundingSet()` (`src/capability-filter.ts:78-89`) runs `docker run --rm --privileged --network=none alpine:latest cat /proc/self/status` against the daemon and decodes `CapBnd`; reproduce with `docker compose up` on a host missing `CAP_SYS_MODULE`; pre-fix compose fails with `invalid CapDrop`, post-fix compose starts normally.

B8 / github/gh-aw-firewall#5983 — Pre-flight EACCES on persistent runners from stale root-owned `/tmp/gh-aw/` dirs is **fixed** in AWF version including github/gh-aw-firewall#5983 (`preflight-reclaim.ts`). Workaround: `sudo rm -rf /tmp/gh-aw/sandbox`.

B9 / github/gh-aw-firewall#5783 — Current AWF mounts `/etc/pki/ca-trust` and `/etc/pki/tls` (github/gh-aw-firewall#6460). `copy_system_ca_bundle()` in `containers/agent/lib/chroot-staging.sh` builds a filtered store under `/run/awf-lib/trust`. It exports `SSL_CERT_DIR` for the `certs` directory and `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, and `GIT_SSL_CAINFO` for the `ca-certificates.crt` bundle (github/gh-aw-firewall#12576). Workaround (older AWF): copy `/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem` to a chroot-visible path and set `SSL_CERT_FILE`/`NODE_EXTRA_CA_CERTS`/`REQUESTS_CA_BUNDLE`/`CURL_CA_BUNDLE`/`GIT_SSL_CAINFO`.

B10 / github/gh-aw-firewall#6025 — `fixArtifactPermissionsForRootless()` compound `tag@digest` ref timeout is **fixed** in AWF version including github/gh-aw-firewall#6025. `resolvePermFixerImageRef()` now returns tag-only refs, eliminating registry I/O during `--pull never` repair. **Additional fix (github/gh-aw-firewall#6342 / github/gh-aw-firewall#6356, merged 2026-07-18):** Even with a tag-only ref, `docker run` was missing `--entrypoint sh`, causing AWF's `entrypoint.sh` to run in place of the repair command and wait ~30 s for an iptables-init container that never starts in this context. The fix adds `--entrypoint sh`, passes the command via `-c`, and captures stdout alongside stderr.

B11 / github/gh-aw-firewall#6072 — Rootless permission-repair diagnostics were too opaque and could mislead triage when the agent already exited non-zero. **Improved in AWF (PR github/gh-aw-firewall#6072, merged 2026-07-10)**: repair-container stderr is now included in the `[WARN]` message, and chroot-home cleanup noise is reduced by downgrading that log to `debug`.

B12 / github/gh-aw-firewall#6326, github/gh-aw-firewall#6328, github/gh-aw-firewall#9100 — On ARC/DinD, `EAI_AGAIN`/`ENOTFOUND` for a topology-attached DIFC proxy can persist even after the ordering fix. Kubernetes `search` domains plus `ndots:5` can make Alpine/musl expand the single-label Docker peer name before its direct lookup, even when the peer is attached to `awf-net`. Inspect cli-proxy's `/etc/resolv.conf`; PR github/gh-aw-firewall#9100 sets `dns_search: []` on cli-proxy. On older AWF set `dns_search: []` for that Compose service. If the cluster resolver itself is unreachable, use the proxy IP or configure `dockerd --dns <cluster-dns-ip>`.

B13 / github/gh-aw-firewall#6189, github/gh-aw-firewall#6438, github/gh-aw-firewall#6473, github/gh-aw-firewall#6652, github/gh-aw-firewall#6658, github/gh-aw-firewall#6685, github/gh-aw-firewall#6689 — In `--network-isolation` mode, MCP tool calls to topology-attached peers or to a `difcProxyHost` were failing because those hosts were not included in `NO_PROXY`. **Fixed in AWF (PR github/gh-aw-firewall#6189, merged 2026-07-20):** topology peer hostnames are added to `NO_PROXY`. **Fixed in AWF (PR github/gh-aw-firewall#6438, merged 2026-07-20):** `config.difcProxyHost` (stripped of `:port`) is also added to `NO_PROXY`. **Fixed in AWF (PR github/gh-aw-firewall#6473, merged 2026-07-21):** topology peer hostnames and `difcProxyHost` are also auto-added to the Squid ACL allowlist. Upgrade to AWF including all three PRs. **Fixed in AWF (PR github/gh-aw-firewall#6658, merged 2026-07-27):** Topology-peer rules are now added to the policy manifest, closing the audit attribution gap. The block report no longer incorrectly flags `awmg-mcpg` as denied. Upgrade AWF to the version including github/gh-aw-firewall#6658. **Additional fix (PR github/gh-aw-firewall#6689):** `isInternalAwfDomain()` in `src/logs/internal-domain-filter.ts` filters `TCP_DENIED` log entries whose destination is a `172.30.0.0/24` IP or single-label hostname (Docker container names always single-label) from both the runtime `⚠️ Firewall blocked N domain(s)` warning and `awf logs stats/summary` output. Upgrade AWF to the version including github/gh-aw-firewall#6689.

B14 / github/gh-aw-firewall#6339, github/gh-aw-firewall#6374 — After the centralized mount-policy refactor (github/gh-aw-firewall#6339), `~/.copilot/config.json` was incorrectly added to the credential deny list, causing AWF to overlay it with a read-only `/dev/null` bind mount. The Copilot CLI atomically rewrites this file at startup via temp-file + rename; the read-only overlay makes the rename fail and the CLI exits silently (exit 1, ~0.5 s). **Fixed in AWF (PR github/gh-aw-firewall#6374, merged 2026-07-18):** `config.json` is removed from the deny list and restored to read-write. Workaround (older AWF): downgrade past github/gh-aw-firewall#6339 or pass `--keep-containers` and inspect for `EROFS`/rename errors.

B15 / github/gh-aw-firewall#6651, github/gh-aw-firewall#6657 — AWF startup fails with `--network-isolation is not yet supported with --enable-host-access` when `localhost` is in the domain allowlist. The gh-aw compiler (v0.82.x+) auto-enables `--enable-host-access` when `localhost` is in the allowlist and also emits `network.isolation: true` + `topologyAttach` unconditionally; the two flags are mutually exclusive in `src/cli.ts` with no overlap support. **Fixed in AWF (PR github/gh-aw-firewall#6657, merged 2026-07-28):** The mutual-exclusion guard is removed; `--enable-host-access` now coexists with `--network-isolation` in topology mode. In topology mode the agent is on an `internal` Docker network with no host route, so `--enable-host-access` only drives Squid port ACLs and the `host.docker.internal` hosts-file entry — no incompatible iptables changes. `allowHostServicePorts` (iptables-based GitHub Actions services) is still suppressed unconditionally. Upgrade AWF to version including github/gh-aw-firewall#6657.

B16 / github/gh-aw-firewall#6649, github/gh-aw-firewall#6655 — AWF rejects `--mount` entries whose host path contains an unexpanded `${VAR}` reference (for example `${TERRAFORM_CLI_PATH}/terraform:/usr/local/bin/terraform`) with a "host path must be absolute" error. The gh-aw compiler wraps `sandbox.agent.mounts` specs containing `${}` in single quotes in the generated shell invocation; Bash single quotes prevent variable substitution, so the literal string reaches AWF's volume validator instead of the resolved path. **Fixed in AWF (PR github/gh-aw-firewall#6655, merged 2026-07-27):** `expandEnvVarsInMount()` in `src/parsers/volume-parsers.ts` now expands `${VAR_NAME}` and `$VAR_NAME` patterns from `process.env` before path validation. If the variable is undefined, AWF emits a precise error (`Environment variable is not set: ${VAR_NAME}`) rather than a misleading path-absoluteness failure. Upgrade AWF to the version including github/gh-aw-firewall#6655.

B17 / github/gh-aw-firewall#6704, github/gh-aw-firewall#6705, github/gh-aw-firewall#7185, github/gh-aw-firewall#7188, github/gh-aw-firewall#7495, github/gh-aw-firewall#7499 — In `--network-isolation`/topology mode, Tailscale can install a policy-routing rule covering `0.0.0.0/0`, capturing the default route and making host-specific DNS servers (Azure DHCP DNS `168.63.129.16`, Tailscale Magic DNS `100.100.100.100`, link-local `169.254.x.x`) unreachable from the Docker bridge network. Squid's DNS queries black-hole and every CONNECT fails with `503 TCP_TUNNEL:HIER_NONE` (server field `-:-`). **Fixed in AWF (PR github/gh-aw-firewall#6705, merged 2026-07-29):** `filterForNetworkIsolation()` in `src/dns-resolver.ts` strips non-portable DNS servers before generating `squid.conf` when `config.networkIsolation` is true; falls back to `8.8.8.8`/`8.8.4.4` if all detected servers are non-portable. Override via `--dns-servers` if specific DNS is required in isolation mode. Upgrade AWF to version including github/gh-aw-firewall#6705. **Behavior changed again in AWF (PR github/gh-aw-firewall#7499, merged 2026-08-19):** the reachability-probe/filtering approach from github/gh-aw-firewall#6705 and github/gh-aw-firewall#7188 was removed entirely. `filterForNetworkIsolation()` now preserves all detected/explicit DNS servers unchanged in network-isolation mode — including Azure DHCP DNS, Tailscale Magic DNS, and link-local resolvers — since silently substituting public DNS breaks enterprise/cloud runners where the assigned resolver is private or policy-required and public DNS itself is blocked. Fallback to `DEFAULT_DNS_SERVERS` now only occurs when host DNS auto-detection finds no usable non-loopback resolver, not based on resolver classification. Upgrade AWF to include github/gh-aw-firewall#7499. Because AWF no longer routes around non-portable resolvers, a persisting `503 TCP_TUNNEL:HIER_NONE` after a Tailscale-up step should be handled with a `--dns-servers` override or Tailscale route/Magic DNS configuration.

B18 / github/gh-aw-firewall#6686, github/gh-aw-firewall#6690 — Azure CLI, Azure DevOps CLI, and Azure/ADO MCP servers fail inside the AWF agent sandbox because `.azure` was in `home.forbiddenSubdirs` (not `home.toolSubdirs`) in the canonical sandbox mount policy, and `AZURE_CONFIG_DIR`/`ADO_MCP_AUTH_TOKEN` were absent from the always-forwarded env var list. **Fixed in AWF (PR github/gh-aw-firewall#6690, merged 2026-07-28):** `.azure` added to `home.toolSubdirs` and removed from `home.forbiddenSubdirs` (applies to both compose and sbx runtimes); `AZURE_CONFIG_DIR` and `ADO_MCP_AUTH_TOKEN` added to the always-forwarded env vars in `src/services/agent-environment/env-passthrough.ts`. **Authentication caveat:** #6690 deliberately scrubs Azure token cache files (`msal_token_cache*`, `accessTokens.json`, `service_principal_entries.json`) — a pre-AWF `az login` session is **not** inherited by the sandbox; only account metadata (tenant IDs, subscription list) is mounted. The agent must perform OIDC re-login inside the sandbox using a fresh writable `AZURE_CONFIG_DIR` (e.g. `az login --federated-token $ARM_OIDC_TOKEN --service-principal --username $ARM_CLIENT_ID --tenant $ARM_TENANT_ID`); see github/gh-aw-firewall#6686 for the working pattern. Upgrade AWF to version including github/gh-aw-firewall#6690 to enable this in-sandbox re-login.

B19 / github/gh-aw#50384, github/gh-aw-firewall#6934, github/gh-aw-firewall#6939 — AWF fails on a primary error (e.g. topology-peer attach failure: `Failed to connect container "awmg-mcpg" to network "awf-net": ... No such container`), but the last prominent diagnostic consumers see is instead a large `[WARN] Could not fix squid log permissions: Error: Command failed with exit code 1: chmod -R a+rX ... Operation not permitted` dump from best-effort cleanup, obscuring the real root cause. `preserveDirectory()` in `src/artifact-preservation.ts` ran a direct host-side `chmod -R a+rX` on Squid-owned log directories during cleanup and logged the full `execa` error object at `warn` level whenever it failed with `EPERM`/`EACCES` — even though this is an expected, benign outcome on rootless runners. The existing Docker-based rootless permission repair (`fixArtifactPermissionsForRootless()`) already classified these as benign debug output, but the direct chmod path did not reuse that classifier. **Fixed in AWF (PR github/gh-aw-firewall#6939, merged 2026-08-04):** `preserveDirectory()` now reuses the same benign-permission-error classifier as `fixArtifactPermissionsForRootless()`, demoting expected `EPERM`/`EACCES` chmod cleanup failures to concise `debug` output while still surfacing unexpected cleanup failures as warnings. This preserves the primary startup error as the last prominent diagnostic. Upgrade AWF to include github/gh-aw-firewall#6939.

B21 / github/gh-aw-firewall#7148, github/gh-aw-firewall#7150 — Concurrent JVM-heavy builds (javac, Android manifest merger) inside the AWF agent container fail with `unable to create native thread` / `Cannot create worker GC thread`, and `/sys/fs/cgroup` inside the sandbox exposes no `pids.max`/`pids.current` (`ulimit -u` reports unlimited), so JVM tools have no way to discover or size against the real process/thread ceiling. AWF hardcoded Docker's `pids_limit` to 1000 with no visibility or configurability. **Fixed in AWF (PR github/gh-aw-firewall#7150, merged 2026-08-09):** a new `--pids-limit <n>` CLI flag (default 1000, matching prior behavior) with `container.pidsLimit` config-file support is plumbed through `cli-options.ts` → `validators/log-and-limits.ts` (`parsePidsLimit`) → `build-config.ts` → `services/agent-service.ts`. `containers/agent/entrypoint.sh` adds `mount_host_cgroupfs()` (best-effort) to bind-mount the container's delegated `/sys/fs/cgroup` read-only onto `/host/sys/fs/cgroup` so `pids.max`/`pids.current` are visible inside chroot. Upgrade AWF to include github/gh-aw-firewall#7150; raise the ceiling with `--pids-limit 4000` (or similar) for concurrent JVM builds.

B22 / github/gh-aw-firewall#7149, github/gh-aw-firewall#7152, github/gh-aw-firewall#7132 — Strict-security (`--network-isolation`, no `--legacy-security`) workflows cannot directly reach a GitHub Actions `services:` container that uses a raw protocol (for example Postgres on 5432) through `--enable-host-access` / `--allow-host-ports`. Strict topology omits the agent's `host.docker.internal` mapping and host-access iptables bypass, while raw clients such as `psql` cannot use Squid's HTTP `CONNECT` protocol. **Known unresolved:** AWF needs a supported strict-topology route for raw service protocols, and gh-aw must derive the required service ports. Until then, run direct service clients outside strict topology (for example with `--legacy-security`) or use a separately verified tunnel.

B23 / github/gh-aw-firewall#7130 (still open), github/gh-aw-firewall#7147, github/gh-aw-firewall#7151, github/gh-aw-firewall#7245 — Copilot-engine workflows fail with `spawn /usr/local/bin/copilot ENOENT` specifically when the runner's tool-cache already has `copilot-cli` installed (a cache hit). Two gaps contributed to the symptom. The still-open upstream gap is that gh-aw's `install_copilot_cli.sh` `activate_cached_copilot_bin()` prepends the cached dir to `PATH` and returns early on cache hits, skipping the wrapper install to `/usr/local/bin/copilot`, while the compiler-emitted harness (`copilot_harness.cjs`) always spawns that hardcoded absolute path. Before github/gh-aw-firewall#7245, AWF also mounted host `/usr`/`/usr/local` read-only without creating the missing hardcoded entry inside the chroot, so the harness failed unless the host symlink already existed. **Fixed on the AWF side (PR github/gh-aw-firewall#7245, merged 2026-08-11):** `containers/agent/entrypoint.sh` adds `resolve_chroot_binary_path()`, `ensure_usr_local_bin_shims()`, and `prepare_usr_local_bin_overlay()`, invoked after `copy_dind_runner_binary`. When `AWF_ENSURE_USR_LOCAL_BIN=copilot` is set (auto-set for Copilot runs in `tool-specific-environment.ts`), AWF resolves the real `copilot` binary from `$GITHUB_PATH`, `AWF_HOST_PATH`, staged bin dirs, or system dirs, and creates `/usr/local/bin/copilot` inside the chroot via a read-only symlink-farm overlay without modifying host `/usr/local/bin`. Upgrade AWF to include github/gh-aw-firewall#7245. **Older AWF only:** before invoking `awf`, use the host workaround `sudo ln -sf "$(command -v copilot)" /usr/local/bin/copilot`; it is unnecessary on patched AWF. The upstream installer/harness mismatch remains open in github/gh-aw-firewall#7130. PR github/gh-aw-firewall#7151 documents the older behavior and workaround.

B24 / github/gh-aw-firewall#7564, github/gh-aw-firewall#7565 — On native-root runners (AWF invoked as root without `sudo`, so no `SUDO_UID`), AWF fell back to the default sandbox uid/gid `1000:1000`. Root-owned files under `${RUNNER_TEMP}/gh-aw` (for example `mcp-config/mcp-servers.json`) mounted read-only into the agent were then unreadable by the sandbox identity, surfacing only as repeated `EACCES` retries from the harness; the error names `mcp-servers.json` but does not explain the native-root fallback ownership mismatch. **Fixed in AWF (PR github/gh-aw-firewall#7565, merged 2026-08-20):** `isNativeRootWithoutSudo()` (`src/host-identity.ts`) detects root execution without `SUDO_UID` and logs an explicit warning naming the fallback sandbox identity, and `repairRunnerTempGhAwOwnership()` (`src/config-writer.ts`) recursively `chown`s `${RUNNER_TEMP}/gh-aw` to the resolved sandbox uid/gid (`chown -h -P -R`, never following symlinks) before Docker Compose generation and container launch. Upgrade AWF to include github/gh-aw-firewall#7565. Probe: run AWF as root directly (no `sudo`) and look for `Host process is running as root with no SUDO_UID; AWF will use sandbox identity ...`; compare `stat -c '%U:%G' "$RUNNER_TEMP/gh-aw/mcp-config/mcp-servers.json"` before and after a run.

B25 / github/gh-aw-firewall#7593, github/gh-aw-firewall#7599 — On native-root runners (root, no `SUDO_UID` — e.g. AWS CodeBuild), the job silently exits 0 with no output even after PR github/gh-aw-firewall#7565's `${RUNNER_TEMP}/gh-aw` ownership repair; the agent never writes any file to the checkout. PR github/gh-aw-firewall#7565 repaired `${RUNNER_TEMP}/gh-aw` ownership for native-root runners but left `config.containerWorkDir` (the checkout, `--container-workdir "$GITHUB_WORKSPACE"`) root-owned while the agent runs as the fallback sandbox identity (uid 1000). The workspace is writable by *mount* but not by *ownership*, so every agent write silently fails and the job exits 0 — a false green costing a full agent session per run. **Fixed in AWF (PR github/gh-aw-firewall#7599, merged 2026-08-21):** `src/config-writer.ts` adds `repairContainerWorkDirOwnership(config)`, called from `writeConfigs()` alongside `repairRunnerTempGhAwOwnership()`; applies to `config.containerWorkDir` only when `isNativeRootWithoutSudo()` is true. Also adds `isDirectoryWritableByIdentity()` as a post-repair preflight (checks owner/group/other mode bits directly, since `access(2)` always succeeds as root) — throws with an explicit `chown -R <uid>:<gid> <workdir>` suggestion instead of silently proceeding. Fixing ownership also resolves git's `dubious ownership` error without needing `safe.directory`. Upgrade AWF to include github/gh-aw-firewall#7599. Probe: run AWF as native root (no `sudo`) on a runner where the checkout is root-owned; on unpatched AWF the job exits 0 with no agent writes; on patched AWF, check for either successful chown-and-proceed, or the explicit failure message `Host workspace is not writable by the sandbox identity (<uid>:<gid>): <path>`.

B26 / github/gh-aw#54371, github/gh-aw-firewall#7615, github/gh-aw-firewall#7635 — In `--network-isolation` mode, `gh api .../actions/artifacts/{id}/zip` or `gh run download` fails inside the agent sandbox with `error connecting to productionresultssa*.blob.core.windows.net` in ~350ms. Two independent changes created the failure: `gh-aw-mcpg` PR github/gh-aw-mcpg#10350 stopped auto-following the GitHub 302 redirect for artifact ZIP requests, so the `gh` CLI running inside cli-proxy must follow the `Location` header itself; meanwhile cli-proxy is intentionally isolated to `awf-net` only (no `awf-ext` egress, per github/gh-aw-firewall#7066), so it had no route to `productionresultssa*.blob.core.windows.net`. **Fixed in AWF (PR github/gh-aw-firewall#7635, merged 2026-08-22):** cli-proxy's HTTP(S) traffic is routed through Squid while cli-proxy remains isolated from `awf-ext`; Squid ACL scopes `*.blob.core.windows.net` access to requests from cli-proxy's fixed IP only (`http_access allow from_cli_proxy cli_proxy_artifact_storage`), preserving blocklist precedence and SSL Bump behavior. Azure Blob storage is not added to the agent's general domain allowlist. Upgrade AWF to include github/gh-aw-firewall#7635. Probe: reproduce with `gh run download <id>` or `gh api .../actions/artifacts/{id}/zip` inside a `--network-isolation` agent sandbox; on patched AWF inspect Squid `access.log` for an ACL entry scoping `*.blob.core.windows.net` to the cli-proxy source IP.

B27 / github/gh-aw#56463, github/gh-aw-firewall#7809, github/gh-aw-firewall#7817 — Docker Compose refuses to start AWF containers with repeated warnings `a network with name awf-net exists but was not created for project "awf-<id>"` on persistent self-hosted runners. `generateDockerCompose()` named the Docker network `awf-net` without `external: true` or a project-scoped/unique name, so a stale network left behind by a killed or timed-out previous AWF run could be treated as belonging to a different project and block startup. **Fixed in AWF (PR github/gh-aw-firewall#7817, merged 2026-08-28):** AWF reclaims orphaned fixed-name Docker networks (`awf-net`) before `docker compose up`. Upgrade AWF to include github/gh-aw-firewall#7817. Probe: `docker network ls | grep awf-net` before a run; a stale `awf-net` not associated with a live compose project reproduces the mode, and patched AWF reclaims it automatically before compose up.

B29 / github/gh-aw-firewall#8015, github/gh-aw-firewall#8021 — `codex`-engine workflows can abort with `report_incomplete` and "context-rebuild circuit breaker tripped" after repeated failures to `cd` into the expected workspace path. `--container-workdir` was not guaranteed to be bind-mounted inside the chroot, so `entrypoint.sh` fell back to `/`. **Fixed in AWF (PR github/gh-aw-firewall#8021, merged 2026-09-02):** `buildContainerWorkDirMounts()` emits an explicit `<workdir>:<workdir>:rw` mount when needed, refuses hidden roots, and warns when the host directory is absent. Upgrade AWF to include github/gh-aw-firewall#8021.

B30 / github/gh-aw-firewall#8014, github/gh-aw-firewall#8023 — A pre-egress AWF startup failure can leave no Squid `access.log`, causing `awf logs summary`/`stats` to report only "no log sources found" and lose the underlying error. **Fixed in AWF (PR github/gh-aw-firewall#8023, merged 2026-09-02):** AWF writes redacted `awf-startup-error.json` with timestamp, phase, and message; log discovery and stats/summary recognize it. Check the preserved proxy-logs directory for that file and upgrade AWF to include github/gh-aw-firewall#8023.

B33 / github/gh-aw-firewall#8249, github/gh-aw-firewall#8251, github/gh-aw-firewall#8615, github/gh-aw-firewall#8624 — Squid log ownership is repaired before diagnostics and preservation. **Additional fix (PR github/gh-aw-firewall#8624, merged 2026-09-16):** when topology startup recreates Squid to apply new `extra_hosts`, startup preflight repairs ownership of only `access.log`, `audit.jsonl`, and `cache.log` before Squid drops to the `proxy` user. This best-effort, non-recursive repair prevents stale logs from making `docker compose up -d` fail without introducing a new startup-abort path.

D8 / github/gh-aw-firewall#6401, github/gh-aw-firewall#6326 — Under `--container-runtime gvisor` or raw `runsc`, MCP calls to the gateway at `172.30.0.1:8080` could be misrouted through Squid and fail with `403 ERR_ACCESS_DENIED` because gVisor's userspace netstack does not use the host iptables DNAT bypass. **Fixed in AWF (PR github/gh-aw-firewall#6401)**: `runtimeUsesIptables()` now skips `awf-iptables-init` for `gvisor`, its `runsc` alias, and `sbx`, and the MCP gateway plus `host.docker.internal` are added to `NO_PROXY` for proxy-aware clients. Caveat: proxy-unaware raw sockets (for example `/dev/tcp`) still fail with `No route to host` under gVisor.

D9 / github/gh-aw-firewall#6336 — sbx microVMs previously mounted the entire host `$HOME`, exposing credentials such as `~/.aws/credentials`, `~/.ssh/id_rsa`, and `~/.docker/config.json`. **Fixed in AWF (PR github/gh-aw-firewall#6336)**: sbx now mounts only whitelisted home subdirectories, and `scrubHomeCredentials()` / `restoreHomeCredentials()` temporarily move nested credential files out of the mounted tree during sandbox lifetime.

D10 / github/gh-aw-firewall#6407 — On `--container-runtime sbx`, the Copilot CLI installed rootless to `~/.local/bin` was not found because sbx executes commands via `bash -lc` (login shell), and login initialization can reset PATH and discard `--env PATH=...`. **Fixed in AWF (PR github/gh-aw-firewall#6407, merged 2026-07-19):** sbx now wraps the executed command with `export PATH="$HOME/.local/bin${PATH:+:$PATH}"` after login initialization (`withLocalBinOnPath()` in `sbx-manager.ts`). Workaround (older AWF): invoke `$HOME/.local/bin/copilot` directly, or prefix the agent command with `export PATH="$HOME/.local/bin${PATH:+:$PATH}"; ...`.

D12 / github/gh-aw-firewall#6810, github/gh-aw-firewall#6811 — Copilot runs using `model: auto` under isolated runtimes (`--container-runtime gvisor` or `sbx`) could fail before agent start with `awf-reflect: request failed: fetch failed` plus `Model "auto" has no AI credits pricing and no default pricing is configured` when `apiProxy.maxAiCredits` was enabled. **Fixed in AWF (PR github/gh-aw-firewall#6811, merged 2026-08-01):** api-proxy `checkUnknownModelRejection` now allows Copilot `auto` through pre-flight (`provider === 'copilot' && model.toLowerCase() === 'auto'`) and charges credits from the response's resolved model metadata. Non-Copilot providers still reject unresolved `auto`. Workaround (older AWF): pin a concrete priced model (for example `model: claude-sonnet-4.6`).

D13 / github/gh-aw-firewall#8250, github/gh-aw-firewall#8252, github/gh-aw-firewall#8568, github/gh-aw-firewall#8575 — With `--container-runtime sbx` and `network.verifySbxEgress`/`--verify-sbx-egress` enabled, AWF can fail closed before agent startup with `Direct sbx egress reached 1.1.1.1 without proxy environment variables` despite healthy Squid checks. A persistent result means the long-lived `sbx daemon` was started or restarted without `DOCKER_SANDBOXES_PROXY` pointing to AWF's published Squid endpoint; start/restart it with `DOCKER_SANDBOXES_PROXY=http://host.docker.internal:3128` (or the appropriate Squid gateway). **Additional fix (PR github/gh-aw-firewall#8575, merged 2026-09-15):** a transient Squid-startup race can produce one bypass hit while proxy chaining comes up, so `assertSbxEgressEnforced` retries up to 3 times, 2 seconds apart. Probe execution failures still throw immediately and persistent bypasses still fail closed. See `docs/sbx-integration.md` and inspect `sbx daemon status` for the daemon-level contract.

D14 / github/gh-aw-firewall#8620, github/gh-aw-firewall#8622, github/gh-aw-firewall#8727, github/gh-aw-firewall#8728, github/gh-aw-firewall#8767, github/gh-aw-firewall#8801 — On `--container-runtime cloud-hypervisor`, the secure-launcher version probe could abort with `"cloud-hypervisor --version" exited with code undefined` when a staged binary was signal-terminated, missing/not executable, or incomplete. **Fixed in AWF (PR github/gh-aw-firewall#8622, merged 2026-09-16):** probe errors report both `exitCode` and `signalCode`; zero-size staged artifacts are rejected before hashing/execution; unsupported runner/KVM hosts raise `CloudHypervisorUnsupportedHostError` and fall back to Docker. Artifact-trust, digest, version, and configuration failures remain fail-closed. Upgrade AWF to include github/gh-aw-firewall#8622. **Further fixed in AWF (PR github/gh-aw-firewall#8801, merged 2026-09-20):** the `--version` probe for both the Cloud Hypervisor and virtiofsd binaries is now retried up to 3 times (250 ms apart) before failing, since the staged artifact's digest is already trusted by this point and a single failure is more likely a transient exec hiccup. Deterministic errors (`ENOENT`/`EACCES`/`EISDIR`/`ENOTDIR`/`ENOEXEC`) skip the retry and fail closed immediately. Upgrade AWF to include github/gh-aw-firewall#8801.

D15 / github/gh-aw-firewall#8827, github/gh-aw-firewall#8834, github/gh-aw-firewall#8835, github/gh-aw-firewall#8866 — On `--container-runtime cloud-hypervisor`, preflight could abort the whole engine run with `code=EACCES` while probing the staged `cloud-hypervisor` binary, even though the artifact was root-owned mode `0555` and digest-verified: the executable snapshot lived under `/run/awf-cloud-hypervisor`, a runtime-state `tmpfs` that hardened hosts mount `noexec`. **Fixed in AWF (PR github/gh-aw-firewall#8835, merged 2026-09-21):** executable snapshots are staged under `/var/lib/awf-cloud-hypervisor/trusted-artifacts` while `/run/awf-cloud-hypervisor` keeps runtime state only, and `EACCES` failures report uid/gid/groups, mount options, and per-path-component stat/ACL data. **Follow-up (PR github/gh-aw-firewall#8866):** preflight now refuses to stage when the trusted-artifact root resolves to a `noexec` mount, naming the mount point and its options. Confirm with `findmnt -no TARGET,OPTIONS /var/lib/awf-cloud-hypervisor`.

D16 / github/gh-aw-firewall#9012, github/gh-aw-firewall#9016, github/gh-aw-firewall#9017 — NVX and Cloud Hypervisor confinement verification intermittently rejected a VMM when worker threads started or exited between snapshots of `/proc/<pid>/task` and the later cgroup/namespace reads. **Fixed in AWF (PRs github/gh-aw-firewall#9016 and github/gh-aw-firewall#9017, merged 2026-09-26):** re-verification tolerates benign thread churn while fully checking new or recycled TIDs; it still fails closed on process identity/executable changes, a vanished main thread, policy-violating threads, or exceeding the thread bound. Upgrade AWF to include both PRs.

C7 / #5615 — DIFC proxy enterprise-host awareness for `*.ghe.com` data-residency is not yet implemented in the companion projects; AWF ≥ v0.27.12 provides improved diagnostics (HTTP status + targeted hint) but the underlying cause remains unresolved.

C8 / github/gh-aw-firewall#5872 — Copilot Business `token` prefix short-circuit on GHEC is **fixed** in AWF version including github/gh-aw-firewall#5872. **Additional fix (github/gh-aw-firewall#6237):** `gh-aw`'s offline mode sets `COPILOT_PROVIDER_API_KEY=dummy-byok-key-for-offline-mode` as a sentinel. In AWF before github/gh-aw-firewall#6237, this sentinel was treated as a real BYOK key, suppressing the GitHub-token auth path and producing `400` on Business/Enterprise targets. Fixed by treating `dummy-byok-key-for-offline-mode` as a non-credential sentinel (same class as AWF placeholder tokens).

C9 / github/gh-aw-firewall#6989, github/gh-aw-firewall#6991 — `400 bad request: Authorization header is badly formatted` on the derived GHEC data-residency Copilot target `copilot-api.<tenant>.ghe.com` is distinct from C8's `api.business.githubcopilot.com` case. `copilotTargetRequiresGitHubTokenPrefix()` did not recognize inferred `copilot-api.*.ghe.com` endpoints as GitHub-hosted GHEC data-residency targets requiring the `token` prefix, so GitHub OAuth/PAT credentials were sent as `Bearer`. **Fixed in AWF (PR github/gh-aw-firewall#6991, merged 2026-08-08):** `isGhecCopilotApiTarget()` sends GitHub OAuth/PAT credentials with `token` for derived `copilot-api.*.ghe.com` targets while preserving `Bearer` for BYOK credentials and the standard Copilot endpoint. Upgrade AWF to include github/gh-aw-firewall#6991.

C10 / github/gh-aw-firewall#8035, github/gh-aw-firewall#8038 — Fine-grained GitHub PATs (`github_pat_...`) sent to Copilot Business, Enterprise, and canonical GHEC targets used the wrong Authorization scheme; canonical GHEC `/models` discovery also missed GitHub-hosted handling, and a legacy isolation placeholder could override the real credential. **Fixed in AWF (PR github/gh-aw-firewall#8038, merged 2026-09-02):** credential kind now selects `Bearer` for fine-grained PATs, GHEC catalog calls receive `X-GitHub-Api-Version: 2026-07-01`, integration identity uses the documented precedence, and the legacy placeholder is rejected for inference. Upgrade AWF to include github/gh-aw-firewall#8038.

D7 / github/gh-aw-firewall#6260, github/gh-aw-firewall#6261, github/gh-aw-firewall#6276 — Claude Code (Bun/JSC) crashes with `SIGSEGV`/`SIGABRT` under `--container-runtime gvisor` because JSC JIT is incompatible with gVisor's W^X memory restrictions. **AWF (PR github/gh-aw-firewall#6276) automatically sets `BUN_JSC_useJIT=0`** at runtime via `buildToolEnvironment()` when Claude runs under gVisor — no workflow change required. For older AWF builds without github/gh-aw-firewall#6276, pass `--env BUN_JSC_useJIT=0` as a manual fallback.

D11 / github/gh-aw-firewall#6558 — gVisor + Node.js v22 V8 ESM startup crash root cause remains unresolved (`SIGABRT` `StringBytes::Encode` assertion and occasional exit 139). **Mitigated in AWF (PR github/gh-aw-firewall#6514, merged 2026-07-23):** `runAgentCommand()` does a one-shot retry (`MAX_GVISOR_AGENT_RETRIES = 1`) when gVisor exits 134/139 within `GVISOR_STARTUP_CRASH_WINDOW_MS = 30_000`, but this does not prevent the underlying crash.

B35 / github/gh-aw-firewall#9028, github/gh-aw-firewall#9029 — Host-side gh-aw steps such as `validateMemoryStep` fail with `EACCES` writing under `/tmp/gh-aw` after the UID-remapped AWF agent exits. **Fixed in AWF (PR github/gh-aw-firewall#9029, merged 2026-09-26):** the agent entrypoint sets `umask 0002` for the user command and runs `relax_gh_aw_shared_permissions()` as root after command exit to add group-write to `/tmp/gh-aw` without making it world-writable. Upgrade AWF to include github/gh-aw-firewall#9029.

B37 / github/gh-aw-firewall#11130 — gh-aw PR #75443 fixes the confirmed safeoutputs child-container identity omission; PR #75445 adds `runner.installation: rootless`, and #75446 adds automatic rootless fallback when passwordless sudo is unavailable. Apply those behaviors only on compiler/setup versions containing the changes, and retain mode 0600 config permissions. PR #75444 improves unprivileged cleanup, but legacy `/tmp/gh-aw` cleanup and full per-run private runtime-root isolation remain incomplete. The v1.0.1 gateway generator already emits `--user`; request the original lock and compiler metadata before attributing a gateway identity failure. Keep release bounds unknown. Probe: use B37's read-only registry command to count total versus `--rootless` lines for both `install_copilot_cli.sh` and `install_threat_detect_binary.sh`; counts alone do not prove cleanup or identity defects. Do not add passwordless sudo or widen permissions, and do not treat a renamed shared directory as run-scoped cleanup isolation.

### 5. Avoid duplicate triage

Search existing issues before creating a new one. If an open issue already tracks the same failure mode and remediation, add a concise comment to the current thread instead of creating another issue.

## Output Requirements

Produce a structured triage report with these sections:

### Summary
- environment class
- primary symptom
- confidence level

### Matched Failure Mode
- failure mode ID
- why it matches
- any alternate candidates still in play

### Recommended Fix
- concrete AWF flag, config field, env var, or version bump
- whether the fix is available now or still unresolved

### Next Probe
- only when more evidence is required

### Citations
- include the matched failure mode issue numbers from the imported catalog

## Safe Output Policy

- Use `add-comment` when the current issue or PR already has enough context for a useful diagnosis.
- Use `create-issue` only when follow-up tracking is needed in a separate triage issue. Prefix is already configured.
- Use `noop` when the report is outside the self-hosted runner doctor scope or no visible action is needed.
