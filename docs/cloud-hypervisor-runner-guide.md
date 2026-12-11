# Cloud Hypervisor runner requirements and setup checklist

## Bottom line

**Direct AWF execution can opt into a self-hosted Cloud Hypervisor preview**
with `--cloud-hypervisor-self-hosted`. The initial target is a dedicated
Ubuntu 24.04 x86_64 GitHub Actions runner with KVM, for the primary agent only.
With the opt-in, failed admission or preflight stops the run instead of falling
back to Docker. The default GitHub-hosted profile is unchanged.
Do not treat a successful job without the opt-in as proof that a microVM ran:
the default profile can fall back to Docker on unsupported hosts.

This is the AWF-side implementation; gh-aw's generated runner setup still
requires GitHub-hosted runners. Use a standard Actions workflow that invokes
AWF directly for the self-hosted preview. Do not patch generated workflows,
spoof runner metadata, or use unattested artifacts. The repo's live CI still
uses GitHub-hosted runners; treat the self-hosted profile as unqualified until
the acceptance checks below pass on your runner image.

## Minimum requirements

| Area | Current requirement |
| --- | --- |
| Runner | A GitHub Actions job with `RUNNER_ENVIRONMENT=self-hosted` on Ubuntu 24.04 Linux x86_64 (including the AWF process). Use a dedicated machine or VM, not ARC/DinD or a containerized runner. AWF checks `/etc/os-release`; `ImageOS` is not required. |
| Virtualization | Working KVM; `/dev/kvm` and `/dev/net/tun` must be character devices that the privileged AWF process can open read/write. A virtual host must expose usable nested virtualization. |
| Kernel isolation | Network namespaces, TAP/TUN, nftables, seccomp, enabled Landlock, and a writable cgroup v2 hierarchy with CPU, memory, and PID controllers. A kernel version number alone is insufficient. |
| Privileges | A non-root workflow operator with passwordless `sudo` and a UID and GID of at least 1000; AWF needs root for host setup, mounts, account/device-ACL management, and cgroups. The VMM subsequently runs under a dedicated unprivileged per-run identity. |
| Infrastructure | Rootful, local Docker Engine without `userns-remap`, and Compose v2 for Squid and the API proxy; a host-visible Docker bridge and shared runner/daemon filesystem. AWF pins `unix:///var/run/docker.sock` by default, or accepts an explicit local Unix socket. `DOCKER_CONTEXT`, rootless Docker, and remote Docker are rejected. An inconclusive filesystem probe fails startup. |
| Runtime artifacts | Release-compatible, attested kernel, rootfs, supervisor, Cloud Hypervisor v53.0, and sibling `virtiofsd` v1.13.3, plus the manifest and its attestation bundle. |
| Artifact storage | Trusted ownership and ancestor directories; non-mutable verified inputs. The primary verified snapshot under `/var/lib/awf-cloud-hypervisor/trusted-artifacts/` must be on an executable filesystem. |
| Network and secrets | Strict network isolation, explicit egress allowlist, and mandatory API proxy credential isolation for the primary agent. |
| Capacity | No validated minimum total host CPU, RAM, or disk. For one light job, start with 4 host vCPUs and 8 GiB RAM as a planning estimate, not a requirement; measure on the actual workload. Size disk for images, artifact copies, workspace, and logs. |

### Sizing without confusing defaults with minimums

The checked-in compiled smoke workflow requests **2 guest vCPUs and 4096 MiB
guest RAM**. Upstream workflow guidance uses the same sizing. The standalone
AWF CLI defaults in this checkout are **2 vCPUs and 512 MiB**; that smaller
default is not evidence that an agent workload fits in 512 MiB.

