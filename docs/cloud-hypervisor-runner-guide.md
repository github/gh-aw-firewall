# Self-hosted microVM runner requirements and setup checklist

This checklist covers both KVM-backed AWF previews: **Cloud Hypervisor** and
**NVX/OpenVMM**. Each runtime keeps its own artifacts, but they share the same
self-hosted runner profile.

## Bottom line

**On a self-hosted GitHub Actions runner, AWF tries either microVM runtime
automatically.** When `GITHUB_ACTIONS=true` and
`RUNNER_ENVIRONMENT=self-hosted`, both `--container-runtime cloud-hypervisor`
and `--container-runtime nvx` run the same self-hosted host checks before any
infrastructure starts. If a check or later preflight fails, the run stops; it
never falls back to Docker. `--cloud-hypervisor-self-hosted` (JSON
`cloudHypervisor.selfHosted: true`) is now optional and only *requires* a
self-hosted runner. The GitHub-hosted profiles are unchanged.

The initial target is a dedicated Ubuntu 24.04 x86_64 runner with KVM, for the
primary agent only. Enclaves still require GitHub-hosted runners. Do not treat
a successful job as proof that a microVM ran: on GitHub-hosted or non-Actions
hosts, Cloud Hypervisor can still fall back to Docker. Step 6 lists the
evidence to require.

**gh-aw compiled workflows differ by runtime.** gh-aw's generated Cloud
Hypervisor setup still requires GitHub-hosted runners, so use a standard
Actions workflow that invokes AWF directly for Cloud Hypervisor. gh-aw's
generated NVX setup does not check the runner type, so compiled NVX workflows
also attempt to run, subject to the gh-aw version you use. Do not patch
generated workflows, spoof runner metadata, or use unattested artifacts. The
repository's live CI uses GitHub-hosted runners only; treat either runtime on
your self-hosted runner as unqualified until the acceptance checks below pass.

## Minimum requirements

AWF enforces the shared rows on self-hosted runners for both runtimes. Rows
marked with a runtime apply only to that runtime.

| Area | Current requirement |
| --- | --- |
| Runner | A GitHub Actions job with `RUNNER_ENVIRONMENT=self-hosted` on Ubuntu 24.04 Linux x86_64 (including the AWF process). Use a dedicated machine or VM, not ARC/DinD or a containerized runner. AWF checks `/etc/os-release`; `ImageOS` is not required. |
| Virtualization | Working KVM; `/dev/kvm` and `/dev/net/tun` must be character devices that the privileged AWF process can open read/write. A virtual host must expose usable nested virtualization. |
| Kernel isolation | Network namespaces, TAP/TUN, nftables, seccomp, and a writable cgroup v2 hierarchy with CPU, memory, and PID controllers. **Cloud Hypervisor:** enabled Landlock. **NVX:** seccomp `kill_process`. A kernel version number alone is insufficient. |
| Privileges | A non-root workflow operator with passwordless `sudo`; AWF needs root for host setup, mounts, account/device-ACL management, and cgroups. The VMM then runs under a dedicated unprivileged per-run identity. The operator UID and GID must not be remapped. |
| Infrastructure | Rootful, local Docker Engine without `userns-remap`, and Compose v2 for Squid and the API proxy; a host-visible Docker bridge and shared runner/daemon filesystem. AWF pins `unix:///var/run/docker.sock` by default, or accepts an explicit local Unix socket. `DOCKER_CONTEXT`, rootless Docker, and remote Docker are rejected. An inconclusive filesystem probe fails startup. |
| Runtime artifacts | **Cloud Hypervisor:** release-compatible, attested kernel, rootfs, supervisor, Cloud Hypervisor v53.0, and sibling `virtiofsd` v1.13.3, plus the manifest and its attestation bundle. **NVX:** attested OpenVMM, kernel, and initramfs from the same AWF release as the CLI, the manifest and its attestation bundle, and a reviewed, unpacked guest root filesystem directory. |
| Artifact storage | Trusted, root-owned files and ancestor directories; non-mutable verified inputs. Verified snapshots live under `/var/lib/awf-cloud-hypervisor/trusted-artifacts/` or `/var/lib/awf-nvx/trusted-artifacts/` and must be on an executable filesystem. |
| Network and secrets | Strict network isolation, explicit egress allowlist, and mandatory API proxy credential isolation for the primary agent. |
| Capacity | No validated minimum total host CPU, RAM, or disk. For one light job, start with 4 host vCPUs and 8 GiB RAM as a planning estimate, not a requirement; measure on the actual workload. Size disk for images, artifact copies, workspace, and logs. |

