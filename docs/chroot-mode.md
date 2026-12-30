# Chroot Mode

## Overview

AWF always runs in **chroot mode**, providing **transparent host binary execution** within the firewall's network isolation. User commands run inside a `chroot /host` jail, making the host filesystem appear as the root filesystem. This allows commands to use host-installed binaries (Python, Node.js, Go, etc.) with their normal paths, while all network traffic remains controlled by the firewall.

**Key insight**: Chroot changes the filesystem view, not network isolation. The agent sees the host filesystem as `/`, but iptables rules still redirect all HTTP/HTTPS traffic through Squid.

**Primary use case**: Running AI agents on GitHub Actions runners where Python, Node.js, Go, and other tools are pre-installed. Instead of bundling everything in the container, use the host's tooling directly.

## How It Works

### Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Host (GitHub Actions Runner)                                            │
│                                                                         │
│  ┌───────────────────────────────────────────────────────────────────┐ │
│  │ Docker Network Namespace (awf-net: 172.30.0.0/24)                 │ │
│  │                                                                    │ │
│  │   ┌──────────────────────────┐     ┌──────────────────────────┐  │ │
│  │   │ Agent Container          │     │ Squid Container          │  │ │
│  │   │ (172.30.0.20)            │────→│ (172.30.0.10)            │──┼─┼→ Internet
│  │   │                          │     │                          │  │ │
│  │   │ chroot /host             │     │ Domain ACL filtering     │  │ │
│  │   │ └─ command runs here     │     │                          │  │ │
│  │   │    sees host filesystem  │     │                          │  │ │
│  │   │    as /                  │     │                          │  │ │
│  │   └──────────────────────────┘     └──────────────────────────┘  │ │
│  │   ↑ iptables NAT redirects all HTTP/HTTPS to Squid               │ │
│  └───────────────────────────────────────────────────────────────────┘ │
│                                                                         │
│  Host binaries: /usr/bin/python3, /usr/bin/node, /usr/bin/curl, etc.  │
└─────────────────────────────────────────────────────────────────────────┘
```

### Execution Flow

```
Container starts
    ↓
entrypoint.sh runs as root (container context)
    ↓
iptables rules applied (redirect HTTP/HTTPS to Squid)
    ↓
If AWF_CHROOT_ENABLED=true:
    ↓
    1. Verify capsh exists on host
    2. Mount container-scoped procfs at /host/proc (for Java/dotnet)
    3. Copy DNS configuration to /host/etc/resolv.conf
    4. Map host user by UID
    5. Write command to temp script with PATH setup
    6. chroot /host
    7. Drop capabilities (`CAP_SYS_CHROOT`, `CAP_SYS_ADMIN`; `NET_ADMIN` is never granted to the agent, see [execution.sh](../containers/agent/lib/execution.sh))
    8. Switch to host user
    9. Execute command
    ↓