For a primary guest, the host cgroup memory allowance is guest RAM plus
**256 MiB** of VMM headroom: 4352 MiB for a 4096 MiB guest. This is a cgroup
limit, not total required host RAM. Leave additional capacity for the OS,
runner, proxies, and workload-related storage/cache. CPU quota also includes
VMM headroom; guest vCPU count is not a complete host sizing calculation.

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
sudo -n grep -qw landlock /sys/kernel/security/lsm
test -r /proc/sys/kernel/seccomp/actions_avail
test -z "${DOCKER_CONTEXT:-}"
sudo -n docker --host unix:///var/run/docker.sock info --format '{{json .SecurityOptions}}'
sudo -n docker --host unix:///var/run/docker.sock compose version
```

Use your explicitly configured Unix socket in place of the default if needed.
Docker must not report `name=rootless`. These preliminary checks do not prove
KVM VM creation, cgroup delegation, confinement, or network enforcement.
AWF's runtime preflight and live acceptance remain necessary.

### 4. Provision trusted host tools and artifacts

The runtime resolves and verifies these host tools:

```text
docker getent getfacl groupdel id ip nft sysctl flock mke2fs debugfs
e2fsck rsync mount umount setfacl setpriv useradd userdel
```

Host tools must be root-owned regular executables, not group/world-writable,
reached through trusted, non-symlink ancestor directories. A command existing
in the runner's `PATH` is not sufficient: verify it is available under `sudo`
too. Also provision GitHub CLI (`gh`) for attestation verification.

Install an AWF build that contains the self-hosted flag using a trusted release
or build pipeline. Look up that build's [guest compatibility pin](../src/cloud-hypervisor/artifact-compatibility.json);
the guest artifact tag can differ from the CLI release tag. From that pinned
[AWF release](https://github.com/github/gh-aw-firewall/releases), download
`cloud-hypervisor-test-x86_64.tar.gz` and
`cloud-hypervisor-test-x86_64.manifest.sigstore.jsonl`. Extract the archive in
private staging without running any bundled executable. Put the files and
bundle in a trusted, non-workspace directory, such as a root-owned
`/opt/awf-cloud-hypervisor/<artifact-tag>`; retain the manifest-declared SBOM.
AWF does not download the artifacts itself.

Keep manifest provenance verification and artifact digest/version checks
enabled. Plan host access to release assets, container registries, inference
endpoints, and any Sigstore trust-root initialization required by `gh`.
Host provisioning access and guest egress permissions are separate policies.

### 5. Invoke AWF directly with the self-hosted profile

From a trusted `workflow_dispatch` job on the dedicated runner
(`runs-on: [self-hosted, linux, x64, awf-kvm]`, using your actual label), start
with a minimal deterministic command. Set `AWF_CH_ARTIFACT_TAG` in trusted
workflow configuration to the exact guest compatibility pin from step 4:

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

The equivalent AWF JSON option is `cloudHypervisor.selfHosted: true`.
Preserve the runner metadata GitHub supplies across `sudo`; do not set it
manually. This direct invocation is not gh-aw frontmatter.

Allow only required outbound domains. Keep inference credentials in the
host-side proxy, not the guest. Keep agent GitHub permissions read-only and
route requested mutations through narrowly scoped safe outputs.

Use the smallest workspace export/write allowance the task needs. If narrowing
writes, pre-create required writable paths, including `.awf-home` when needed,
before starting AWF; see the architecture guide's filesystem instructions.

Do not combine this profile with ARC/DinD, remote Docker, host-port access,
published service ports, extra primary-agent host mounts, TTY, or enclaves.

### 6. Require evidence that a microVM actually ran

Before using sensitive inputs, run a non-sensitive acceptance workload on the
target runner image. Require both `[cloud-hypervisor] stage=ready` and
`awf-self-hosted-smoke`, with a successful exit. The self-hosted profile must
not produce a Docker fallback warning. Confirm a missing host prerequisite
stops the workflow before workload execution on a disposable test runner.

Acceptance should cover allowed HTTPS, denied unapproved domains, denied direct
egress/DNS/metadata access, proxy credential non-disclosure, filesystem write
restrictions, exit codes, timeouts, cancellation, and cleanup. The repository's
Cloud Hypervisor integration workflow and live smoke harness exercise these
boundaries; passing preliminary host checks is not a substitute.

### 7. Check teardown before reusing a host

Verify that per-run VMM/virtiofsd processes, accounts, device ACLs, network
namespaces/interfaces, cgroups, mounts, and temporary files are cleaned up.
AWF journals privileged resources and checks ownership before stale recovery.
Do not delete recovery records or resources blindly.

Do not use `--keep-containers` in routine secure execution: it intentionally
preserves diagnostic resources. Limit diagnostic access and retention, and
reimage ephemeral hosts rather than carrying untrusted job state forward.

## Sources and scope

This checklist describes the AWF preview. Live acceptance is still required
for each self-hosted runner image and workload.

- [Architecture, trust checks, limitations, and acceptance](cloud-hypervisor-foundation.md)
- [Host eligibility policy](../src/cloud-hypervisor/host-eligibility.ts)
- [Host tools and privilege checks](../src/cloud-hypervisor/preflight-host-policy.ts)
- [Runtime compatibility guards](../src/cloud-hypervisor/runtime-validation.ts)
- [CLI sizing defaults](../src/types/runtime-options.ts)
- [Host resource limits](../src/cloud-hypervisor/launcher.ts)
- [Unsupported-host Docker fallback](../src/commands/main-action/runtime-preflight.ts)
- [Live integration workflow](../.github/workflows/test-cloud-hypervisor.yml)
- [Live smoke harness](../scripts/ci/cloud-hypervisor-live-smoke.sh)
- [Separate gh-aw generated host gate](https://github.com/github/gh-aw/blob/main/actions/setup/sh/cloud_hypervisor_host_preflight.sh)