The shared-filesystem probe uses `busybox:latest`. For `--skip-pull`, preload
that image on the local daemon (for example with `docker load`) before running
AWF. A missing image makes the probe inconclusive and startup fails.

### Sizing without confusing defaults with minimums

For Cloud Hypervisor, the checked-in compiled smoke workflow requests **2 guest
vCPUs and 4096 MiB guest RAM**. Upstream workflow guidance uses the same sizing. The standalone
AWF CLI defaults in this checkout are **2 vCPUs and 512 MiB**; that smaller
default is not evidence that an agent workload fits in 512 MiB.

For a primary guest, the host cgroup memory allowance is guest RAM plus
**256 MiB** of VMM headroom: 4352 MiB for a 4096 MiB guest. This is a cgroup
limit, not total required host RAM. Leave additional capacity for the OS,
runner, proxies, and workload-related storage/cache. CPU quota also includes
VMM headroom; guest vCPU count is not a complete host sizing calculation.

NVX uses the largest supported guest vCPU count (1, 2, 4, or 8) that fits
the CPUs available to the runner process. For example, a six-CPU runner
gets four guest vCPUs. The host quota allows one more CPU for VMM overhead.
NVX sizes its guest memory with `--nvx-memory-mib` and caps the VMM with
`--nvx-memory-max-bytes` and `--nvx-pids-max`; apply the same caution to its
defaults.

Disk sizing must include downloaded/extracted artifacts, verified snapshots,
the per-run writable rootfs copy, Docker images, workspace, and diagnostics.
Measure both logical image sizes and allocated space; no fixed free-disk
minimum is claimed. Multiply per-run demand when allowing concurrent jobs.

## Step-by-step

### 1. Choose a dedicated runner

Start with Ubuntu 24.04 on bare metal or a VM with nested KVM. Register a
self-hosted runner with a dedicated label (for example `awf-kvm`) and restrict
its runner group to the intended repositories. Start with one job at a time.
Do not run fork pull requests or other untrusted workflow definitions on it.

### 2. Establish the host trust boundary

Prefer an ephemeral runner that is destroyed or reimaged after each job.
Avoid unrelated workloads and persistent credentials on that host. These
are operational recommendations, not checks that AWF can enforce.

The host administrator, kernel, Docker daemon, AWF orchestration, proxies, and
artifact supply chain remain trusted. A microVM does not protect secrets from
a compromised host, and code executed in workflow steps before AWF starts runs
outside the guest.

### 3. Check platform capabilities on the runner

Run these checks in the Actions job, not on your development laptop:

```bash
set -euo pipefail
test "$(uname -s)" = Linux
test "$(uname -m)" = x86_64
test "${GITHUB_ACTIONS:-}" = true
test "${RUNNER_ENVIRONMENT:-}" = self-hosted
grep -Eq '^ID=(ubuntu|"ubuntu")$' /etc/os-release
grep -Eq '^VERSION_ID=(24\.04|"24\.04")$' /etc/os-release
sudo -n true
for device in /dev/kvm /dev/net/tun; do
  sudo -n test -c "$device"
  sudo -n test -r "$device"
  sudo -n test -w "$device"
done
test "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs
sudo -n test -w /sys/fs/cgroup/cgroup.subtree_control
for controller in cpu memory pids; do
  grep -qw "$controller" /sys/fs/cgroup/cgroup.controllers
done
test -r /proc/sys/kernel/seccomp/actions_avail
sudo -n grep -qw landlock /sys/kernel/security/lsm            # Cloud Hypervisor only
grep -qw kill_process /proc/sys/kernel/seccomp/actions_avail   # NVX only
test -z "${DOCKER_CONTEXT:-}"
sudo -n docker --host unix:///var/run/docker.sock info --format '{{json .SecurityOptions}}'
sudo -n docker --host unix:///var/run/docker.sock compose version
```

Use your explicitly configured Unix socket in place of the default if needed.
Docker must not report `name=rootless`. These preliminary checks do not prove
KVM VM creation, cgroup delegation, confinement, or network enforcement.
AWF's runtime preflight and live acceptance remain necessary.

### 4. Provision trusted host tools and artifacts

Each runtime resolves and verifies its own host tools:

```text
Cloud Hypervisor: docker getent getfacl groupdel id ip nft sysctl flock mke2fs
                  debugfs e2fsck rsync mount umount setfacl setpriv useradd userdel
NVX:              docker bwrap flock getfacl getent gh groupdel id ip iptables
                  mkfs.erofs mke2fs nft setfacl setpriv sysctl useradd userdel
```