All child processes inherit chroot environment
All HTTP/HTTPS traffic → Squid proxy → Domain filtering
```

### What Changes in Chroot Mode

| Aspect | Without Chroot | With Chroot |
|--------|----------------|-------------|
| Filesystem root | Container's / | Host's / (via `chroot /host`) |
| Binary resolution | Container's `/usr/bin/python3` | Host's `/usr/bin/python3` |
| Host filesystem | Accessible at `/host` | Accessible at `/` |
| User context | awfuser (container) | Host user (by UID) |
| PATH | Container PATH | Reconstructed for host binaries |
| Network isolation | iptables → Squid | iptables → Squid (unchanged) |

### Procfs Mounting for Java and .NET

As of v0.13.13, chroot mode mounts a fresh container-scoped procfs at `/host/proc` to support Java and .NET runtimes:

**Why this is needed:**
- Java's JVM requires access to `/proc/cpuinfo` for CPU detection
- .NET's CLR requires `/proc/self/exe` to resolve the runtime binary path
- Static bind mounts of `/proc/self` always resolve to the parent shell, not the current process

**How it works:**
1. Before chroot, the entrypoint mounts a fresh procfs: `mount -t proc -o nosuid,nodev,noexec,hidepid=2 proc /host/proc`
2. This requires `CAP_SYS_ADMIN` capability, which is granted during container startup
3. The procfs is container-scoped, showing only container processes (not host processes)
4. `CAP_SYS_ADMIN` is dropped via capsh before executing user commands
5. The command script writes the user command directly (not wrapped in an extra `bash -c` layer), ensuring runtimes see their own binary via `/proc/self/exe` instead of `/bin/bash`

**Security implications:**
- The mounted procfs only exposes container processes, not host processes
- Mount operation completes before user code runs (capability dropped)
- procfs is mounted with security restrictions: `nosuid,nodev,noexec,hidepid=2` (`hidepid=2` hides `/proc/<pid>` entries owned by other users, including root-owned PID 1; same-UID processes remain visible subject to normal permissions)
- User code cannot unmount or remount (no `CAP_SYS_ADMIN`, umount blocked in seccomp)

**Backwards compatibility:**
- Existing code continues to work without changes
- Java and .NET commands now succeed in chroot mode (previously failed with cryptic errors)
- No impact on non-chroot mode

## Usage

### Basic Usage

```bash
# Run a command using host binaries
sudo awf --allow-domains api.github.com \
  -- python3 -c "import requests; print(requests.get('https://api.github.com').status_code)"

# Run with environment variable passthrough
sudo awf --env-all --allow-domains api.github.com \
  -- curl https://api.github.com
```

### Combined with --env-all

The `--env-all` flag passes host environment variables:

```bash
sudo awf --env-all --allow-domains api.github.com \
  -- bash -c 'echo "Home: $HOME, User: $USER"'
```

Environment variables preserved include:
- `GOPATH`, `PYTHONPATH`, `NODE_PATH` (tool configuration)
- `GOROOT` (automatically passed for Go support on GitHub Actions)
- `HOME` (user's real home directory)
- `GITHUB_TOKEN`, `GH_TOKEN` (credentials)
- Custom environment variables

**Note**: System variables like `PATH`, `PWD`, and `SUDO_*` are excluded for security. PATH is reconstructed inside the chroot.

### Go Runtime Support

Go on GitHub Actions uses "trimmed" binaries that require `GOROOT` to be explicitly set. AWF automatically handles this:

1. If `GOROOT` is set in the environment, it's passed to the chroot via `AWF_GOROOT`
2. The entrypoint script exports `GOROOT` in the command script
3. Go commands work transparently in chroot mode

For GitHub Actions workflows, ensure GOROOT is captured after `actions/setup-go`:

```yaml
- name: Setup Go
  uses: actions/setup-go@v5
  with:
    go-version: '1.22'

- name: Capture GOROOT
  run: |
    echo "GOROOT=$(go env GOROOT)" >> $GITHUB_ENV
```

### GitHub Actions Example

```yaml
- name: Run AI agent with host tools
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
  run: |
    sudo -E npx awf \
      --env-all \
      --allow-domains api.github.com,github.com \
      -- copilot -p "Review this PR" --allow-tool github
```

## Volume Mounts

In chroot mode, selective paths are mounted for security instead of the entire filesystem:

### Policy-Backed Read-Only Mounts (System Binaries)

| Host Path | Container Path | Purpose |
|-----------|----------------|---------|
| `/usr` | `/host/usr:ro` | System binaries and libraries |
| `/bin` | `/host/bin:ro` | Essential binaries |
| `/sbin` | `/host/sbin:ro` | System binaries |
| `/lib` | `/host/lib:ro` | Shared libraries |
| `/lib64` | `/host/lib64:ro` | 64-bit shared libraries |
| `/opt` | `/host/opt:ro` | Tool cache (Python, Node, Go) |
| `/sys` | `/host/sys:ro` | Kernel sysfs |
| `/dev` | `/host/dev:ro` | Device nodes (`/dev/null` is re-added read-write, see below) |
| `/etc/ssl` | `/host/etc/ssl:ro` | SSL certificates |
| `/etc/ca-certificates` | `/host/etc/ca-certificates:ro` | CA certificates |
| `/etc/pki/ca-trust/extracted` | `/host/etc/pki/ca-trust/extracted:ro` | RHEL/Amazon Linux extracted CA bundle roots (mounted only when the host path exists) |
| `/etc/pki/tls/certs` | `/host/etc/pki/tls/certs:ro` | RHEL/Amazon Linux CA certificate directory (mounted only when the host path exists) |
| `/etc/alternatives` | `/host/etc/alternatives:ro` | Alternatives symlinks |
| `/etc/ld.so.cache` | `/host/etc/ld.so.cache:ro` | Dynamic linker cache |
| `/etc/nsswitch.conf` | `/host/etc/nsswitch.conf:ro` | Name service switch config |

The system and `/etc` lists come from the central policy in
[`sandbox-mount-policy.json`](../src/config/sandbox-mount-policy.json) (see
[Sandbox Mount Policy](mount-policy.md)); mounts are built in
[`system-mounts.ts`](../src/services/agent-volumes/system-mounts.ts) and
[`etc-mounts.ts`](../src/services/agent-volumes/etc-mounts.ts).

### Additional Identity and Generated Mounts

These mounts are added separately from the central mount policy in non-sysroot
Compose mode. Sysroot-stage mode provides its own `/etc` contents.

| Source | Container Path | Purpose |
|--------|----------------|---------|
| `/etc/passwd` and `/etc/group` (or staged/synthesized identity files in DinD) | `/host/etc/passwd:ro` and `/host/etc/group:ro` | User and group lookup; added by [`etc-mounts.ts`](../src/services/agent-volumes/etc-mounts.ts) |
| Generated chroot hosts file | `/host/etc/hosts:ro` | Host entries plus applicable allowed-domain and internal-service entries; generated by [`hosts-file.ts`](../src/services/agent-volumes/hosts-file.ts) |

The generated hosts file is mounted by the volume builder for non-sysroot
Compose runs; sysroot-stage mode uses the sysroot's `/etc/hosts`.

When the runner tool cache resolves to an existing directory (from
`config.runnerToolCachePath`, `RUNNER_TOOL_CACHE`, or `~/work/_tool`, in that
order), it is also bound read-only at its host path under `/host`
(`/host<toolcache>:ro`); see
[`runner-tool-cache.ts`](../src/runner-tool-cache.ts) and
[`home-strategy.ts`](../src/services/agent-volumes/home-strategy.ts).

When `chroot.binariesSourcePath` is set in stdin config, AWF also mounts:

| Host Path | Container Path | Purpose |
|-----------|----------------|---------|
| `chroot.binariesSourcePath` | `/host/tmp/awf-runner-bin:ro` | Overlay runner-installed binaries in chroot PATH (prepended as `/tmp/awf-runner-bin`) |

**Note:** As of v0.13.13, `/proc` is no longer bind-mounted. Instead, a fresh container-scoped procfs is mounted at `/host/proc` during entrypoint initialization. This provides dynamic `/proc/self/exe` resolution required by Java and .NET runtimes.

**System CA Trust Store:** Before user code runs, the entrypoint builds a filtered, private CA store from the host's CA inputs (the `/etc/ssl/certs` and `/etc/pki/tls/certs` directories, the `/etc/ssl/cert.pem`, `/etc/pki/tls/cert.pem`, and `/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem` bundles, plus any staged AWF CA or `NODE_EXTRA_CA_CERTS` input), applying AWF's distrust policy. The store is written to `/run/awf-lib/trust/` (`ca-certificates.crt`, `certs/`, and a Node trust hook). It is then bind-mounted read-only over the host CA paths in the chroot. `SSL_CERT_DIR` points to `/run/awf-lib/trust/certs`, while `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, and `GIT_SSL_CAINFO` point to `/run/awf-lib/trust/ca-certificates.crt`. The host CA stores are never used directly. See [`copy_system_ca_bundle`](../containers/agent/lib/chroot-staging.sh) and [`filter-ca-store.sh`](../containers/agent/trust/filter-ca-store.sh).