Host tools must be root-owned regular executables, not group/world-writable,
reached through trusted, non-symlink ancestor directories. A command existing
in the runner's `PATH` is not sufficient: verify it is available under `sudo`
too. Also provision GitHub CLI (`gh`) for attestation verification.

NVX resolves its tools only from `/usr/sbin`, `/usr/bin`, `/sbin`, and `/bin`.

Install an AWF build that contains self-hosted microVM support using a trusted
release or build pipeline.

**Cloud Hypervisor artifacts.** Look up that build's [guest compatibility pin](../src/cloud-hypervisor/artifact-compatibility.json);
the guest artifact tag can differ from the CLI release tag. From that pinned
[AWF release](https://github.com/github/gh-aw-firewall/releases), download
`cloud-hypervisor-test-x86_64.tar.gz` and
`cloud-hypervisor-test-x86_64.manifest.sigstore.jsonl`. Extract the archive in
private staging without running any bundled executable. Put the files and
bundle in a trusted, non-workspace directory, such as a root-owned
`/opt/awf-cloud-hypervisor/<artifact-tag>`; retain the manifest-declared SBOM.

**NVX artifacts.** NVX expects artifacts from the same AWF release as the CLI
(`v<AWF version>`). From that release, download `nvx-test-x86_64.tar.gz`,
`nvx-test-x86_64.manifest.json`, and
`nvx-test-x86_64.manifest.sigstore.jsonl`, and stage the attested `nvx` executable
beside `openvmm`, along with `vmlinux` and `initramfs.cpio.gz`, in a trusted
directory such as `/opt/awf-nvx/<awf-tag>`. Both executables must be root-owned
and executable; AWF locates `nvx` in the directory containing `--nvx-openvmm`.
Prepare a reviewed, unpacked guest root filesystem directory for `--nvx-layer`
from a digest-pinned source. AWF builds the EROFS layer from this directory.

AWF does not download artifacts for either runtime.

Keep manifest provenance verification and artifact digest/version checks
enabled. Plan host access to release assets, container registries, inference
endpoints, and any Sigstore trust-root initialization required by `gh`.
Host provisioning access and guest egress permissions are separate policies.

### 5. Invoke AWF directly on the self-hosted runner

From a trusted `workflow_dispatch` job on the dedicated runner
(`runs-on: [self-hosted, linux, x64, awf-kvm]`, using your actual label), start
with a minimal deterministic command. Preserve the runner metadata GitHub
supplies across `sudo`; AWF uses it to select the self-hosted profile. Do not
set it manually.

**Cloud Hypervisor.** Set `AWF_CH_ARTIFACT_TAG` in trusted workflow
configuration to the exact guest compatibility pin from step 4:

```bash
set -euo pipefail
artifacts="/opt/awf-cloud-hypervisor/${AWF_CH_ARTIFACT_TAG:?Set the pinned artifact release tag}"

sudo -n --preserve-env=GITHUB_ACTIONS,RUNNER_ENVIRONMENT,GITHUB_WORKSPACE \
  /usr/local/bin/awf \
  --container-runtime cloud-hypervisor \
  --cloud-hypervisor-preview --cloud-hypervisor-self-hosted \
  --network-isolation --enable-api-proxy \
  --allow-domains example.com \
  --cloud-hypervisor-vcpus 2 --cloud-hypervisor-memory-mib 4096 \
  --cloud-hypervisor-binary "$artifacts/cloud-hypervisor" \
  --cloud-hypervisor-kernel "$artifacts/vmlinux.bin" \
  --cloud-hypervisor-rootfs "$artifacts/rootfs.ext4" \
  --cloud-hypervisor-supervisor "$artifacts/awf-supervisor" \
  --cloud-hypervisor-artifact-manifest "$artifacts/manifest.json" \
  --cloud-hypervisor-artifact-manifest-bundle "$artifacts/cloud-hypervisor-test-x86_64.manifest.sigstore.jsonl" \
  --cloud-hypervisor-artifact-release-tag "$AWF_CH_ARTIFACT_TAG" \
  -- /bin/echo awf-self-hosted-smoke
```

`--cloud-hypervisor-self-hosted` is optional on a self-hosted runner. Keeping
it makes AWF fail if the job unexpectedly lands on a GitHub-hosted runner.

**NVX.** Set `AWF_NVX_ARTIFACTS` to the trusted directory from step 4 and
`AWF_NVX_LAYER` to the reviewed guest distro layer:

```bash
set -euo pipefail
artifacts="${AWF_NVX_ARTIFACTS:?Set the trusted NVX artifact directory}"

sudo -n --preserve-env=GITHUB_ACTIONS,RUNNER_ENVIRONMENT,GITHUB_WORKSPACE \
  /usr/local/bin/awf \
  --container-runtime nvx --nvx-preview \
  --network-isolation --enable-api-proxy \
  --allow-domains example.com \
  --nvx-layer "${AWF_NVX_LAYER:?Set the reviewed guest distro layer}" \
  --nvx-openvmm "$artifacts/openvmm" \
  --nvx-kernel "$artifacts/vmlinux" \
  --nvx-initramfs "$artifacts/initramfs.cpio.gz" \
  --nvx-artifact-manifest "$artifacts/nvx-test-x86_64.manifest.json" \
  --nvx-artifact-manifest-bundle "$artifacts/nvx-test-x86_64.manifest.sigstore.jsonl" \
  -- /bin/echo awf-self-hosted-smoke
```

These direct invocations are not gh-aw frontmatter.

Allow only required outbound domains. Keep inference credentials in the
host-side proxy, not the guest. Keep agent GitHub permissions read-only and
route requested mutations through narrowly scoped safe outputs.

Use the smallest workspace export/write allowance the task needs. If narrowing
writes, pre-create required writable paths, including `.awf-home` when needed,
before starting AWF; see the architecture guide's filesystem instructions.

Do not combine this profile with ARC/DinD, remote Docker, host-port access,
published service ports, extra primary-agent host mounts, TTY, or enclaves.
NVX additionally rejects `--network-subnet`, DIFC proxies, and DNS-over-HTTPS.

### 6. Require evidence that a microVM actually ran

Before using sensitive inputs, run a non-sensitive acceptance workload on the
target runner image. Require the self-hosted detection log line, the guest
command output `awf-self-hosted-smoke`, and a successful exit. For Cloud
Hypervisor, also require `[cloud-hypervisor] stage=ready`. Neither runtime may
produce a Docker fallback warning. On a disposable test runner, confirm that a
missing host prerequisite stops the workflow before workload execution.

Acceptance should cover allowed HTTPS, denied unapproved domains, denied direct
egress/DNS/metadata access, proxy credential non-disclosure, filesystem write
restrictions, exit codes, timeouts, cancellation, and cleanup. The repository's
Cloud Hypervisor integration workflow, live smoke harness, and NVX live-KVM
lane exercise these boundaries on GitHub-hosted runners; passing preliminary
host checks is not a substitute.

### 7. Check teardown before reusing a host

Verify that per-run VMM/virtiofsd/OpenVMM processes, accounts, device ACLs, network
namespaces/interfaces, cgroups, mounts, and temporary files are cleaned up.
AWF journals privileged resources and checks ownership before stale recovery.
Do not delete recovery records or resources blindly.

Do not use `--keep-containers` in routine secure execution: it intentionally
preserves diagnostic resources. Limit diagnostic access and retention, and
reimage ephemeral hosts rather than carrying untrusted job state forward.

## Sources and scope

This checklist describes the AWF previews. Live acceptance is still required
for each runtime, self-hosted runner image, and workload.

- [Shared self-hosted runner profile](../src/microvm/self-hosted-runner.ts)
- [NVX self-hosted host checks](../src/nvx/self-hosted-host.ts)
- [Cloud Hypervisor architecture, trust checks, limitations, and acceptance](cloud-hypervisor-foundation.md)
- [NVX security design](nvx-security-design.md)
- [Host eligibility policy](../src/cloud-hypervisor/host-eligibility.ts)
- [Host tools and privilege checks](../src/cloud-hypervisor/preflight-host-policy.ts)
- [Runtime compatibility guards](../src/cloud-hypervisor/runtime-validation.ts)
- [CLI sizing defaults](../src/types/runtime-options.ts)
- [Host resource limits](../src/cloud-hypervisor/launcher.ts)
- [Unsupported-host Docker fallback](../src/commands/main-action/runtime-preflight.ts)
- [Live integration workflow](../.github/workflows/test-cloud-hypervisor.yml)
- [Live smoke harness](../scripts/ci/cloud-hypervisor-live-smoke.sh)
- [Separate gh-aw generated Cloud Hypervisor host gate](https://github.com/github/gh-aw/blob/main/actions/setup/sh/cloud_hypervisor_host_preflight.sh)
- [gh-aw generated NVX host preflight](https://github.com/github/gh-aw/blob/main/actions/setup/sh/nvx_host_preflight.sh)