### Read-Write Mounts

| Host Path | Container Path | Purpose |
|-----------|----------------|---------|
| Workspace directory | `/host<workspace>:rw` (also at its direct path) | Project files |
| Empty chroot home (`<workDir>-chroot-home`) | `/host$HOME:rw` | Empty writable home; the real `$HOME` is **not** mounted |
| `$HOME/<tool dir>` | `/host$HOME/<tool dir>:rw` | Allowlisted tool dirs (`.cache`, `.config`, `.local/{bin,lib,lib64,share,pipx}`, `.azure`, `.anthropic`, `.claude`, `.cargo`, `.rustup`, `.npm`, `.nvm`; `.gemini` only when a Gemini/Google API key is set) |
| `$HOME/.copilot` | `/host$HOME/.copilot:rw` | Host bind only when the directory exists and is readable/writable; session-state and logs are separately overlaid from AWF's work directory |
| Private tmpfs | `/tmp:rw` and `/host/tmp:rw` | Isolated temporary files; host `/tmp` is not shared |
| `/tmp/gh-aw` | `/tmp/gh-aw:rw` and `/host/tmp/gh-aw:rw` | Narrow host handoff; do not place privileged host IPC here |
| `/dev/null` | `/host/dev/null:rw` | Lets chrooted tools write to `/dev/null` |

Known credential files inside the mounted tool dirs are masked with
`/dev/null` overlays; see [Sandbox Mount Policy](mount-policy.md) and
[Selective Mounting](selective-mounting.md).

### Hidden Paths (Security)

| Host Path | Mount Target | Purpose |
|-----------|--------------|---------|
| `/dev/null` | `/host/var/run/docker.sock:ro` | Prevents firewall bypass via `docker run` |
| `/dev/null` | `/host/run/docker.sock:ro` | Prevents firewall bypass |

With `--enable-dind` the socket is mounted read-write instead.

## Security Model

### Capability Management

The agent container starts with capabilities needed for setup, then drops them
before executing user commands. `CAP_NET_ADMIN` is never granted to the agent;
iptables setup is handled by the separate `awf-iptables-init` container.

| Capability | During Agent Setup | Before User Command | Purpose |
|------------|--------------------|---------------------|---------|
| `CAP_NET_ADMIN` | Denied | Denied | Configured by `awf-iptables-init` |
| `CAP_SYS_CHROOT` | Granted | **Dropped** | Entrypoint chroot, then prevented |
| `CAP_SYS_ADMIN` | Granted (chroot mode) | **Dropped** | procfs mount for Java/dotnet, then prevented |
| `CAP_NET_RAW` | Denied | Denied | Prevents raw socket bypass |
| `CAP_SYS_PTRACE` | Denied | Denied | Prevents process debugging |
| `CAP_SYS_MODULE` | Denied | Denied | Prevents kernel module loading |

**Note:** `CAP_SYS_ADMIN` is only granted in chroot mode (v0.13.13+) for mounting procfs. It's dropped immediately after mount completes, before user commands run.

After capability drop, the process has:
```
CapInh: 0000000000000000
CapPrm: 0000000000000000
CapEff: 0000000000000000  # No effective capabilities
CapBnd: 00000000a00005fb  # Cannot regain NET_ADMIN or SYS_CHROOT
```

### Attack Vector Analysis

| Attack Vector | Protection | Mechanism |
|---------------|------------|-----------|
| Bypass firewall via raw sockets | Protected | `CAP_NET_RAW` dropped |
| Modify iptables rules | Protected | `CAP_NET_ADMIN` is never granted to the agent |
| Nested chroot escape | Protected | `CAP_SYS_CHROOT` dropped |
| Spawn container to bypass | Protected | Docker socket hidden (`/dev/null`) |
| Direct host network access | Protected | Network namespace isolation |
| Kernel exploits | Not protected | Container limitation (shares host kernel) |

### Why Firewall Still Works in Chroot

Linux namespaces operate independently:

| Namespace | Affected by chroot? | Security Implication |
|-----------|---------------------|----------------------|
| **Network namespace** | NO | iptables rules still apply |
| **PID namespace** | NO | Process isolation maintained |
| **Mount namespace** | Partially | Filesystem view changes, isolation preserved |
| **User namespace** | NO | Runs as regular user, not root |

**Critical point**: `chroot` only changes which filesystem tree is visible. It does NOT:
- Escape Docker's network namespace
- Bypass iptables rules
- Give access to host's network stack

## Security Trade-offs

### Documented Risks

| Risk | Severity | Description | Mitigation |
|------|----------|-------------|------------|
| Host file access | MEDIUM | Allowlisted `$HOME` tool dirs and the workspace are read-write | CI/CD secrets should use env vars, not files |
| DNS override | LOW | Host's `/etc/resolv.conf` temporarily modified | Backup created, restored on exit |
| /dev visibility | LOW | Device nodes visible | Read-only, cannot create new devices |

### Host File Access

With chroot mode, the real `$HOME` is not mounted; the agent sees an empty home plus the allowlisted tool dirs (known credential files inside them are masked):

| Path | Access | Risk |
|------|--------|------|
| `$HOME/.ssh/*` | Not mounted | Not exposed |
| `$HOME/.aws/*` | Not mounted | Not exposed |
| `$HOME/.config/*` | READ/WRITE | Unrecognized secrets here can remain reachable |
| `/etc/passwd` | READ | User enumeration |
| `/usr/bin/*` | READ | System binaries |

**Mitigation**: This is a documented trade-off for the egress control use case. For GitHub Actions:
- Use GitHub Secrets (env vars, not files)
- Use short-lived tokens (`GITHUB_TOKEN` expires)
- Consider what files exist on your runners

### DNS Configuration

The container copies its DNS configuration to the host:

```bash
# Host's /etc/resolv.conf is backed up and replaced
/etc/resolv.conf.awf-backup-<pid>  # Backup
/etc/resolv.conf                    # AWF DNS config during execution
```

**Recovery**: If AWF crashes without cleanup:
```bash
sudo mv /etc/resolv.conf.awf-backup-* /etc/resolv.conf
```

## Requirements

### Host System Requirements

| Requirement | Description |
|-------------|-------------|
| glibc-based host userspace | Required for chroot execution chain (`capsh` + `bash`) |
| `capsh` | Must be installed on host (usually in `libcap2-bin` package) |
| `/bin/bash` | Must exist and be executable on host |
| User by UID | Host user should exist in `/etc/passwd` (auto-synthesized in DinD mode if missing) |
| Docker | Standard Docker requirement |
| sudo | Required for iptables manipulation |

**Important:** Alpine/musl daemon hosts are not currently supported in chroot mode. AWF now fails fast with a clear startup error when musl/Alpine is detected under `/host`.

### Installing capsh

```bash
# Debian/Ubuntu
sudo apt-get install libcap2-bin

# RHEL/Fedora
sudo dnf install libcap
```

## Troubleshooting

### Error: capsh not found

```
[entrypoint][ERROR] capsh not found on host system
[entrypoint][ERROR] Install libcap2-bin package: apt-get install libcap2-bin
```

**Fix**: Install the `libcap2-bin` package on the host.

### Error: Alpine/musl host detected

```
[entrypoint][ERROR] AWF chroot mode requires a glibc-based daemon host ...
```

**Cause**: The Docker daemon host filesystem mounted at `/host` is Alpine/musl-based. Chroot mode currently expects glibc-compatible host binaries for `capsh` and `/bin/bash`.

**Fix**: Run AWF on a glibc-based daemon host (for example Ubuntu/Debian/RHEL-family).

### DinD Identity Synthesis

In ARC (Actions Runner Controller) environments using the DinD (Docker-in-Docker) sidecar pattern, the Docker daemon's filesystem is separate from the runner's. This means `/etc/passwd` and `/etc/group` may not exist or may not contain the runner's UID/GID.

AWF handles this automatically at two layers:

1. **Mount staging** (`etc-mounts.ts`): When `--docker-host-path-prefix` uses a `/tmp/...` prefix (the DinD staging path) and `/etc/passwd` or `/etc/group` cannot be staged from the runner, AWF synthesizes minimal identity files containing `root` and a `runner` entry matching the host UID/GID. If staging succeeds but the staged files are missing the runner UID/GID, AWF supplements them before mounting.

2. **Runtime fallback** (`entrypoint.sh`): If `getent passwd $UID` fails inside the chroot (user not found), the entrypoint attempts to synthesize `/etc/passwd` and `/etc/group` entries. If `/host/etc` is read-only (e.g. ARC/DinD with a tmpfs-backed daemon root), it copies the existing file to `/tmp/awf-etc/`, appends the synthesized entry, and bind-mounts the result over the read-only original. This requires `CAP_SYS_ADMIN`, which is still held at entrypoint time and is dropped by `capsh` before user code runs. If even the bind-mount fails, it falls back to running with numeric `UID:GID` directly.

No configuration is required — synthesis is triggered automatically when user lookup fails.

### Chroot Identity Override (ARC/DinD)

On split-filesystem ARC/DinD runners, you can explicitly override chroot identity values via stdin config:

```json
{
  "chroot": {
    "identity": {
      "home": "/tmp/gh-aw/home",
      "user": "runner",
      "uid": 1001,
      "gid": 1001
    }
  }
}
```

AWF forwards these values to the agent entrypoint and applies them **after** `chroot /host`, overriding default `HOME`, `USER`, and `LOGNAME` values for the chrooted command runtime.

### Error: Working directory does not exist

```
[entrypoint][WARN] Working directory /home/user does not exist on host, will use /
```

**Fix**: Ensure the working directory exists on the host, or use `--work-dir` to specify a different directory.

### Binary not found

If a binary isn't found inside the chroot, check:

1. Is the binary installed on the host?
2. Is it in a standard PATH location?
3. For GitHub Actions tool cache, check `/opt/hostedtoolcache/`

### Network requests fail

Chroot doesn't affect network isolation. If requests fail:

1. Check `--allow-domains` includes the target domain
2. Check Squid logs: `sudo cat /tmp/squid-logs-*/access.log`
3. Verify iptables rules are in place

## Comparison with Alternatives

### Option A: Chroot Mode (Current)

```bash
sudo awf --allow-domains api.github.com \
  -- python3 script.py
```

**Pros**: Transparent binary access, minimal container, uses host tools
**Cons**: Host filesystem access, /proc visible

### Option B: Full Container (Default)

```bash
sudo awf --agent-image act --allow-domains api.github.com \
  -- python3 script.py
```

**Pros**: Isolated filesystem, all tools in container
**Cons**: Larger container, may miss host-specific tools

### Option C: Custom Volume Mounts

```bash
sudo awf --mount /opt/tools:/opt/tools:ro --allow-domains api.github.com \
  -- /opt/tools/python3 script.py
```

**Pros**: Selective access, explicit paths
**Cons**: Requires explicit paths, more configuration

## Related Documentation

- [Architecture](./architecture.md) - Overall firewall architecture
- [Security Architecture](../docs-site/src/content/docs/reference/security-architecture.md) - Detailed security model
- [Environment Variables](./environment.md) - Environment configuration with `--env-all`
- [CLI Reference](../docs-site/src/content/docs/reference/cli-reference.md) - Complete CLI options
