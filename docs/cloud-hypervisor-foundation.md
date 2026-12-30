---
title: Cloud Hypervisor architecture
description: Architecture, security boundaries, artifacts, networking, lifecycle, CI, and troubleshooting for the Cloud Hypervisor microVM preview.
---

Cloud Hypervisor runs the primary agent in a hardware-isolated microVM while
AWF keeps Squid and the API proxy in Docker Compose on the host.

This document covers that one-VM-per-run primary-agent runtime. The distinct
separately gated one-VM-per-enclave-invocation design keeps the enclave MCP broker
host/container-side; see
[ADR 0002: Cloud Hypervisor enclave executor](adr/0002-cloud-hypervisor-enclave-executor.md).
The internal unified lifecycle reuses this primary manager/boot loop and the
authenticated per-invocation host executor; it does not share a guest or replace
either launcher. Production primary-with-enclave execution remains rejected
pending real end-to-end acceptance. See
[ADR 0004](adr/0004-unified-workload-sandbox-backends.md#cloud-hypervisor-lifecycle-integration-gated)
for readiness, export isolation, shutdown ownership, and the remaining gates.

:::caution[Preview support]
This runtime requires both `--container-runtime cloud-hypervisor` and
`--cloud-hypervisor-preview`. It runs on GitHub-hosted Ubuntu x86_64 runners
with KVM. On self-hosted Actions runners, direct AWF invocations automatically
use the [self-hosted primary-agent profile](cloud-hypervisor-runner-guide.md),
shared with NVX, on Ubuntu 24.04 x86_64 with KVM; it fails closed rather than
falling back to Docker. Enclaves and gh-aw's generated setup remain
GitHub-hosted-only.
:::

## Architecture overview

The runtime separates infrastructure from workload execution:

```text
Eligible Ubuntu x86_64 Actions runner
├── Docker Compose
│   ├── Squid proxy
│   └── API proxy
├── AWF control process
│   ├── artifact and host preflight
│   ├── Cloud Hypervisor REST client
│   ├── network namespace and nftables policy
│   ├── cgroup v2 resource limits
│   └── sandboxed virtiofsd processes
└── Cloud Hypervisor microVM
    ├── pinned Linux kernel and rootfs
    ├── shared AWF guest supervisor
    ├── /workspace through virtio-fs
    └── agent command
```

Cloud Hypervisor exposes its lifecycle API over a Unix domain socket. AWF uses
the `/api/v1` endpoints needed to create, boot, inspect, shut down, and delete a
VM. Every API request has a bounded timeout and response-size limit.

## Host components

Host tools must be root-owned, non-writable regular executables with trusted,
non-symlink ancestor directories. The resolver prefers verified `PATH` entries.
For `id` only, if none passes, it also verifies
`/usr/lib/cargo/bin/coreutils/id`, Ubuntu 26.04's physical uutils applet,
without accepting the `/usr/bin/id` symlink or relaxing those trust checks.

The implementation is divided into focused modules:

- `src/cloud-hypervisor-runtime-backend.ts` implements the external agent
  runtime contract, builds the credential-safe guest environment, probes Squid
  and the API proxy, executes the command, and preserves diagnostics.
- `src/cloud-hypervisor/manager.ts` orchestrates preflight, networking, rootfs
  preparation, VMM startup, virtio-fs, guest execution, and cleanup. Startup
  and teardown share one per-manager resource record (`manager-state.ts`).
  `manager-diagnostics.ts` uses that state to collect VM evidence and guest
  output, including during teardown before diagnostic sources are removed.
- `src/cloud-hypervisor/api-client.ts` implements the REST client over the Unix
  socket.
- `src/cloud-hypervisor/launcher.ts` builds the non-shell VMM command and
  computes Landlock rules.
- `src/cloud-hypervisor/vm-config-builder.ts` constructs the `vm.create`
  payload.
- `src/cloud-hypervisor/network-namespace.ts` creates and removes the empty,
  per-run network namespace used by no-network script-enclave workloads.
- `src/microvm/` contains shared network, workspace, VSOCK, guest-protocol, and
  artifact primitives.
- `guest/microvm-supervisor/` contains the shared guest supervisor.
- `guest/cloud-hypervisor/` contains Cloud Hypervisor artifact build and
  verification tooling.

For workspace-less script enclaves, the generated guest command line includes
`awf.network-mode=none` instead of workspace and guest-interface arguments.
The supervisor rejects mixed network/workspace arguments, mounts only the
declared virtio-fs exports, and opens its VSOCK listener without configuring
guest networking.

## Runtime lifecycle

### Optional primary guest scratch bound

Use `--cloud-hypervisor-scratch-mib 96` (or `cloudHypervisor.scratchMib: 96`)
to mount a 96 MiB tmpfs over the primary guest's `/tmp`. The value is a positive
integer MiB (1–4294967295; 1 MiB = 1048576 bytes). AWF injects a trusted scratch-init
wrapper into the existing per-run rootfs copy. As PID 1, it mounts and verifies
the filesystem type and exact capacity before executing the unchanged,
release-verified supervisor. Mount or verification failures prevent supervisor
readiness and workload startup. This works with the pinned v0.28.54 supervisor
and rootfs; source artifacts, manifest hashes, and attestation evidence are
unchanged. It requires the rootfs's existing shell, mount, mkdir, and stat tools.
Omitting this option
preserves the existing rootfs-backed `/tmp`; enclave role budgets remain fixed.
The mount uses `nosuid,nodev` and sticky mode `1777`, but allows execution for
ordinary build tools. It bounds allocated scratch pages, not total guest memory,
workspace storage, or other writable rootfs paths. Choose guest RAM accordingly;
memory pressure can still occur before the scratch ceiling. Nested declared
virtio-fs exports such as `/tmp/gh-aw` retain their own storage boundary.

For the primary-agent preview, AWF performs these steps for each run:

1. Validate the runtime flags, security mode, topology, host eligibility, and
   required artifact paths and digests.
2. Verify Linux, x86_64, KVM, cgroup v2, Landlock, Docker, and required host
   tools.
3. Start the Squid and API proxy infrastructure through Docker Compose.
4. Create a dedicated network namespace, veth pair, TAP device, and nftables
   policy.
5. Copy the rootfs, inject the guest supervisor, and stage files in a private
   run directory.
6. Allocate a random-named, dedicated per-run system account, grant its
   host-assigned uid/gid temporary access only to KVM/TUN, the pre-created TAP,
   staged files, and required sockets, then launch Cloud Hypervisor under that
   identity in a bounded cgroup v2 leaf.
7. After the API responds, verify the launched VMM's trusted host `/proc` and
   cgroup state. AWF fails closed before `vm.create` if the PID identity,
   executable, credentials, capabilities, `no_new_privs`, seccomp worker,
   network namespace, cgroup membership, or resource limits differ from the
   launch policy.
8. Start one sandboxed `virtiofsd` process for each validated export and verify
   its live confinement state from procfs.
9. Create and boot the VM, connect to the guest supervisor over VSOCK, verify
   loopback plus the configured guest interface, address, and route, and probe
   each trusted infrastructure service with bounded retries. An exhausted
   retryable readiness failure recreates the VM at most twice before the agent
   command is dispatched.
10. Execute the agent command and propagate its exit code. Timeouts return
   `124`.
11. Sync and unmount guest filesystems, stop the VM and VMM, reap `virtiofsd`,
    remove network, cgroup, and run-directory resources, revoke device ACLs,
    and delete the exact per-run account.

Cleanup is idempotent and aggregates errors so one cleanup failure does not
skip later cleanup steps. Before the first privileged per-run resource is
created, AWF atomically writes a root-owned mode-`0600` recovery record under
`/run/awf-cloud-hypervisor/pending-cleanup/`, itself a root-owned mode-`0700`
directory. The record contains the owning AWF PID, `/proc` start time,
executable identity, exact resource names, and immutable inode/ifindex
identities captured immediately after each attested artifact snapshot,
namespace, interface, run directory, cgroup, VMM, and `virtiofsd` process
becomes live. The host bridge-forwarding
rule is tagged with a per-run iptables comment and recorded by its exact tuple,
so concurrent runs do not share an anonymously owned rule. Dedicated VMM
account and device-ACL intent is persisted before `useradd`
or `setfacl` runs. The durable record retains the first validated ACL baseline
for every accessed device after launch-time revocation completes. Account
deletion still journals a fresh baseline under the shared device lock, but
restoration composes it with those durable non-VMM entries so runner access,
mask semantics, and live peer VMM entries survive normal or stale cleanup.
If account or group deletion fails, stale recovery still attempts to reapply
the retained ACLs under the same lock, reports any failures, and keeps the
recovery record for retry.
Recovery validates the account's random name, run-specific passwd metadata,
numeric uid/gid, and exact numeric ACL entries before removing them.
Any staged virtio-fs bind mounts are recorded by mount ID, device, root, target,
filesystem type, and source; stale recovery revalidates and unmounts them
deepest-first before removing their inode-validated share directory.
The backend deletes the shared verified-artifact snapshot before completing
each successfully cleaned manager record, including failed boot attempts.

Every subsequent Cloud Hypervisor startup reaps stale records before creating
its own resources. A record whose owner still has the same PID, start time,
executable inode, credentials, and network namespace is active and is skipped,
so concurrent sibling runs cannot reap one another. For an abandoned record,
AWF revalidates every existing resource and process immediately before acting.
It never treats a name or PID alone as ownership evidence: PID reuse, a changed
namespace/interface inode or ifindex, an uncommitted launch identity, malformed
state, or an unsafe record mode stops cleanup, reports an error, and preserves
the record and resources for diagnosis. The record is removed only after normal
teardown succeeds. `--keep-containers` is an explicit diagnostic opt-out: its
record is removed while the requested resources remain preserved.

### Public-fixture enclave debugging

For eligible, static **public-only** enclaves, AWF retains protected diagnostics
by default after positive repository-visibility verification. Eligible runtimes
are built-in-image default Docker and attested Cloud Hypervisor; this is not
permission to use custom images or alternative Docker runtimes. Cloud Hypervisor
retention includes script stdout/stderr, VM diagnostics, and the agent's
bounded `enclave-session.log`: closed lifecycle and failure metadata projected
from the untrusted guest session, never raw stdout/stderr or model text. It is captured
after confirmed VM stop, before invocation storage is removed, including failed
invocations. The session is limited to 1 MiB and never included in the ordinary
audit projection. A failed protected write prevents removal of the source
storage and reports incomplete cleanup.

Private, mixed-sensitivity, dynamic, custom-image, development, runsc, and
unsupported-runtime configurations remain default-discard. Set top-level
`enclaveDebugPublic: false` to opt out, or `true` to explicitly request retention
alongside an eligible enclave configuration. For example:

```json
{
  "enclaveDebugPublic": true
}
```

The legacy `cloudHypervisor.enclaveDebugPublic` and
`--cloud-hypervisor-enclave-debug-public` remain Cloud Hypervisor-only aliases.
The runtime-neutral top-level setting takes precedence, including an explicit
`false`; the legacy alias cannot enable Docker retention.

Retention does not open any production rollout gate or enable a different
runtime. Every configured repository must have `sensitivity: "public"`. AWF also
checks GitHub's repository metadata **without credentials**, rejects redirects,
and requires matching repository identity, `private: false`, and
`visibility: "public"`. Each check has a five-second timeout and a 64 KiB
response ceiling. Unavailable, rate-limited, malformed, private, or unverified
metadata disables public debug capture and export for that run, with a warning,
but does not prevent enclave execution. This also applies to an explicit
public-debug request: lack of positive visibility proof never permits public
debug artifacts. The host needs HTTPS access to `api.github.com` to enable
public retention.
Failures report a bounded reason (`http-status`, `missing-body`, `timeout`,
`request-failed`, `body-read`, `metadata-bound`, `invalid-json`, or
`unverified-metadata`), the HTTP status when available, and only allowlisted
transport codes. Response bodies, headers, repository names, and raw transport
errors are not included. A `403` alone does not establish rate limiting, and
an unknown transport code must not be treated as a diagnosed network cause.
Explicit requests for dynamic repository admission, non-public sensitivities (including `trusted`),
custom enclave images, unattested development artifacts, runsc, and unsupported
or heterogeneous executors are rejected. A guest request, payload, or environment variable cannot
enable capture.

The common invocation envelope uses four fixed filenames: `stdout.log`, `stderr.log`,
`enclave-session.log`, and `diagnostics.json`. The workload's source
`session.jsonl` is not the retained artifact name. Its versioned metadata records run,
invocation, executor and runtime identity; lifecycle stage and fixed failure
classification; actual workload exit code (or `null` before execution); verified
workload-stop proof; and each stream's collection status. Script sessions are
`not-applicable`. Missing, unsafe, oversized and unreadable files are classified
explicitly; they are not published as successful captures. Docker inspect,
network and VM evidence availability is explicit, and unavailable counters must
not be invented or used to diagnose a root cause.
The bounded `stages` array contains at most 64 fixed operation events covering
storage preparation/probing, network isolation, authority handoff, workload creation/start,
entrypoint initialization, workload exit, output validation and cleanup.
Events distinguish started, succeeded, failed and unavailable/not-applicable
observations, with allowlisted error categories and numeric errno only—never
exception messages. `primaryFailure` preserves the original failed operation;
an independently observed `cleanupFailure` does not overwrite it. Absent failure
fields do not substitute for cleanup proof. `stopProof: "not-launched"` explicitly
distinguishes setup failure from `stopProof: "verified"` after workload stop.
Available Docker evidence is a closed stopped/exit/OOM summary; Cloud Hypervisor
counters can be explicitly supplemental rather than pretending identical backend
instrumentation exists.
Nonzero workload exits use the common `stage: "execution"` classification;
network membership checks use `network-isolation`, not `storage-probe`.
Pending public diagnostic recovery preserves its source and reports the affected
run separately without blocking unrelated runs. Reusing the affected Docker run
still requires trusted recovery with the original credential custody.
For agents, read the envelope's `streamCoverage` metadata alongside stream
availability: `enclave-session.log` contains projected lifecycle and failure
metadata, not captured engine streams. Session metadata does not prove that
every guest or launcher stream was collected.
For each stdout/stderr artifact, `artifactSource` distinguishes a Docker
`workload-file`, Cloud Hypervisor `backend-stream`, or `unavailable`. The separate
`agentSession` and `copilotDiagnostics` fields report unavailable raw session
coverage: untrusted session payloads never supply stdout/stderr artifacts, even
when standalone streams are missing or empty. Unsafe or oversized sources remain
classified and empty.

Artifacts persist outside the work directory:

| Runtime / host custody | Invocation path |
|---|---|
| Unprivileged Docker with narrow storage helper | `/var/lib/awf/enclave-storage/<host-uid>/host-state/debug-artifacts/docker/<run-id>/<invocation-id>/` |
| Privileged Docker host adapter | `/var/lib/awf-cloud-hypervisor/debug-artifacts/docker/<run-id>/<invocation-id>/` |
| Cloud Hypervisor | `/var/lib/awf-cloud-hypervisor/debug-artifacts/cloud-hypervisor/<run-id>/<invocation-id>/` |

Older Cloud Hypervisor hashed VM-run directories can remain below the same
protected root and remain mount-isolated. New captures use the canonical two-ID
layout, while retaining the existing `enclave-session.log` filename; do not infer
a legacy artifact's run identity from a new-layout path.

Docker's helper installation is version-matched through `install.sh`; install
or upgrade it with `bash ./install.sh vX.Y.Z --install-enclave-storage-helper`
(ordinary CLI installation does not provision it). Run AWF as the ordinary
host user with noninteractive authorization for that narrow helper, **not** by
running the whole workflow under sudo. The helper controls
only fixed-root invocation storage and file ownership, never arbitrary debug
destinations or arbitrary host commands. Docker public retention adds bounded
stdout/stderr files to the same verified aggregate invocation allocation; it
does not change resource budgets or impose a new process-wide file-size limit
on seed copying or query writes. Standard-library pipe drains continuously
consume stdout/stderr while retaining at most 1 MiB per stream, with bounded
collector shutdown rather than waiting forever for descendant writers.
Fixed capture-bound/capture-I/O evidence distinguishes truncation or unavailable
capture from a complete stream; oversized streams remain explicitly classified
and empty in the common artifact. The retention reader also rejects source files
above 1 MiB instead of exporting an unbounded file.
An unprivileged AWF process does not mean a rootless Docker daemon: this adapter
still requires a supported local rootful daemon with shared host mount visibility.

AWF checks the protected roots against primary-agent mounts and actual virtio-fs exports,
on every startup regardless of the current debug flag or runtime, and never
mounts it in the primary agent, broker, or enclave. Parent, child and symlink-alias
mount exposures are rejected even when capture is disabled. The Cloud Hypervisor protected root
and the fixed Docker helper storage root `/var/lib/awf/enclave-storage` remain
excluded independently of the active runtime or flag. Cloud Hypervisor
and privileged Docker artifacts are root-owned; unprivileged Docker artifacts
are owned by the host AWF UID under the helper-created owner-only `host-state`.
Protected artifact directories are `0700`, regular single-link
files are `0600`, and symlink destinations are rejected. They are **not** copied into ordinary
audit/log collections or widened for upload. Inspect them on the host and remove
the specific invocation directory when no longer needed.

The shared public diagnostics exporter explicitly allowlists `enclave-session.log`
and the dedicated enclave proxy's projected `enclave-proxy-events.jsonl` and
`enclave-proxy-container.log` in its bounded, short-lived debug artifact.
Only closed-vocabulary event, level, source, and numeric status fields from
container stdout/stderr are retained; arbitrary text, headers, and payloads
are discarded. A separately projected `enclave-proxy-response.json` preserves
run-cumulative status or an explicit unavailable classification when no
invocation debug directory exists. These records are distinct from the
primary agent's `api-proxy-logs`.

Dedicated-proxy auditing is independent of optional model-budget limits and
includes local WebSocket upgrade rejections. After 4096 responses, one bounded
overflow record makes the reader report `record-limit` rather than presenting
the earlier successes as complete evidence. The protected journal retains one
run-cumulative proxy debug projection (including closed rejection event names)
before teardown, even if startup failed before the first invocation. The smoke
collector verifies its run identity, owner-only permissions, schema and size
before exporting it; cumulative events are not copied into invocation directories.
Collection can identify the new protected run projection even if preflight
failed before the host executor created its run journal.
Dedicated proxy accounting remains a separate
closed projection of request/status and token totals, not raw HTTP bodies,
headers, or credentials. Public repository visibility is not a guarantee that
every log line is safe to publish; host-only retention is not automatic upload
authorization.

#### Shared public diagnostics exporter

`scripts/ci/collect-enclave-smoke-debug.cjs` is the supported exporter entrypoint
for both `docker` and `cloud-hypervisor`. The historical filename remains stable;
consumers do not need to copy its implementation or duplicate the diagnostic
schema. Pin the exporter checkout to a reviewed AWF release or full commit SHA
containing this interface. Install the entrypoint together with the sibling
`collect-enclave-smoke-debug/*.cjs` modules from that same checkout; TypeScript
tests are not deployment dependencies. The modules use only Node.js built-ins,
and the closed startup-check catalog is embedded in them, so isolated
installations do not need the AWF package, a separate schema, or built `dist`
files. A regression test keeps that catalog synchronized with the host
preflight schema. Pin the AWF execution installation separately.

The daily agent regression also retains `startup.json` in the protected export
directory before cleanup. This closed, bounded projection records the launch
stage, exit/signal classification, and startup-record availability even when no
invocation journal exists. It excludes raw AWF logs, prompts and capabilities.
If subsequent invocation collection fails, `startup.json` remains separate from
`collection-status.txt`; successful collection alone does not establish startup
or inference success.

Before the startup record exists, the CLI emits a bounded
`AWF_EARLY_STARTUP_FAILURE` marker containing only a version, fixed phase
(`configuration`, `validation`, or `backend-selection`), and allowlisted reason.
The exporter retains it as `diagnostic.earlyFailure`; unknown or malformed
markers are discarded, never copied as stderr. `cloud-hypervisor-enclave-admission`
identifies rejection by the primary-plus-enclave admission guard, not a storage,
guest, or provider failure. The daily regression's ordinary-job OIDC identity
uses signed `workflow_ref` and `workflow_sha` claims; reusable-job identity is
not admitted. Signature, source commit, artifact attestation, exact profile,
storage bounds, runtime matching, and no-fallback checks remain mandatory.
New daily-profile rejections use the same version-1 marker with the finite
`cloud-hypervisor-enclave-admission-` suffixes `workflow-source`,
`configuration-profile`, `token-acquisition`, `signature`, or `claims`.
These identify the failed check, not an inferred provider or KVM failure.
Token acquisition accepts HTTPS endpoints under GitHub's
`.actions.githubusercontent.com` namespace, including regional hosted-runner
endpoints; redirects and curl configuration files are not followed or loaded.
Tokens, request URLs, headers, and curl stderr are never included in the projection.

After finalization, the daily regression also emits
`AWF_ENCLAVE_REGRESSION_FINALIZATION` and retains a bounded `finalization.json`.
It records result validation separately from AWF stop/exit, audit presence,
schema/invocation validation, cleanup, and diagnostic retention, preserving the
first failure and subsequent failures without exception text or audit payloads.
Post-readiness failures also retain a closed `resultFailure` in both harness
records: parser/protocol failure, tool rejection, result shape/type validation,
probe-value mismatch, or unknown. Its code is allowlisted; no result payload or
exception message is retained. Collection adds an allowlisted terminal
`executorOutcome` only from the identity-checked invocation journal; absent or
unrecognized outcomes remain unknown. Startup readiness is context, not a
classification of result failure.
For eligible stopped public workloads, bounded, identity-checked, redacted stderr
can supply a common failed `entrypoint-initialization` record with an allowlisted
operation, category and errno (for example, `preflight-session-log` permission
denial). A missing or unusable session transcript does not hide that fallback or
become a captured transcript; its status remains explicit.
Docker also retains eligible host setup evidence before releasing invocation
storage. If capture custody or retention fails, recoverable source storage stays
protected and cleanup remains failed. When host reconciliation itself cannot
establish safe workload state, `retention-unavailable.json` records only closed
host metadata with reason `host-reconciliation-incomplete`. The exporter accepts
no workload streams alongside that record and reports the shared envelope as
unavailable; it makes no launch, stop, exit-code, or success claim.
Audit presence, schema, and invocation metadata are inspected on failed results
too. `auditEvidence.contract: failure-observation` distinguishes that inspection
from the successful invocation contract; failure records never count as successful
invocations. Missing or invalid evidence and cleanup errors remain secondary to
the original result failure. Success still requires the exact approved probe,
one intended public success audit, verified stop/exit, and complete cleanup.
Both harness records are validated independently when invocation collection fails.
The harness keeps its audit directory outside `workDir`, which AWF removes on
shutdown; valid invocation output alone cannot override missing audit or incomplete
cleanup.
The harness does not pre-create AWF's work directory: admission rejection before
AWF initialization leaves no harness-owned work directory to remove. If AWF has
created state, the existing cleanup check still fails on residue; the harness
never recursively deletes unverified recovery state to suppress that failure.

```text
node collector.cjs prepare BACKEND RUN_ID-RUN_ATTEMPT RUNNER_UID RUNNER_GID
node collector.cjs collect BACKEND RUN_ID-RUN_ATTEMPT RUNNER_UID RUNNER_GID
```

Both operations run on the **host**, as root, using the same backend, key and
numeric runner identity. Use `id -u` / `id -g` before sudo, not the guest's UID.
The historical `prepare KEY` / `collect KEY UID GID` forms remain
Cloud Hypervisor-only compatibility interfaces; new callers should select the
backend explicitly and bind the runner identity during preparation.
Only these preparation/collection operations and installation of the trusted
exporter require host privilege; do not sudo the whole Docker workflow.
The exporter has no CLI option for arbitrary protected source roots. Docker
discovery covers the helper-owned and privileged layouts in the table above;
Cloud Hypervisor discovery uses its host-executor journal and protected debug
root, including run-cumulative proxy projections.

**Scope and lifecycle.** Prepare once before AWF starts, then collect once after
AWF has finished teardown, including after nonzero exit. Preparation takes a
protected inventory baseline; pre-existing artifacts are excluded. One prepared
scope supports **one new AWF run and at most one enclave invocation**. Multiple
runs, invocations or entries sharing an invocation identity are rejected, not
merged or silently selected. Do not run concurrent AWF jobs under the same host
identity/storage scope. Use a fresh run/attempt key for a retry; preparing an
existing key is an error. This interface does not resume an old collection or
collect a run that started before preparation.

**Validation and output.** The exporter uses the shared version-1
`diagnostics.json` envelope and session projection described above, not a new
execution schema. Identity, runtime, stopped/not-launched proof, closed
operation/session evidence and stream availability must agree with retained
artifacts. Retained public artifacts are produced only after AWF's verified
public-debug eligibility gate; private, dynamic and unverified scopes cannot
enable export through CLI arguments. Source directories and files remain
protected: no symlinks, single-link regular files, owner-only permissions,
bounded inventories, at most 32 invocation files and at most 1 MiB per stream.
Publication allows those 32 files, four fixed run-level proxy projections, an
optional 4 KiB startup projection and one status file: at most 38 files and
36 MiB plus 8 KiB in total.
Credential-pattern redaction is also applied during export; it is not a
replacement for AWF's capture-time credential redaction.

Cloud Hypervisor retains its allowlisted launcher, guest, VM, network,
confinement and virtio-fs supplemental files, plus closed proxy accounting and
response/debug projections. Docker does not require or synthesize these files.
Legacy Cloud Hypervisor supplemental-only captures are not evidence of a
complete shared envelope. Missing capture remains missing; an empty placeholder
does not become a successful capture.

All sources must validate before publication. The host stages output below
`/var/lib/awf-enclave-smoke-export/<key>/`, outside agent/guest mounts. Only
`upload/` and its `0600` files are handed to the specified runner UID/GID; source
permissions, the baseline and the exporter are never widened. Upload only
`upload/`, never the protected retention roots, baseline, recovery journal,
raw API-proxy telemetry or guest output directory.

`collection-status.txt` reports collection and absent evidence independently of
the envelope's execution outcome. A nonzero workload exit is still collectable;
`failure`, `exitCode`, `primaryFailure` and `cleanupFailure` retain their meaning.
A retention failure may leave no envelope, so absent evidence alone cannot
diagnose execution or retention failure. Collection rejection exits nonzero and
reports a safe `failedCheck` identifier and bounded `category`, never a source
path or arbitrary exception message. Where the prepared scope is safe, only this
failure status is published; partially validated evidence is not uploaded.
Keep the AWF step's original outcome: do not replace it with the collector's
exit code or infer workload success from successful collection.

Examples of failed checks are `retention-eligibility`, `diagnostics-identity`,
`stop-proof`, `file-links`, `file-permissions`, `file-size`, `run-budget` and
`invocation-budget`. Categories distinguish `ineligible`, `not-stopped`,
`absent-evidence`, `unsafe-file`, `unsafe-directory`, `unsafe-permissions`,
`oversized`, `concurrent-runs`, `multiple-invocations`, `scope-already-collected`,
`invalid-evidence` and `read-failed`. These identify a failed collection check,
not an inferred workload root cause.

**Version-pinned Docker consumer example.** This example pins the exporter to the
implementation commit below; review it independently before adoption and keep
future upgrades pinned to a reviewed release or full commit SHA.
The exporter is installed before the agent can modify the checkout. AWF must
already be installed at a reviewed version supporting public Docker retention,
with an eligible public-only config and host mount visibility.

```yaml
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
    with:
      repository: github/gh-aw-firewall
      ref: '551e4c5e9575c8d5075acfdd879083fbe2ece49b'
      path: trusted-awf-exporter
      persist-credentials: false
  - name: Prepare public Docker diagnostics
    env:
      DEBUG_RUN_KEY: ${{ github.run_id }}-${{ github.run_attempt }}
    run: |
      sudo install -d -m 0711 -o root -g root /var/lib/awf-enclave-smoke-export
      sudo install -m 0600 -o root -g root \
        "$GITHUB_WORKSPACE/trusted-awf-exporter/scripts/ci/collect-enclave-smoke-debug.cjs" \
        /var/lib/awf-enclave-smoke-export/collector.cjs
      sudo install -d -m 0700 -o root -g root \
        /var/lib/awf-enclave-smoke-export/collect-enclave-smoke-debug
      sudo install -m 0600 -o root -g root \
        "$GITHUB_WORKSPACE/trusted-awf-exporter/scripts/ci/collect-enclave-smoke-debug/"*.cjs \
        /var/lib/awf-enclave-smoke-export/collect-enclave-smoke-debug/
      sudo node /var/lib/awf-enclave-smoke-export/collector.cjs \
        prepare docker "$DEBUG_RUN_KEY" "$(id -u)" "$(id -g)"
  - name: Execute AWF
    id: execute
    run: awf --config "$GITHUB_WORKSPACE/awf-config.json" -- copilot
  - name: Collect public Docker diagnostics
    if: always()
    continue-on-error: true
    env:
      DEBUG_RUN_KEY: ${{ github.run_id }}-${{ github.run_attempt }}
    run: |
      sudo node /var/lib/awf-enclave-smoke-export/collector.cjs \
        collect docker "$DEBUG_RUN_KEY" "$(id -u)" "$(id -g)"
  - name: Upload validated diagnostics or safe collection status
    if: always()
    uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9
    with:
      name: public-enclave-debug-${{ github.run_id }}-${{ github.run_attempt }}
      path: /var/lib/awf-enclave-smoke-export/${{ github.run_id }}-${{ github.run_attempt }}/upload/
      if-no-files-found: warn
      retention-days: 1
```

The execution step deliberately has no `continue-on-error`; collection/upload
run after failure without changing its outcome. If preparation itself is unsafe,
there may be no upload directory. Use short retention and explicit publication
authorization even for public repositories.

#### Controlled inspection and sharing

1. Locate the exact run/invocation path above using opaque host executor IDs.
   Inspect `diagnostics.json` first as its owning host user (root only for
   root-owned artifacts); do not infer an exit code from a host setup exception.
2. Review only that invocation's four allowlisted files locally. Verify the
   expected owner, directory `0700`, regular single-link files `0600`, and at
   most 1 MiB per file. Reject aliases, unexpected files and mismatched IDs.
   Redaction is defense in depth: public repository visibility does not make
   prompts, outputs, provider details or unrelated host content safe to publish.
3. If incident-specific disclosure is authorized, stage **only reviewed,
   approved copies of those named files** in a dedicated upload directory.
   Never change protected-source permissions or upload a parent directory,
   recovery journals, seeds, capabilities, environment dumps, raw proxy logs,
   Docker inspect output, or an entire AWF work directory. Omit any unapproved
   file; no broad artifact glob or recursive archive is allowed.
4. Use the existing incident artifact mechanism with explicit file paths,
   an aggregate ceiling of 4 MiB for the common envelope and one-day retention.
   Do not paste stream contents into ordinary logs, PR comments or summaries.
   Remove staging copies after upload and the exact protected invocation
   directory once the incident's local retention requirement is satisfied.
   The Cloud Hypervisor smoke collector's separately bounded, explicitly
   allowlisted proxy/VM evidence is not blanket authorization for Docker logs.

Cloud Hypervisor additionally retains the trailing **1 MiB per raw stream/file**, not an unlimited
transcript: guest stdout/stderr, launcher stdout/stderr, serial/VMM logs, and
available virtiofs logs. Existing VM, network and confinement metadata accompany
the logs. If a tail begins mid-line, its leading boundary fragment is discarded
before redaction, rather than publishing a credential fragment whose prefix was
outside the retained window. Collection runs before run-directory and network cleanup, including
partial startup failure; an early termination/cleanup failure also attempts
collection before propagating the failure. Missing/not-yet-created streams can
be empty or absent. Once collected, cleanup retries do not overwrite the
evidence. An artifact write failure is surfaced as an executor cleanup failure,
not a successful invocation. Abrupt host termination/SIGKILL cannot guarantee
collection; existing resource-recovery rules still apply.

Before startup on privileged Linux hosts, the resolved configuration is
published as `/run/awf-config-audit/run-*/awf-resolved-config.json`.
The root-controlled `0711` publication root is outside the guest's writable
`/tmp` export; overlapping custom mounts and VM exports are rejected.
Only the fresh per-run directory (`0700`) and JSON (`0600`) are handed to the
actual sudo caller, including valid root or low UID/GID callers. No subsequent
privileged writer touches that publication. The shared audit destination is
not chowned, and private workDir, control/recovery data and raw debug artifacts
are not opened or permission-widened.

The path is logged and exported as `AWF_RESOLVED_CONFIG` through `GITHUB_ENV`
when available, before startup/cleanup can fail. Collectors must explicitly
include this variable's path in **both redaction and artifact collection**.
The host-only variable is excluded from sandbox environment forwarding; the
export does not create or widen permissions on runner command files.
Existing gh-aw compilers that collect only the configured audit tree do not
automatically collect this early publication; updating that upstream contract
is still required for fail-closed cleanup failures. An environment export
alone does not change those compilers' collection globs. The caller can read,
rewrite, atomically replace and remove the isolated file without traversing
private state. Publications survive failed cleanup and must be removed by the
host runner after collection.

After successful cleanup finishes all privileged audit writers, a separate
`awf-resolved-config.json` compatibility snapshot is exclusively created in the
final audit tree and only that file is handed off. This snapshot is absent
when cleanup fails or `--keep-containers` is used. Rootless and non-Linux runs
skip the early `/run` publication and path export without warning; after
successful cleanup, their resolved config remains in the configured or default
audit tree for standard collection. Final config and iptables publication reject
existing files (including links) rather than overwrite them. Unsafe
destinations warn and preservation is reported as incomplete.
An absent `enclave.jsonl` when containers never started is not
evidence of an enclave invocation; retain the startup exit marker separately.
Release-pinned workflows need an AWF release containing these diagnostics and
handoff changes before they can use them.

**Disclosure risk:** public repository visibility does not make raw output safe.
Payloads, model responses, URLs, and incidental data may still contain secrets
or other sensitive content. Use only synthetic public-fixture inputs, inspect
artifacts before sharing, and do not upload them to broadly readable workflow
artifacts. The flag changes only host diagnostics: structured results, finite
schemas and disclosure budgets, invocation counts/deadlines, credential
isolation, resource/confinement limits, and no-network script behavior are
unchanged. Raw logs and error text are never returned to the primary agent.

### Redacted enclave-proxy usage evidence

Trusted Cloud Hypervisor enclave shutdown retains one **run-cumulative** usage
snapshot after host-executor admissions and invocations drain, before Compose
and the enclave-private proxy log directory are removed. It reads only the
dedicated proxy's `token-tracker-audit.jsonl` and `token-usage.jsonl`; it never
exports these raw logs, request IDs, model names, URLs/paths, messages, headers,
credentials, or request/response payloads.

The summary contains HTTP **tracked upstream response** counts and numeric
status-code counts, WebSocket tracking-session counts, closed-vocabulary
tracking outcomes, and summed input/output/cache-read/cache-write token counts.
These are observed accounting records, **not** attempted-client-request totals,
per-invocation charges, or proof that all upstream usage was reported.
Pre-response transport failures are not tracked responses. Token totals cover
only usage records emitted by the proxy; missing provider usage, dropped writes,
and logging failures cannot be recovered. No inference is drawn from an absent
file. The proxy remains running during this capture, so it is a bounded snapshot
after host drain, not a finalized proxy-shutdown receipt.

Each source has an explicit status: `captured`, `empty`, `missing`, `unsafe`,
`oversized`, `record-limit`, `malformed`, or `read-failed`. Undrained host shutdown
uses `not-drained`; a script-only run uses `not-applicable`. Unavailable or
invalid sources omit counters/totals rather than claiming zero. A malformed
record, invalid/overflowing count, unfinished line, or invalid UTF-8 rejects the
entire affected source, not just its last record.

Capture opens exactly two fixed filenames, at most **1 MiB each**, **4096 records
per source**, and **16 KiB per line**. It rejects symlinked directory chains,
non-regular/multiply-linked files, unexpected ownership/device/modes, and reads
with `O_NOFOLLOW | O_NONBLOCK`. The log root must be `0700`; audit files must be
`0600`. The token log's existing `0644` mode is also accepted only inside that
private directory. No permissions on raw logs are widened.

The closed projection is atomically persisted as component
`enclave-proxy-usage` under
`/var/lib/awf-cloud-hypervisor/host-executor-journal/diagnostics/`, in a `0600`
file beneath `0700` protected directories. It survives invocation/private-root
and ordinary work-directory cleanup. The existing protected evidence handoff
also copies it to `audit/diagnostics/cloud-hypervisor/host-executor/`. Persistence
or handoff failure is surfaced, not treated as a successful evidence capture.
SIGKILL/host loss before capture cannot guarantee a summary.

The host-only public-fixture collector
`scripts/ci/collect-enclave-smoke-debug.cjs` resolves the exact run-owned summary,
reads at most **16 KiB**, independently re-projects its closed fields, and exports
only `enclave-proxy-usage.json` (no run identity) alongside the bounded debug
artifacts. Missing summaries are explicit in `collection-status.txt`; unsafe
sources abort collection before publishing. This adds at most one summary to
the existing 32-file raw-debug bound. It does not enable raw debug collection or
change any execution, admission, credential, or disclosure policy.

### No-network script-enclave profile

The script-enclave workload profile selects `network.mode: none`. Trusted
host-side planning derives one run-scoped empty network namespace and launches
the VMM inside it, but creates no NIC, TAP, veth pair, bridge attachment,
address, route, DNS configuration, nftables service rule, Squid dependency, or
API-proxy/mcpg path. The VM payload omits `net`, the guest command line omits
interface/address/gateway arguments, and the VMM receives temporary access to
`/dev/kvm` but not `/dev/net/tun`.

The cleanup record represents this as a namespace-only resource rather than
fabricating primary-agent interface fields. Namespace teardown is bounded and
idempotent, including partial startup before VM creation.

### Agent-enclave network profile (storage prerequisite required)

The agent-enclave plan uses the dedicated, internal `awf-enclave-agent` bridge,
never `awf-net`. Host-side Docker network inspection verifies the fixed
subnet, local internal bridge and exact peer membership (including the
compiler-handoff mcpg container identity when configured) before resolving its
bridge interface. The plan selects only the configured engine's dedicated API
proxy port at `172.31.0.30` and, when GitHub access is configured, the
compiler-owned mcpg data-plane port 8080 at `172.31.0.40`. Neither mcpg's
delegation-control listener nor any other port is admitted. The caller cannot
provide a bridge, peer address, route, DNS server, TAP name or firewall rule.

The VMM would join a per-run host network namespace with a TAP and veth
attached to that verified bridge. Its host-namespace nftables forward chain
defaults to drop, checks guest MAC and source IP, rejects DNS and host/link-local
destinations, and accepts only the selected destination/port pairs; matching
SNAT rules permit replies. This boundary applies even when guest software
ignores proxy variables. The existing reservation and durable cleanup record
track the namespace, veth, TAP and scoped bridge rule for rollback and
idempotent teardown. Cloud Hypervisor enclave selection uses the trusted host
executor, with a production hard-bounded storage provider on eligible hosts.
Unavailable storage or host prerequisites reject admission before staging,
network, or VM side effects.
The optional `AWF_TEST_ENCLAVE_NETWORK=1` Jest integration test exercises
permitted and denied TCP packets across this host nftables boundary on a
privileged Linux host with working network namespaces and veth forwarding.

### Enclave virtio-fs layouts (storage prerequisite required)

Script and agent enclave exports are derived from the authenticated host
executor's trusted run state and invocation plan. The plan accepts no path, tag,
guest target, or permission from the broker. It resolves the selected static
seed under the run's seed directory and the invocation's fixed child
directories; all sources must already exist as canonical real directories.
Planning creates no directories or mounts, so path or policy validation fails
before filesystem side effects.

Both roles receive the selected seed at `/input-seed` and the immutable
invocation request at `/input-request`, both host-enforced read-only. Each role
gets only its own `/output` and `/runtime` directories as writable exports.
Agent enclaves additionally receive only the distinct `/session-handoff`
directory as a read-only export and `/session-state` as a writable export; the
parent invocation directory, delegation-control files, and executor state are
never exported. No enclave export uses or synthesizes `/workspace`. Guest
mount-tree overrides are rejected for enclaves, so guest cooperation cannot
widen an export's host-enforced mode. Export tags, targets, counts, and modes
are closed per role, with duplicate and overlapping targets rejected.

The primary-agent layout remains the existing `/workspace` layout. The internal
host executor derives these enclave exports; user-facing script- and
agent-enclave VM launches remain fail-closed while the trusted aggregate
writable-storage provider (#9394) is unavailable.

### Enclave resource profiles (storage prerequisite required)

The host creates one immutable resource profile from the workload role; the
broker protocol, guest environment, and arbitrary launch metadata cannot set or
raise these fields. The role budgets are:

| Limit | Script | Agent |
| --- | ---: | ---: |
| Cloud Hypervisor guest RAM | 768 MiB | 768 MiB |
| Guest vCPUs | 1 | 1 |
| Host CPU quota | 500 milli-CPU | 500 milli-CPU |
| Guest process limit (`RLIMIT_NPROC`, UID 65534) | 47 | 47 |
| Per-file limit (`RLIMIT_FSIZE`) | 512 MiB | 256 MiB |
| Open files (`RLIMIT_NOFILE`) | 1024 | 1024 |
| Role work tmpfs | `/query`, 256 MiB | `/tmp`, 96 MiB |
| Additional tmpfs | `/tmp` 16 MiB, `/run` 16 MiB, `/dev/shm` 32 MiB | `/home/awf-enclave` 32 MiB, `/run` 16 MiB, `/dev/shm` 32 MiB |
| Aggregate writable guest-export storage ceiling | 1 GiB | 512 MiB |
| Host-only immutable snapshot staging ceiling | 4 GiB | 4 GiB |
| Host-only rootfs preparation ceiling | 4 GiB | 4 GiB |
| Host-only final image and VM run-state ceiling | 4 GiB | 4 GiB |
| Guest UID/GID | 65534:65534 | 65534:65534 |

The validated host profile distinguishes execution `kind` from `artifact`:
`primary-agent` selects `primary`, while both enclave roles select `enclave`.
For schema version 2, both enclave roles stage the same verified rootfs digest
but launch their respective fixed entrypoints. Exact-release version-1 split
artifacts remain selected by role; version-1 shared layouts retain their shared
digest checks. The shared filesystem includes both entrypoints and shell tools,
but neither their presence nor the broker request authorizes an agent launch
from a script profile. The script still has no NIC or credentials.

`src/cloud-hypervisor/workload-profile.ts` owns the host role entrypoints and
resource profiles. Deterministic contract assertions in
`scripts/ci/cloud-hypervisor-enclave-artifacts.test.ts` compare guest identity,
rlimits, role tmpfs sizes, and build-time entrypoints and identity against
the host policy; run them with
`npx jest --runInBand scripts/ci/cloud-hypervisor-enclave-artifacts.test.ts`.
VM sizing, host CPU quotas, and aggregate writable-storage ceilings are
separate host-only limits, not guest tmpfs or rlimit settings.

The VM receives exactly the profile's vCPU count and memory. The host cgroup
applies a matching 50000/100000-µs CPU quota to the VMM and its virtio-fs
processes; the guest sees one logical vCPU, while its total host scheduling rate
is capped at half a CPU. Host cgroup memory includes 256 MiB of VMM/device
overhead above guest RAM. Primary-agent runs continue to use their existing
Cloud Hypervisor options and cgroup headroom.

Before the VSOCK listener starts, the guest supervisor mounts each required
tmpfs with `nosuid,nodev` (and `noexec` for the role-work, temporary, and home
filesystems), then
verifies the mounted filesystem type and maximum capacity. It applies and reads
back the process, file-size, and open-file rlimits. The guest root disk is opened
read-only by Cloud Hypervisor and booted `ro`; the fixed virtio-fs export plan
provides the only other write locations. Agent guests bind the writable
`/runtime` export at `/agent` (`nosuid,nodev`), the invocation-private runtime
root the agent entrypoint expects; boot fails if that export is missing or
read-only. Enclave boot lines that declare a primary workspace device, mount,
or `workspace` export are rejected. Script and agent requests must use the
profile's fixed UID/GID. The supervisor clears supplementary groups and drops
all capabilities except `CAP_SETGID` and `CAP_SETUID`, which its trusted
launcher needs to transition the child identity. Capabilities, the bounding
set, and `no_new_privs` are per-thread kernel state, so the cgo-free supervisor
applies each change to every Go runtime thread and verifies every entry under
`/proc/self/task` before serving requests. After the identity transition, the
execution trampoline verifies UID/GID, empty groups, empty effective,
permitted, inheritable, and ambient capability sets, the restricted
`CAP_SETGID`/`CAP_SETUID` bounding set, rlimits, and `no_new_privs` on every
thread before `exec` of workload code. `no_new_privs` prevents the workload from gaining
privileges through executable metadata. Missing mounts, unsupported kernel
controls, or verification mismatches abort startup rather than launching
without a limit.

Agent enclaves reserve guest root (with only `SETUID`/`SETGID`) for the fixed,
immutable trusted entrypoint. It retains real/saved root identity but performs
ordinary file operations with effective UID/GID `65534:65534`. Only transcript
operations temporarily restore effective root, appending to the root-owned
`0600` file in the root-owned `0700` `/session-state` export. Preflight opens
that same file under the writer identity and rejects unsafe ownership, modes,
links, parent directories, and read-only mounts. Before launching Copilot,
Codex, or Claude, the entrypoint permanently drops all child UID/GID identities
to `65534:65534`, clearing supplementary groups and capabilities. The engine
cannot replace the transcript or access the trusted parent's process resources.
The trusted storage provider preserves guest root in virtio-fs UID/GID
translation only for this exact transcript export. Non-root IDs there and all
IDs on other exports remain squashed to the non-root workspace identity.

The trusted host executor mounts one invocation-private Linux **tmpfs** at
`/run/awf-cloud-hypervisor/enclave-storage/<vmRunId>`, with `size=1073741824` for scripts (1 GiB) or
`size=536870912` for agents (512 MiB). The production provider routes the closed
writable virtio-fs exports through this single allocation domain. Request and handoff
files also consume its budget. Writable state uses `nosuid,nodev,noexec`
and shares one tmpfs superblock, not independent capacity limits.
Linux charges allocated pages atomically, including concurrent writes and writes into sparse-file holes;
allocation beyond the aggregate ceiling returns `ENOSPC`.
Immutable invocation snapshots instead use a separate root-owned 4 GiB tmpfs
at the allocation's `artifacts` child, reusing the host-only artifact verification
budget. It fits the full shared enclave image plus tools and metadata without
relying on sparse allocation. The snapshot is sealed read-only and executable;
neither this filesystem nor its writable parent is exported to the guest.
Rootfs preparation (`cloud-hypervisor-rootfs`) and final image/VM run state
(`runs`) each use another independent 4 GiB tmpfs with `nosuid,nodev,noexec`.
The snapshot, prepared image, and final staged image coexist, so they cannot
share a single 4 GiB budget. Preparation still uses the normal supervisor/hosts
injection and filesystem checks; final staging still uses the normal VMM
identity handoff. The enclave root disk remains guest-read-only, and these
host staging directories are not writable guest exports.
The combined host storage bound is therefore the role ceiling plus 12 GiB.
All four filesystems remain invocation-private and identity-journaled, with the
same fail-closed mount verification, sealing, reverse-order cleanup and recovery.
Verification checks each exact capacity, four distinct backing devices, and
the sealed snapshot's membership in the artifact filesystem. Recovery validates
each mount's expected backing device and filesystem-relative root, retaining
support for older single-filesystem journals without permitting changed identities.
An image or host staging set that cannot fit fails closed; AWF does not
enlarge the guest profile to accommodate it.
Sparse logical lengths do not allocate pages and do not bypass the allocation
limit. No disk quota, loop device, or guest-only `size=` limit is required, so
the mechanism uses the supported GitHub-hosted Linux/KVM runner's existing
mount/virtio-fs path. Guest-internal tmpfs ceilings remain separate.

Host-only invocation mount points live under
`/var/lib/awf-cloud-hypervisor/host-invocations/<runId>/<entryId>/<invocationId>`,
not the broker's `/var/tmp` work directory. AWF validates every ancestor as a
root-owned, non-writable real directory without making a sticky-directory
exception. Each mount point binds the allocation domain's `state` directory;
it is not a second allocation. Empty mount-point directories and durable
control journals contain no workload or artifact bytes. Admission rejects
primary-agent mounts exposing these paths, the allocation roots, or recovery
journals.

Host tmpfs pages are charged to the writing virtio-fs process's memory cgroup.
The enclave-only host `memory.max` therefore includes the fixed storage ceiling
in addition to 768 MiB guest RAM and the existing 256 MiB VMM overhead:
2 GiB for scripts and 1.5 GiB for agents. This avoids preempting the storage
ceiling with the old shared-cgroup budget; it does not enlarge guest RAM or add
a configurable resource limit. Host memory exhaustion can still terminate an
invocation rather than return `ENOSPC`, and is treated as executor failure.
Primary-agent cgroup budgets are unchanged.

Before staging inputs and again before starting virtio-fs daemons, AWF verifies
canonical export paths, the exact invocation mount in `/proc/self/mountinfo`,
its tmpfs type, private mount identity, mount options, and exact role capacity
from `statfs`. This is verification of a kernel-enforced backing store, not
a free-space preflight. Missing, undersized, oversized, aliased, nested, or
unverifiable mounts abort startup. There are no caller-selectable storage paths,
sizes, classes, overrides, or fallback to the runner filesystem.

The existing durable host-executor resource journal records the underlying
directory before mounting and captures the tmpfs mount identity before use.
Completion, timeout, cancellation, and partial startup wait for outstanding
provisioning and VM/virtio-fs teardown before ordinary (never lazy) unmount and
directory removal. Abandoned-run recovery first reaps the VM cleanup record,
then verifies recorded directory/mount ownership and removes invocation storage.
Unmount or ownership-verification failure retains the recovery record, reports
incomplete cleanup, and keeps admissions closed; it never deletes through a
live mount.

`src/cloud-hypervisor/enclave-storage.integration.test.ts` exercises the actual
host backing paths served by the closed writable exports, including role-sized
aggregate `ENOSPC`, sparse and concurrent writes, invocation isolation, and busy
unmount failure. It also fills storage in the production host cgroup budget while
holding the guest-RAM equivalent resident, with swap disabled, to check that
storage exhaustion is not preempted by a cgroup OOM. Run it as root in a private mount namespace with
`AWF_TEST_ENCLAVE_STORAGE=1 npm test -- --runInBand enclave-storage.integration.test.ts`.
The gated `host-probes` job in `.github/workflows/test-cloud-hypervisor-enclaves.yml`
runs this suite and `enclave-trusted-storage.integration.test.ts` via
`sudo unshare --mount --propagation private`.
Live guest transport conformance additionally requires the release-attested role
artifacts and KVM runtime wiring.

The rootfs build removes package-manager executables, the importable `pip` and
`ensurepip` modules (so `python3 -m pip` cannot run or be recreated),
setuid/setgid files, and file capabilities before creating either role image.
The build executes each image's Python to confirm neither module resolves, and
the verifier checks required supervisor/runtime paths and the absence of those
modules in every Python library tree. The build also checks that no privilege
bits or file capabilities remain.

The agent image layers Copilot, Python and runtime dependencies on the primary's
build-tools OCI image (not its ext4 rootfs), sharing the existing development
toolchain, libraries, `gh`, and `iproute2` for PID 1 network setup. Release builds
use the same-release build-tools digest; local builds must supply the base
explicitly (`--build-arg BUILD_TOOLS_IMAGE=<local-image-or-digest>`) or use AWF's
Compose BuildKit service context (Compose 2.17 or newer). Production release and
local Compose wiring do not select a registry `latest` base. The PR scan retains
the locally built base until dependent builds finish, including
cleanup on failed scans/builds. The shared base builds `gh` from the same
checksum-pinned source and patched Go/dependency versions as the primary agent
image, rather than Ubuntu's older binary, and removes the unused inherited
Pebble service manager. Both the base and enclave image remain subject to the
unchanged High/Critical vulnerability gate. The image build and
exported-tree build both execute `/usr/bin/ip -Version` (including its dynamic
loader and libraries); the ext4 verifier requires that executable. The supervisor
uses fixed bin/sbin paths, not ambient `PATH`. The exported-tree builder also
executes the shared compilers/build utilities after package-manager
removal. Script guests remain no-network and
do not require this utility. Existing attested images are immutable: this packaging
fix requires rebuilt, release-attested agent artifacts, not a host binary overlay
or bypass of artifact verification.

Rootfs SPDX generation hashes the image as a bounded stream, including sparse
holes, so images larger than Node's 2 GiB whole-file read limit retain the same
SHA-256 checksum and digest-derived document namespace. Read failures abort
generation rather than producing an unbound or partial SBOM.

The larger shared image raises hosted-runner disk use. Both the guest artifact
build and the blocking PR image scan delete intermediates once they are consumed
and log `df` checkpoints. The guest build removes the virtiofsd cargo tree, kernel
source/object tree, enclave rootfs trees (after their SBOMs), and primary rootfs
tree (after its ext4). CI opts in to pruning Docker build cache
(`AWF_CH_PRUNE_DOCKER_BUILD_CACHE=1`). The PR scan prunes build cache after each
image build, so only the retained base and current image remain when the archive
is saved. Tagged images, published outputs, archive encoding, digests, SBOM and
attestation bindings, and scanner thresholds are unchanged. Both jobs first
remove preinstalled runner SDKs they never use.

`TestEnclaveGuestLimitsLive` (run as root by the Cloud Hypervisor preview
workflow) applies the real agent-role tmpfs, rlimit, read-only root, and
all-thread privilege setup in a private mount namespace and launches a workload
through the execution trampoline. The workload must observe `ENOSPC` on each
bounded tmpfs, `EFBIG`, `EMFILE`, and `EAGAIN` at the file-size, open-file, and
process limits, `EROFS` on read-only storage, UID/GID 65534 with no groups, and
empty capabilities with `no_new_privs` on every thread. Booting enclave rootfs
images under KVM remains gated on runtime wiring. No runtime-required privilege exception is
allowlisted. These profiles and guest controls do not enable Cloud Hypervisor
enclave execution by themselves. Runtime selection now connects the host-owned
listener and broker adapter to the one-shot VM backend using unchanged protocol
v2. The host must first supply the trusted storage provider from #9394 and pass
supported-host/artifact preflight. Production installs that provider on eligible
hosts; unsupported hosts still fail explicitly without runtime fallback.
An authenticated broker startup probe uses `status` for an unknown
invocation; it launches no VM and introduces no new protocol operation.

## Security boundaries

### Host eligibility and artifact trust

The default runtime profile accepts GitHub-hosted Ubuntu x86_64 runners.
On self-hosted Actions runners, AWF selects the self-hosted profile
automatically (`--cloud-hypervisor-self-hosted` additionally requires one).
It is primary-agent-only and requires the checks shared with NVX (Ubuntu 24.04
x86_64, writable cgroup v2 controls, accessible KVM/TUN devices, and rootful
local Docker) plus enabled Landlock. It does not change artifact provenance
requirements or relax confinement. See the [runner checklist](cloud-hypervisor-runner-guide.md).

AWF never downloads runtime artifacts automatically. Each AWF release publishes
one Cloud Hypervisor manifest and its GitHub artifact-attestation Sigstore
bundle alongside the artifact archive. The manifest records the release tag,
source commit, exact Cloud Hypervisor, `virtiofsd`, kernel, rootfs, and
supervisor versions, canonical filenames, and SHA-256 digests.

Preflight first verifies the manifest itself with the bundled attestation,
constraining the certificate identity to this repository's release workflow
and rejecting self-hosted signers. Only after that succeeds does AWF parse the
manifest, require its release tag to match both the operator's expected tag and
the checked-in guest compatibility pin, and verify the artifacts selected for
the workload. Default primary startup requires its rootfs and any manifest-declared
rootfs SBOM; enclave-only startup does not require either primary file. Before
verification, AWF copies the manifest, bundle, VMM, `virtiofsd`, kernel,
supervisor, and (for primary startup) rootfs and declared SBOM into a
root-owned, non-writable snapshot under
`/var/lib/awf-cloud-hypervisor/trusted-artifacts/`. That root must be on an
exec-capable filesystem: AWF resolves its mount and fails closed before copying
anything when the mount carries `noexec`, instead of surfacing an opaque
`EACCES` from the later `--version` probe. Enclaves instead stage the snapshot in
their invocation-owned, host-only 4 GiB artifact tmpfs, using an executable
read-only view separate from role-sized writable state. Run-level enclave preflight
verifies immutable copies in short-lived, journaled preflight domains. Runtime-artifact and
role-artifact verification each use a root-owned 4 GiB host-only tmpfs,
independent of the configured enclave role. The enclave common-artifact
snapshot includes VMM, virtiofsd, kernel, supervisor, manifest, and bundle,
but not the unused primary rootfs or its SBOM. Verification storage must not
be charged to an agent enclave's 512 MiB invocation budget.
Role verification includes the temporary manifest/bundle files used for
attestation and verifies both roles
sequentially even for script-only runs, so it must fit the larger agent image
without relying on sparse allocation. Writable invocation storage remains capped at
1 GiB for scripts and 512 MiB for agents; neither guests nor broker requests can
select the verification budget. Role rootfs, provenance,
and SBOM inputs are captured into root-private bounded storage before hashing
and attestation, with each role copy removed before staging the next. These domains close
before listener startup; no unbounded shared snapshot remains.

The shared image from regression run `42322275102` (source
`e593eb212a99e121d1f87d2a874ac2ddb2ad3953`) is 3,345,670,144 bytes.
Both sparse rsync and fully allocated copies reproduce exit 11 in the former
2 GiB production allocation; the receiver reports errno 28 (`ENOSPC`).
The fixed 4 GiB ceiling accommodates that image without assuming sparse holes.
The privileged `enclave-trusted-storage.integration.test.ts` regression accepts
`AWF_TEST_RELEASE_ROOTFS=/absolute/path/to/enclave-rootfs.ext4` together with
`AWF_TEST_ENCLAVE_STORAGE=1`; run its `release-built shared rootfs` cases as root
in a private mount namespace. It compares sparse and fully allocated copies
using the production allocation, verifies copied digests, and reports only byte
counts, never source paths or image contents.

The versioned startup checklist records `bounded-artifacts/rootfs-copy` before
digest/attestation. C-locale rsync operation/errno records distinguish capacity
(`ENOSPC`, `EDQUOT`), permissions (`EACCES`, `EPERM`), read-only destinations
(`EROFS`), source reads and destination writes; unrecognized exit 11 remains
`rsync-file-io`, not inferred exhaustion. Raw rsync stderr is never published.
Protected `startup.json` retains the closed checklist, including independent
`bounded-cleanup` results, within 64 KiB even without invocation evidence.
The regression harness keeps its proxy/startup logs outside the disposable
work directory; remaining work or recovery state still fails cleanup assertions
and is not blindly removed.

Attestation,
parsing, digest checks, and executable version probes use the sealed copies,
never mutable original paths. Invocation copies are verified again against the
attested digests before launch. Verification and execution use
only that snapshot, preventing caller-controlled path replacement between
checking and use. Rootfs snapshot, writable preparation, and run staging
preserve sparse ext4 holes so the trusted copies do not multiply the image's
logical size into host disk exhaustion. The local bundle
avoids a GitHub API lookup. `gh` may still need network access to initialize or
refresh Sigstore trust-root material unless that material is already cached or
provisioned on the runner. Missing, mutable, incorrectly owned, renamed, or
digest-mismatched artifacts fail closed.

During artifact construction, engine `--version` probes run through
`guest/cloud-hypervisor/verify-guest-engine.py`, not a bare privileged chroot.
Each probe has private PID, mount, network, IPC, and UTS namespaces, private mount
propagation, and a fresh read-only `nosuid,nodev,noexec` procfs so native runtimes
can resolve `/proc/self/exe` without exposing host processes. No host `/proc` or
`/dev` is bound into the verifier. The rootfs is read-only and `nosuid,nodev`;
temporary home (32 MiB), `/tmp` (64 MiB), minimal devices (64 KiB), and `/dev/shm`
(16 MiB) use disposable, inode-bounded tmpfs mounts. The host Python launcher
chroots before dropping to the guest's UID/GID 65534 with no supplementary groups,
empty capability sets, and `no_new_privs`, then executes only a fixed engine's
version command with a minimal environment and no inherited credentials or input.
Core dumps are disabled; file size, open files, and process count are limited.
A 30-second timeout escalates to SIGKILL after 5 seconds. Namespace init exit
kills descendants, and the synchronous `unshare` owner finishes before packaging
or cleanup; all mounts are namespace-local and disappear with the verifier.
The packaged `/proc` remains empty and guest boot mounts are unchanged.
These probes are not a full VM boot or a reproduction of a specific engine crash.

The Cloud Hypervisor-only `cloud-hypervisor-guest-base` image uses pinned Ubuntu
26.04/glibc, certificates, distribution Python (`/usr/bin/python3`), Node 26,
shell utilities, and common runtime libraries. The release builds it once,
then derives both the primary (build-tools sysroot, development tools and `gh`)
and shared enclave (pinned Copilot, agent build tools and both entrypoints)
images from its exact digest. ARC/DinD continues to use its existing
`build-tools` image. The guest supervisor is built once into the common base;
both flattened exports verify the same binary. No container image contains an invocation's credentials,
repository seed, or runtime caches.
The primary derivative retains its package manager and development libraries
for tooling compatibility; the enclave export removes package-manager launchers
and Python installer modules, as well as setuid bits and file capabilities.

The separately gated enclave executor uses one release-attested
`enclave-rootfs.ext4` for both script and agent VMs; this does not replace
`rootfs.ext4` for the primary agent. Script enclaves intentionally retain the
shared shell/toolbox. The closed enclave manifest schema version 2 records one `rootfs` identity and
two fixed `entrypoints` (script and agent), rather than repeating the filesystem
under each role. It binds the rootfs digest and size, source image, common base,
fixed uid/gid, `enclave-rootfs.sbom.spdx.json`, and
Cloud Hypervisor/kernel/supervisor compatibility. `sourceImage` is the pinned
registry manifest reference, `sourceImageDigest` identifies its linux/amd64
child registry manifest, and `sourceImageId` is the separate Docker image/config
ID; these digests must not be assumed equal.
The primary rootfs has its own `rootfs.sbom.spdx.json`. Both final-filesystem
SBOMs inventory the normalized export's files and bind the final ext4 SHA-256.
Primary runtime preflight snapshots any inventory declared by the attested
manifest and verifies its checksum and rootfs digest binding on every use,
including reuse of staged artifacts. Older pinned manifests without an
inventory descriptor remain supported.
These inventories complement, rather than replace, the OCI image SBOMs.
The rootfs and manifest each have an offline provenance bundle. Runtime network,
mounts, credentials, limits and cleanup remain role-specific.

Releases publish the shared image as `enclave-rootfs.ext4.gz` so images whose raw logical size exceeds GitHub's
per-asset limit can still be uploaded. The release job rejects any upload asset
of 2 GiB or larger before creating or updating the release.

`guest/cloud-hypervisor/setup-enclave-artifacts.sh` downloads that set for an exact
release tag and authenticates the manifest with
`gh attestation verify --deny-self-hosted-runners` before decompression. It
validates the release, compatibility, role metadata, and positive integer image
sizes, then decompresses the shared image in its private staging directory with disk
output capped at its attested size using Python 3's standard-library
streaming gzip reader (Python 3 is required on the setup host). Oversized,
truncated, or corrupt streams fail without installing a cache entry. Uncompressed
`.ext4` assets remain supported. The unchanged raw image still
undergo release-workflow attestation, size, digest, and SBOM binding checks
before the cache entry is atomically installed.
An existing cache entry is fully reverified before reuse; an invalid entry is a
terminal error and is never silently replaced. The script exports `AWF_CLOUD_HYPERVISOR_ENCLAVE_ROOTFS` for a shared layout
through `GITHUB_ENV`. Transitional `AWF_CLOUD_HYPERVISOR_ENCLAVE_SCRIPT_ROOTFS`
and `AWF_CLOUD_HYPERVISOR_ENCLAVE_AGENT_ROOTFS` aliases must, when present,
resolve to that same authenticated path; conflicting aliases fail closed.
Version 1 artifacts remain supported only for the exact running release pin:
the original split layout (without `guestBase`) keeps two distinct role paths
and no canonical shared path, while the version 1 shared layout (with
`guestBase`) may use the canonical path or the original matching role paths.
Version 2 requires the canonical path. Unknown schemas, incompatible
entrypoints, or missing attestations are rejected; no older-release fallback
is attempted.
The setup script can run before the package's compiled production verifier is
available. Its downloader, archive/decompression limits, cache checks, and
manifest authentication are bootstrap gates, not an alternative authorization
for VM execution. The CI shell host-preflight wrapper likewise checks runner
eligibility and locally built test artifacts before `npm ci` and compilation;
those fixture checks cannot authenticate a release manifest. After bootstrap,
production preflight independently parses the release-pinned manifests, verifies
attestations and selected artifact digests, and enforces host admission before
accepting an enclave invocation.
The enclave lifecycle admits the host before allocating bounded verification
storage; it then verifies common artifacts, reconciles owned recovery records,
verifies enclave artifacts, and opens the authenticated listener only after
the required checks complete. A failed startup keeps admission closed.
Shutdown releases verification storage only after backend cleanup and recovery evidence confirm
that no owned VM resources remain.
The host-side artifact preflight, one-shot VM backend, authenticated broker
dispatch, and per-run runtime wiring are implemented. Production execution
uses the trusted bounded-storage provider (#9394) on eligible hosts and remains
fail-closed when it is unavailable.
Live conformance must exercise the integrated boundary against the
[ADR 0002 supported-host real-KVM security matrix](adr/0002-cloud-hypervisor-enclave-executor.md#supported-host-real-kvm-validation)
as the separate live-VM acceptance step. Custom enclave image overrides remain
unsupported.

:::danger[Fail-closed verification]
Do not bypass artifact verification. A substituted VMM, kernel, rootfs,
supervisor, or filesystem daemon runs inside a trusted part of the boundary.
:::

### Attested custom primary rootfs

On GitHub-hosted Ubuntu x86_64 KVM runners, a strict workflow compiler can
select a separately built image for the **primary agent only**. Add these four
arguments to the normal Cloud Hypervisor preview invocation, keeping the
release manifest, bundle, tag, kernel, supervisor and host binaries:

```text
--cloud-hypervisor-custom-rootfs /var/lib/guest/integration.ext4
--cloud-hypervisor-custom-rootfs-sha256 <64-hex-digits>
--cloud-hypervisor-custom-rootfs-attestation-repo octo/images
--cloud-hypervisor-custom-rootfs-signer-workflow octo/images/.github/workflows/build.yml
```

Pin the raw image digest in reviewed source and the workflow lock, not from
a download in the job. Use a literal workflow filename in the named repository.
Emit the options together, never for threat detection. No generic agent
arguments, environment overrides or development bypass are needed. The custom
path takes precedence over `--cloud-hypervisor-rootfs`, which can be omitted.
AWF rejects incomplete policies, development pins or bypass, self-hosted
execution and enclaves. There is no Docker fallback.

Stage a regular file at an absolute path. The file and parent directories must
belong to root or the trusted operator, must not be symlinks, and must not be
group- or world-writable. AWF checks the protected snapshot against the pin
and runs `gh attestation verify` on that snapshot with `--repo`,
`--signer-workflow` and `--deny-self-hosted-runners`. Host `gh` must be version
2.102.0 or newer and needs access
to read the repository's attestations. The release rootfs SBOM does not apply.
AWF still verifies the release manifest and the four remaining artifacts.
Only after verification can `debugfs` and `e2fsck` process a per-run copy
derived from the snapshot; the VM boots that prepared copy.

Use an uncompressed, unpartitioned ext4 filesystem compatible with the
release kernel. Preserve `/usr/sbin` for AWF's injected `awf-supervisor`,
`/etc/hosts` for service aliases, `/etc/passwd`, `/home/awf` (UID/GID 1000),
`/bin/bash`, `/bin/sh`, `ip`, `curl`, and the workload's executables and
libraries. Startup probes require `nc` supporting `-v -z -w` and, when the
API proxy is enabled, `wget` supporting `-q -T -O`.
Leave space for injection and writes, including on the host under
`/run/awf-cloud-hypervisor`. Do not assume `/dev/fd` or a working guest DNS
resolver; use the configured HTTP(S) proxy for external destinations.

The workflow owner trusts the image builder to supply safe filesystem input
to host tools. Attestation proves provenance, not image safety. Treat guest
code, including guest root, as untrusted: host network policy, API credential
isolation and virtio-fs export permissions remain in force.

### Threat model and migration

The manifest prevents a caller from making a substituted artifact trusted by
supplying its matching hash. An attacker must instead compromise the protected
release workflow's GitHub OIDC identity or Sigstore verification chain. The
mechanism does not defend against compromise of the already trusted local
`gh` executable, host root, or the release workflow itself. AWF also rejects
validly attested manifests from older releases, preventing silent rollback
when the caller controls configuration.

For a release such as `v0.24.0`, download and extract
`cloud-hypervisor-test-x86_64.tar.gz`, then download:

- `cloud-hypervisor-test-x86_64.manifest.json`
- `cloud-hypervisor-test-x86_64.manifest.sigstore.jsonl`

Replace the five `--cloud-hypervisor-*-sha256` trust arguments with:

```text
--cloud-hypervisor-artifact-manifest /trusted/manifest.json
--cloud-hypervisor-artifact-manifest-bundle /trusted/manifest.sigstore.jsonl
--cloud-hypervisor-artifact-release-tag v0.24.0
```

Ephemeral same-run development artifacts can use
`--cloud-hypervisor-development-allow-unattested-artifacts` only together with
`AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS=1` and all five
legacy hashes. This conspicuous dual opt-in is preview-only and unsuitable for
release or production use.

### Iterating on host code with released guests

Script and agent enclave profiles explicitly default their supervisor listener
to vsock port 1024 and reject ports below 1024. The supervisor drops
`CAP_NET_BIND_SERVICE` before listening, so the primary VM's port 52 default
cannot be reused for enclaves. The same profile port drives guest boot arguments
and host readiness connections; the primary VM default is unchanged.

`runtime.json` includes `guestConnection` diagnostics: target vsock port,
attempt count, elapsed time, retry budget, final status and bounded last host
transport error/code. This is host-observed state, not guest syscall evidence.
Correlate it with the protected serial log to distinguish transport readiness
failures from guest supervisor startup failures. Branch builds can add these
host diagnostics without replacing the attested guest supervisor; distinguishing
the guest's individual `socket`, `bind` and `listen` syscalls requires a newly
attested supervisor with that instrumentation.

`src/cloud-hypervisor/artifact-compatibility.json` records the exact reviewed
guest artifact release supported by the source tree. This is distinct from the
host package version: main retains a stale package version because release
version bumps are tag-only. Both primary and enclave manifest preflight require
the operator's selected release and signed manifest to match this pin. There is
no environment override, and signature, hash, signer and guest protocol checks
remain mandatory. The release workflow updates the pin in its version-bump
commit so published binaries continue to select their own release artifacts.

For host CLI or broker changes, the branch smoke path builds the checked-out
source and can reuse the pinned, officially attested guest artifacts. Review the
compatibility pin when changing guest code or its protocol; source guest changes
are not tested by reusing an older guest. Do not relabel local artifacts or
disable verification. The separately release-gated live acceptance harness
retains its tag-only prerequisites. This development path does not dispatch
tests automatically or change those prerequisites.

### VMM confinement

AWF launches Cloud Hypervisor through `ip netns exec` and `setpriv` without a
shell. The process:

- runs as a random `awfvmm-<token>` system account allocated for that run,
  independently of `SUDO_UID` and `SUDO_GID`;
- has no home, login shell, or supplementary groups;
- receives temporary uid-specific ACLs for `/dev/kvm` and `/dev/net/tun`;
- owns only its run directory, staged VMM files and sockets, and TAP;
- sets `no_new_privs`;
- has empty inheritable, permitted, effective, bounding, and ambient capability
  sets;
- uses Cloud Hypervisor's seccomp filter;
- receives a minimal Landlock filesystem allowlist; and
- belongs to a cgroup v2 leaf with explicit memory, CPU, and PID limits.

API socket readiness alone is not treated as proof of confinement. Before
creating any VM or starting `virtiofsd`, AWF reads the VMM's host `/proc`
records and cgroup files as root. It verifies the PID twice using the kernel
start-time field and executable symlink to reject process-exit and PID-reuse
races. Credentials and capability sets are checked against the launcher's
current policy for every observed thread, and both the `vmm` worker and
`http-server` API thread must be in seccomp filter mode. The verifier also
compares network namespace inode links, requires exclusive membership in the
per-run cgroup, and checks the exact memory, CPU, and PID limits computed by the
cgroup policy.

Successful verification produces bounded structured evidence in
`confinement.json` alongside the other run diagnostics. The evidence records
the stable process identity, expected credentials and capabilities, relevant
seccomp thread IDs, namespace inode, and cgroup membership and limits; it does
not copy unbounded `/proc` content.

The private run directory is under
`/run/awf-cloud-hypervisor/<binary>/<runId>/`. Its per-run leaf is accessible
only to the dedicated VMM identity and root. Account allocation and deletion
are serialized by an owner-token lock that validates both PID and process start
time before reclaiming stale state, preventing PID reuse from stealing a live
lock. Cleanup validates the exact account uid/gid before deletion and revokes
only that run's ACL entries, so concurrent sibling runs remain untouched.

Cloud Hypervisor and NVX share the directory-lock protocol for accounts and
device ACLs. A sibling `<lock>.reaper` directory serializes reclamation,
admission, and release; stale state is renamed to a unique quarantine path and
deleted only after inode and full owner-token revalidation. `ENOENT` or `ESRCH`
while reading `/proc/<pid>/stat` indicates that a process is gone; permission,
I/O, and malformed-record errors stop reclamation. Reaper claims are never
stolen based on age, since a paused holder may resume. If a process is killed
while holding a claim, stop all users of that lock before manually removing
its orphaned `<lock>.reaper` directory. A failed quarantine verification
preserves the quarantine path reported in the error for inspection rather than
deleting it.

The guest command still uses the invoking workspace uid/gid. That guest
identity is carried separately through the supervisor protocol and is never
reused as the host VMM identity.

### virtiofsd confinement

Each confinement record retains the host parent and discovered worker PID,
process start time and executable independently of subsequent procfs reads.
The `phase` identifies which inspection failed, and completed parent evidence
is retained if worker inspection fails. Daemon logs also record the parent exit
code/signal, elapsed time since launch and whether cleanup had begun. These
diagnostics distinguish an early process disappearance from intentional teardown
without exposing process environment values or relaxing confinement checks.

AWF launches the pinned `virtiofsd` binary as root because its namespace
sandbox must create the export mount tree, unshare namespaces, and pivot its
worker root. Root launch is not treated as proof that the sandbox succeeded.
Before any virtio-fs socket is included in the Cloud Hypervisor VM
configuration, AWF verifies the live parent and worker through `/proc`:

- the parent PID still has its launch-time start value, trusted executable, and
  exact socket, export, sandbox, seccomp, and uid/gid translation arguments,
  with no `--xattr`, `--xattrmap`, `--posix-acl`, `--security-label`, or `-o`
  option;
- parent and worker UIDs/GIDs match the reviewed root namespace identity;
- every parent capability set is empty, while the worker effective and
  permitted masks equal the pinned minimal virtiofsd set, its inheritable and
  ambient sets are empty, and its host bounding set remains empty after
  entering the user namespace;
- the worker has `NoNewPrivs: 1` and seccomp filter mode `2`;
- the worker mount, PID, and network namespaces differ from the host;
- the worker root inode is the inode of the declared export, proving the
  namespace sandbox pivoted to the intended tree;
- parent and worker belong only to the run's bounded cgroup v2 leaf; and
- parent and worker environments contain only `PATH`, `HOME`, `LANG`, and
  `LC_ALL`, with no inherited provider credentials or other host variables.

Any mismatch terminates all partially started daemons and aborts startup before
`vm.create`. The observations are written with mode `0600` to
`virtiofs-<index>-confinement.json` in the private run directory and copied into
the diagnostic bundle as
`virtiofs-<index>-<tag>-confinement.json`. When verification itself rejects
startup, AWF preserves the failure record under
`<workDir>/diagnostics/cloud-hypervisor/startup-<runId>/` before partial-start
cleanup removes the private run directory. This verification follows the
proven post-launch model from `agent-microvm` v0.9.0 rather than relying only on
`--sandbox=namespace` and socket existence.

### Guest uid/gid squashing in exports

The guest supervisor runs as guest root, so a compromised agent that reaches
guest root must not be able to choose host file ownership inside writable
exports. Before v1.13, virtiofsd applied guest-requested owners verbatim and
performed guest-root operations as its own host-root identity, so guest root
could create host-root-owned files or `chown` files to any host uid/gid.

AWF therefore pins virtiofsd v1.13.3, built from the pinned upstream source
(crates.io `virtiofsd-1.13.3.crate`, digest-pinned, upstream commit
`bbf82173682a3e48083771a0a23331e5c23b4924`, `cargo build --release --locked`
with a pinned Rust toolchain; the manifest records the tag, commit, crate and
`Cargo.lock` digests, toolchain, and binary digest). Every export is launched
with:

```text
--translate-uid=squash-guest:0:<workspace uid>:4294967295
--translate-gid=squash-guest:0:<workspace gid>:4294967295
```

The workspace uid/gid is the same non-root identity AWF passes to the guest
agent. Every guest uid/gid used to create a file or assign an owner, including
0, maps to that single host identity, so guest-root creates land as the
workspace user and `chown` cannot forge host ownership; the runner user can
always modify or delete what the guest left behind. The host-to-guest
direction is not translated, so `stat` in the guest still shows real host ids.
AWF fails closed before launch if the workspace uid or gid is unresolved, 0,
or out of range, and the post-launch command-line verification rejects a
daemon whose live arguments lack either translation.

virtiofsd itself still runs as host root; translation is applied inside the
daemon and does not need a user namespace, `newuidmap`, or subuid ranges. The
reviewed sandbox assertions are unchanged against v1.13.3: with
`--inode-file-handles=never` the worker still holds exactly `CHOWN`,
`DAC_OVERRIDE`, `FOWNER`, `FSETID`, `SETGID`, `SETUID`, `MKNOD`, and `SETFCAP`
(`00000000880000db`) with an empty bounding set, `NoNewPrivs: 1`, and seccomp
filter mode `2`, while the parent holds no capabilities.

Translation does not cover extended attributes, and upstream documents it as
incompatible with `--posix-acl`. AWF never passes `--xattr`, `--xattrmap`,
`--posix-acl`, `--security-label`, or legacy `-o` options, so the guest cannot
set `security.*` or `trusted.*` xattrs such as file capabilities on host
files. Both the argument builder and the post-launch command-line check
enforce this invariant.

### Credential isolation

The API proxy is mandatory. Provider credentials remain in the host-side proxy
and are not copied into the guest environment. The guest receives only the
proxy endpoint and non-secret execution settings.

### Network egress

Before creating network resources, each run acquires an OS-held `flock` on the
root-owned `0700` directory `/run/awf-microvm-network/`. While holding that
lock, AWF atomically chooses an unused `/30` guest subnet, bridge-side source
address, and random resource token after checking durable reservations plus
live namespaces, interfaces, addresses, and routes in every named namespace.
It writes a mode `0600` reservation containing
the kernel boot ID, owner PID, process start time, and a unique lease ID before
releasing the lock. The kernel releases the allocation lock automatically if
the allocator exits, so there is no stale lock file ownership protocol or
TOCTOU cleanup window.

Each reservation produces length-bounded resource names:

- namespace: `awfvm-<token>`
- host veth: `vmh<token>`
- namespace veth: `vmn<token>`
- TAP device: `vmt<token>`

Allocation is intentionally not deterministic: diagnostics record the selected
token, subnet, and reservation path in `network-plan.json`. This keeps incident
diagnostics reproducible without making concurrency depend on a hash collision
not occurring.

Cleanup removes only resources named by that run and deletes the reservation
only when its lease and process identity still match the durable record.
Per-run `DOCKER-USER` rules carry the reservation token in an iptables comment,
so one concurrent run cannot delete another run's otherwise-identical bridge
rule. A dead owner's reservation is reclaimed only after its boot/PID/start-time
identity is stale and none of its namespace, interfaces, or subnet routes
remain live.

The namespace connects the guest TAP to AWF's host-side infrastructure.
nftables permits only the required paths to Squid and the API proxy and denies
direct internet, arbitrary TCP, direct DNS, and instance metadata access.
Guest proxy environment variables improve client compatibility, but the
namespace policy is the enforcement boundary.

### Untrusted guest output

Guest stdout and stderr cross a host-side presentation boundary before AWF writes
them to the runner log. A streaming byte filter neutralizes lines that begin,
after optional runner-recognized leading whitespace, with GitHub Actions workflow-command
syntax such as `::set-output::`, `::add-mask::`, or `::stop-commands::`. The
filter operates across VSOCK frame boundaries, preserves non-command and
non-UTF-8 bytes, and retains only constant-size command candidates rather than
complete lines. It also neutralizes the runner's legacy `##[...]` command form
wherever it appears in a line. Output writes continue to honor stream
backpressure.

AWF intentionally has no workflow-command allowlist for guest output. Unlike a
trusted host helper, the guest cannot prove that an informational annotation
such as `::error::` came from a trusted producer, so allowing any command name
would preserve an unnecessary runner-control channel.

Filtering applies only to the live runner-facing stdout and stderr streams.
Internal readiness probes retain their original bytes and semantics. Before
filtering, AWF also captures the exact raw guest streams in bounded 1 MiB tails.
Diagnostic collection writes these private files with mode `0600`:

- `guest-stdout.raw.log`
- `guest-stderr.raw.log`

They are stored alongside the other Cloud Hypervisor diagnostics under the
configured audit directory, or under the work-directory diagnostics path when
no audit directory is configured. This preserves forensic evidence without
allowing raw guest bytes to reach the GitHub Actions command parser.
The diagnostic directory remains private (`0700`), and all generated diagnostic
files remain `0600`. Both are owned by the invoking non-root host identity
(including when AWF runs through `sudo`), so post-run runner-side redaction can
read and remove audit sources without granting group or world access. Artifact
cleanup preserves these private modes instead of applying the public-log
permission repair to the Cloud Hypervisor diagnostic subtree.

## Guest and workspace

The guest boots a pinned PCI-capable Linux kernel and deterministic BusyBox
rootfs. AWF injects the binary built from `guest/microvm-supervisor/` into the
per-run rootfs.

The workspace is a live read-write virtio-fs export mounted at `/workspace`.
The default `workspace-only` mount policy does not infer tool-cache exposure
from the host environment. Narrow gh-aw runtime directories
(`RUNNER_TEMP/gh-aw` and `/tmp/gh-aw`) remain eligible when present, and every
validated export uses a separate sandboxed `virtiofsd` process.
The workspace path is never exposed directly to the VMM process through its
Landlock rules.

Use `--cloud-hypervisor-mount-policy workspace-and-tool-cache` (or
`cloudHypervisor.mountPolicy: workspace-and-tool-cache`) only when the guest
must execute runner-installed tools. This explicit opt-in selects
`RUNNER_TOOL_CACHE`, falling back to `AGENT_TOOLSDIRECTORY`, requires the path
to be an existing real directory, and exports the entire selected directory.
AWF recursively stages and verifies that export read-only in a private host VFS
mount tree before launching virtiofsd, including any carried-in submounts;
guest mount flags alone are never treated as enforcement. The canonical cache
source must not equal, contain, or be contained by any writable export source,
so a second guest path cannot alias the cache with write access.

AWF removes `RUNNER_TOOL_CACHE`, `AGENT_TOOLSDIRECTORY`, and `RUNNER_TEMP` from
the inherited guest environment, then adds back only values backed by mounted
exports. It never scans a cache to decide whether exposure is safe.

:::caution[Preview migration]
Earlier preview builds automatically exported a present runner tool cache.
The secure default is now `workspace-only`. gh-aw-generated commands that scan
`RUNNER_TOOL_CACHE` must add
`--cloud-hypervisor-mount-policy workspace-and-tool-cache`; commands that do
not need cached runner tools require no migration.
:::

Temporary microVM workspace data lives under:

```text
<workDir>/microvm-images/<runId>/
```

With `--keep-containers`, AWF preserves this directory, the network namespace,
and runtime diagnostics for investigation.

### Write-policy planning

[`src/cloud-hypervisor/filesystem-write-policy.ts`](../src/cloud-hypervisor/filesystem-write-policy.ts)
plans how a `filesystem.allowWrite` allowlist would narrow validated exports. It
maps each guest path to the canonical host path beneath the deepest matching
export, rejects `..`, missing paths, and symlink escapes, and classifies every
export as unrestricted, read-only, fully writable, or selectively writable.

Read-only enforcement is a host-side property. Each plan entry therefore carries
two modes: `hostRootMode`, the mode the host backing tree root is staged with —
the read-only bind that `virtiofsd.ts` already builds for read-only exports —
and `guestMountMode`, the flags of the guest virtio-fs mount. A selectively
writable export reports `hostRootMode: 'ro'` with `guestMountMode: 'rw'`:
mounting a composite tree read-only in the guest would also block its writable
nodes, because virtio-fs submounts are attached through `d_automount` and
`finish_automount()` calls
`do_add_mount(..., path->mnt->mnt_flags | MNT_SHRINKABLE)`, so an announced
submount inherits `MNT_READONLY` from its parent mount. The host VFS, not the
guest mount flag, denies writes outside the overlays.

Overlay paths are absolute but canonical in different senses: `guestPath` is
lexically normalized, while `hostPath` is realpath-canonical and verified not to
escape the export source.

The planner only removes write access: it never widens a read-only export and
never introduces a host path that an existing read-write export does not
already cover. It is pure policy planning; the host side of that boundary — how
a `hostRootMode: 'ro'` root with writable overlays is actually staged and
enforced — is described in
[Host mount-tree enforcement](#host-mount-tree-enforcement) below, and
[Runtime integration](#runtime-integration) describes how the two are joined.

## Host mount-tree enforcement

Cloud Hypervisor v53 and virtiofsd v1.13 expose no per-path read-only option, so
a mixed read-only/read-write export cannot be described to the guest, and a
guest-side read-only mount is not a security boundary. The only trustworthy
boundary is the host VFS.

This is the host-side counterpart to
[Write-policy planning](#write-policy-planning): the planner decides which
paths stay writable, and this layer stages a host mount tree that enforces it.

`VirtiofsdManager.start()` therefore accepts an optional, strongly typed
enforcement input:

```ts
interface VirtiofsdWritableOverlay {
  readonly source: string;      // canonical host path inside the export source
  readonly destination: string; // canonical host path inside the export source
  readonly kind: 'file' | 'directory';
}

interface VirtiofsdExportMountPlan {
  readonly tag: string;         // export tag the plan applies to
  readonly writableOverlays: readonly VirtiofsdWritableOverlay[];
}

interface VirtiofsdMountEnforcement {
  readonly plans: readonly VirtiofsdExportMountPlan[];
}
```

When the input is omitted, or no plan applies to an export tag, that export is
staged exactly as before, which is what makes partial enforcement possible. A
plan naming an export tag that does not exist is rejected outright: silently
dropping it would leave that export unrestricted read-write, so a renamed or
mistyped tag has to fail rather than downgrade. When a plan matches, the export
is served from a private staged mount tree under the per-run virtiofsd share
directory:

1. `mount --rbind <export source> <staged root>` — recursive bind, so nested
   host mounts are carried into the tree instead of being silently skipped.
2. `mount --make-rprivate <staged root>` — private propagation before anything
   writable exists, so neither the read-only attributes nor the later overlays
   can leak back into the host or the export's peer group.
3. Every mount in the staged tree is enumerated from `/proc/self/mountinfo` and
   remounted read-only one at a time, deepest-first, with
   `mount -o remount,bind,ro,nosuid,nodev <mount point>`. This happens before
   any overlay exists.
4. Each writable overlay is bound back in, shallowest first, with
   `mount --bind <source> <staged destination>` followed by
   `mount -o remount,bind,rw,nosuid,nodev <staged destination>`. Overlay binds
   are deliberately non-recursive, so a writable directory never exposes the
   submounts nested inside it, and the explicit remount sets the flags instead
   of inheriting whatever the source mount carried.

virtiofsd receives `--announce-submounts` for staged trees so the guest observes
each writable child bind as its own submount, and keeps its namespace sandbox,
`--seccomp=kill`, `--inode-file-handles=never`, and caching policy unchanged.
The guest mount itself stays read-write for a staged export; the host mount
flags are the enforcement boundary.

### Fail-closed behaviour

- libmount's `ro=recursive` option argument is deliberately **not** used.
  On util-linux 2.39.3 — the version on GitHub-hosted Ubuntu 24.04 runners —
  both `mount -o rbind,ro=recursive` and
  `mount -o remount,bind,ro=recursive` exit 0 while leaving carried-in submounts
  read-write, which would be a silent security failure. The per-mount remount
  loop was verified to work on the same host. A preflight check still requires
  util-linux >= 2.23 for `--make-rprivate`, so a non-util-linux `mount` fails
  with a clear error.
- After staging, and again after the overlays are applied, AWF parses
  `/proc/self/mountinfo` and requires that the staged root exists, that every
  mount under it is `ro` except the requested overlay destinations, that every
  mount carries `nosuid` and `nodev`, and that no mount in the tree carries a
  propagation peer (`shared:`, `master:`, or `propagate_from:`) — a slave mount
  would still receive mount events from its master.
  The mount tool's exit code is never the only evidence that enforcement
  succeeded — this verification is what caught the `ro=recursive` behaviour
  above.
- Overlay sources must be canonical (`realpath` equality), must resolve inside
  the export source, must not be symbolic links, and must match the declared
  kind. Overlay destinations must already exist, may not overlap each other, and
  an originally read-only export may not receive overlays at all.
- Overlay destinations are canonicalized before the bind and must satisfy
  `realpath` equality and containment under the staged root. `lstat` alone is
  not enough: it only reveals a symlink in the final component, while the kernel
  resolves every intermediate component when it binds. A `tools -> /etc` symlink
  carried in from the export would let destination `tools/sudoers` lstat as an
  ordinary file and then bind over the host's `/etc/sudoers`. The staged root is
  itself required to be canonical so that comparison is meaningful.
- The staged root must be disjoint from the export source, so the recursive bind
  can never nest the staged tree inside itself.

### Ordering and cleanup

Teardown reverses setup: writable children are unmounted deepest-first, then the
staged root is unmounted recursively (`umount -R`, because a recursive bind root
can carry submounts) and its staging directory is removed. A failed unmount
stays pending so a later `stop()` retries it. If staging fails part-way, the
partial tree is rolled back and the original failure is preserved; when rollback
itself fails, the residual tree is retained and retried during `stop()`.

### Residual limitation

Overlay destinations are canonicalized and validated inside the staged tree,
which is already recursively read-only and privately propagated, so they cannot
be swapped between validation and the bind. Overlay *sources* live in the
original, still-writable export, so a process that can already write to the
export could in principle replace a source path between validation and the bind. Sources are
re-validated immediately before each bind, and both the planner and this layer
require containment inside the export, but this residual setup-time TOCTOU window
cannot be closed without fd-based mount APIs that the current tooling does not
expose.

## Runtime integration

[`src/cloud-hypervisor/filesystem-write-enforcement.ts`](../src/cloud-hypervisor/filesystem-write-enforcement.ts)
is the only place where the planner and the host mount tree meet. The Cloud
Hypervisor runtime backend resolves and validates its exports, then plans the
policy in a dedicated `filesystem-write-policy` startup stage *before* the boot
loop, so an invalid allowlist aborts the run before virtiofsd or the guest is
ever launched, and before any retry can re-attempt it. The resulting
`VirtiofsdMountEnforcement` is threaded through `createManager()` into
`CloudHypervisorManager`, which forwards it to `VirtiofsdManager.start()`.

No `internalTags` are passed to the planner. Cloud Hypervisor has no analogue of
the Docker runtime's always-writable agent-log and session-state binds: every
export it publishes is host-visible workspace or runner state, and marking one
internal — `tmp-gh-aw` in particular — would defeat the narrowing that a policy
such as `allowWrite: ["/tmp/gh-aw/agent"]` exists to express.

The translation is total; there is no fallback path:

| Planner disposition | Guest mount mode | Host staged root | Mount plan passed to virtiofsd |
| --- | --- | --- | --- |
| policy absent (`undefined`) | unchanged | unchanged | none — `start()` receives no enforcement argument at all, so behaviour is byte-identical to a run without a policy |
| unrestricted / fully writable (`hostRootMode: 'rw'`) | `rw` | unchanged | none |
| fully read-only (`hostRootMode: 'ro'`, no overlays) | `ro` | `ro` | plan with zero overlays |
| selectively writable (`hostRootMode: 'ro'`, overlays) | `rw` | `ro` | plan with one overlay per allowed path |

A read-only export with zero overlays still gets a plan rather than falling back
to the legacy single `mount --bind` plus `remount,ro`. The staged tree is the
only variant that recursively remounts carried-in submounts read-only and
verifies the result against `/proc/self/mountinfo`, so a policy-narrowed export
is always served by the stronger path.

Because the host tree is the boundary, a selectively writable export is never
mounted read-only guest-side. The guest mode is derived from the plan, so
`validateCloudHypervisorExports()` accepts a read-only `workspace` export only
when a mount plan for the `workspace` tag actually exists; a read-only workspace
that nothing enforces is still rejected. Unknown plan tags remain fail-closed
via `assertPlansMatchExports()`, and the planner's own validation is not
duplicated here.

One consequence is worth stating plainly: the guest `HOME` is
`/workspace/.awf-home`, inside the workspace export. A policy that narrows
`/workspace` — including an empty `allowWrite: []` — makes the agent's home
directory read-only. That is the policy working as specified, not an oversight;
add the home path to `allowWrite` if the workload needs it.

Doing so has a prerequisite. The workspace export is backed by the host
workspace directory itself (`$GITHUB_WORKSPACE`, falling back to the current
working directory), and nothing in the Cloud Hypervisor path creates
`.awf-home` on the host before planning. That is harmless without a policy,
because the export is writable and the directory is simply created at runtime.
Under a narrowing policy the export root is staged read-only, so it can no
longer be created at runtime — and the planner only accepts paths that already
exist, so naming it in `allowWrite` fails too, with a single-line error:

```text
filesystem.allowWrite path is not an existing path within a writable
Cloud Hypervisor export: /workspace/.awf-home
```

AWF deliberately does not auto-create or exempt the guest home: doing either
would either widen the boundary implicitly or reintroduce an always-writable
internal mount, both of which contradict the narrowing semantics above. Create
the host directory before AWF starts, then list the guest path:

```bash
mkdir -p "$GITHUB_WORKSPACE/.awf-home"
```

```yaml
filesystem:
  allowWrite:
    - /workspace/.awf-home
```

That yields a `selective` workspace plan — host root staged `ro`, guest mount
`rw`, one directory overlay at `.awf-home` — leaving the rest of the workspace
read-only.

## Limitations

The preview rejects configurations that weaken or conflict with its boundary,
including:

- self-hosted runners outside the primary self-hosted profile, non-Ubuntu,
  non-x86_64, or non-KVM hosts;
- remote Docker daemons;
- TTY mode;
- Docker-in-Docker agent execution;
- topology peers;
- unsupported host mounts; and
- enclave combinations not supported by the external runtime contract.

In the default profile, if runner eligibility or runtime preflight detects an unsupported host capability,
such as an ineligible runner, missing KVM access, or unsupported host policy, AWF
warns and falls back to the standard Docker backend. It does not fall back to
gVisor or sbx. Invalid Cloud Hypervisor configuration and artifact trust,
integrity, digest, or version failures remain fatal. On the self-hosted
profile, whether detected automatically or required with
`--cloud-hypervisor-self-hosted`, host eligibility and capability failures
also remain fatal.

## Part 14 — CI workflow

`.github/workflows/test-cloud-hypervisor.yml` provides deterministic build and
live-KVM jobs.

The build job:

1. builds the pinned Cloud Hypervisor binary, Linux kernel, primary-agent
   rootfs, shared guest supervisor, `virtiofsd`, and distinct hardened script
   and agent enclave rootfs images;
2. verifies source and output digests;
3. generates role-specific enclave SBOMs and attests the primary archive, each
   enclave rootfs, and both manifests; and
4. uploads the `cloud-hypervisor-test-x86_64` workflow artifact.

The live job runs only when explicitly enabled by workflow dispatch or the
`cloud-hypervisor-kvm` pull-request label. It executes
`scripts/ci/cloud-hypervisor-live-smoke.sh`, which validates:

- allowed HTTPS and blocked domains;
- direct-egress, arbitrary-TCP, DNS, and metadata denial;
- API proxy reachability and secret non-disclosure;
- workspace persistence;
- `filesystem.allowWrite` enforcement — an allowed directory and file write
  persisting to the host, sibling/parent/create/truncate/rename/delete denial
  outside the allowlist, an empty allowlist narrowing the whole workspace, and
  a fail-closed abort on an allowlist entry that matches no export path;
- exit-code, timeout, and cancellation behavior;
- device assumptions;
- partial-start and normal cleanup;
- preserved-state behavior; and
- uid, capabilities, `no_new_privs`, seccomp, cgroup, Landlock, and VM-device
  security assertions.

After each case, the suite checks for leaked `awfvm-*` namespaces,
`vmh*`/`vmn*`/`vmt*` interfaces, cgroups, and Cloud Hypervisor processes.

### Provider-free selected-harness acceptance

The same explicitly gated KVM job separately runs
`scripts/ci/cloud-hypervisor-harness-observation.cjs` against its same-run pinned
guest artifacts. It starts the compiled CLI, real host infrastructure and primary
guest for each case. Test-owned Copilot, Claude and Codex executables live only in
that case's workspace; neither a host-installed harness nor provider inference is
used. The test preload observes (without replacing) the manager execution channel
and temporarily supplies test-owned requirements to the ready-runtime validator.
It does not change bundled catalogue constraints, feed admission or production
configuration.

The cases check canonical sanitized reports and publication before command entry,
matching UID/GID, environment, PATH, cwd and `/bin/sh -lc` request semantics,
absolute and relative guest executable selection, matching-floor admission,
incompatible/unverified rejection before command entry, and explicitly
**unconstrained**, not verified-compatible, legacy admission. Missing, malformed,
failed, oversized, exactly-4096-byte, 4097-byte, timed-out and cancelled guest
probes exercise the existing 10-second/4096-byte producer bounds. Normal and
blocked runs require residue-free cleanup; cancellation rendezvous requires the
fixture's actual guest probe marker before sending SIGTERM. The earlier smoke
step retains its independent partial-start rollback coverage.

A separate test process inside the running API sidecar reads its real report
mount. It exercises the real eligibility store, request pin and routing controller
with test-owned requirements, deterministic catalogue/planner/classifier responses
and no provider calls. Changed run/harness bindings cannot qualify a new consumer;
existing request/routing pins retain their original decisions. This is consumer
fixture coverage with a guest-produced report, not live inference or a full
production routing conversation.

Only sanitized JSON is uploaded as `cloud-hypervisor-harness-observation-live`: exact checkout
SHA, runner image/kernel, Node/Docker versions, infrastructure image IDs, guest
artifact digests/source metadata, per-case probe/command evidence and cleanup
outcomes. Probe metadata, stderr and the credential sentinel must not occur in
command output or audit/proxy logs. Failures retain bounded phase information,
not raw exceptions or logs. Portable fixture/parser/consumer and mocked-manager
results are uploaded separately as `cloud-hypervisor-harness-deterministic`.
Portable preload lifecycle regressions also run the compiled observation,
applicable-floor validator and report publication through real proxy consumers.
They simulate the guest probe, Docker transport and root-owned file metadata:
expected incompatible/unverified failures must retain consumer and blocked-case
evidence before rethrowing the original error; unexpected failures still fail.
These regressions do not establish guest or mounted-sidecar acceptance.

**Acceptance remains open in [#11091](https://github.com/github/gh-aw-firewall/issues/11091)
until an eligible KVM run of this new step passes and its exact revision/evidence
is reviewed.** Portable tests, an unrelated earlier Cloud Hypervisor smoke run,
an artifact build or a skipped live job do not establish this path. macOS/arm64
without `/dev/kvm` cannot produce guest evidence; the driver refuses unsupported
hosts rather than substituting a host version or relaxing preflight. The workflow
retains its reviewed label/dispatch and artifact/host gates; adding these tests
does not authorize an agent to dispatch a live run. Enclaves, NVX, Docker/ARC-DinD
live acceptance and sbx are outside this test slice.

The `cloud-hypervisor-kvm` label is **not** an inference opt-in: at this revision
its only workflow reference is the primary integration job above. That job also
runs the broader provider-free shell/network/security smoke with a fake OpenAI
credential sentinel; it is not restricted to the new harness fixtures alone.
The build requires the existing GitHub Actions OIDC/provenance and artifact
permissions, so "provider-free" does not mean "no CI credentials or network".
The credential-bearing enclave live job is dispatch-only. Agentic Copilot,
Claude, Codex, build and Playwright workflows use separate exact event labels
(`ready-for-aw` or `test-cloud-hypervisor-*`), not this label. Isolation tests
check the complete activation-gate shapes, not just label-name absence.
No current `workflow_run` completion watcher includes either primary integration
or enclave conformance workflow; the isolation regression also rejects a new
broad completion wildcard that would require downstream inference review.

Before any authorized run, pin and recheck the reviewed head, its current labels
and workflow gates. Other opt-ins already present on a PR can independently
activate their own jobs on a label event or subsequent synchronize event;
`cloud-hypervisor-kvm` grants no authorization for those jobs. Keep unrelated
inference labels absent. Required execution prerequisites remain a same-commit
artifact build with the existing signer/digest validation, an eligible
GitHub-hosted Ubuntu x86_64 runner with accessible KVM and cgroup v2, Docker and
the production host preflight. Neither label application nor dispatch is
performed by the portable tests.
### Selected-harness fixture acceptance

The same opt-in live-KVM job also runs
`scripts/ci/cloud-hypervisor-harness-live.cjs` against the compiled primary
backend and real guest manager. Copilot, Claude and Codex are deterministic
fixture executables, not provider inference. The guest probe must precede command
entry and use the command's UID/GID, environment, login-shell startup and
`/workspace` cwd. Guest boot identity distinguishes this evidence from host
execution. The fixture tests sanitized versions, unavailable probes, the
10-second/4096-byte limits, admission blocking, cancellation and scoped cleanup.

Test-owned requirements exercise matching, incompatible and unverified admission;
they never modify the bundled catalogue. Unconstrained legacy admission is not
verified compatibility. Feed harness constraints remain rejected as
`catalogue_harness_unsupported`. Primary observations cannot qualify an enclave.
The real sidecar report reader and immutable request/routing consumers are tested
without changing an in-flight decision when the report is replaced.

From a clean checkout on a supported GitHub-hosted Ubuntu x86_64/KVM runner,
after building the CLI and the production Squid/API-proxy images as in the
workflow, run:

```bash
sudo env "PATH=$PATH" \
  "GITHUB_ACTIONS=$GITHUB_ACTIONS" \
  "RUNNER_ENVIRONMENT=$RUNNER_ENVIRONMENT" "ImageOS=$ImageOS" \
  "AWF_LIVE_COMMIT=$(git rev-parse HEAD)" \
  "AWF_LIVE_ARTIFACTS=$PWD/artifacts/cloud-hypervisor-harness-live" \
  timeout --signal=TERM --kill-after=30s 1100s \
  node scripts/ci/cloud-hypervisor-harness-live.cjs /absolute/path/to/guest-artifacts
```

The API-proxy consumer image must carry
`org.opencontainers.image.revision=$(git rev-parse HEAD)`. Guest artifact
checksums and production host/artifact preflight remain required; the primary
development-artifact bypass is explicit and is not release attestation.

Keep the `cloud-hypervisor-harness-live` JSON artifact (exact tested revision,
environment, artifact digests, observations and case outcomes) separate from
`cloud-hypervisor-harness-deterministic` Jest results. Missing KVM, artifacts,
runner capabilities, a skipped job or absent evidence is a **blocker**, never a
pass. A green build-only workflow is not live selected-harness acceptance.
Issue [#11091](https://github.com/github/gh-aw-firewall/issues/11091) must remain
open until the exact reviewed revision has passing live evidence. This does not
establish NVX, Docker/ARC-DinD or enclave acceptance, or close the broader phases.

#### Implementation validation status (not live acceptance)

The implementation session on GitHub-hosted Ubuntu 24 x86_64, Linux
`7.0.0-1017-azure`, Node `22.23.4` had KVM access and passed unchanged production
host/artifact preflight. Primary artifact inputs came from workflow run
`41734616574`, manifest source `99b9bd90575ee6194a66cf793b3e9b25f7a284d8`
(not the workflow head `2ac37e5006440059617f1d1976d6e1d0976078f0`); the downloaded
archive matched GitHub's SHA-256
`a20bdec0193b251eb7e719d5441008d8e93a7354c96983148dbc494037b0ff4b`,
and its primary checksum set verified.

**Live acceptance is blocked:** building the checkout's API-proxy image failed
in the existing `install-system-trust.sh` because the sandbox's mounted
`/etc/ssl/certs/ca-certificates.crt` could not be deleted (`Resource busy`).
The clean-revision attempt at
`450b755facef7b6826928249be797a7a62769156` exited 1 with `status: blocked`,
`code: consumer-image-missing`, `passed: false` and an empty case list. Its
separate `environment.json` records that revision, environment and artifact
hashes. No guest observation-to-command case has passed in this session.

Targeted deterministic tests, consumer tests and bundle checks passed; these
do not replace the missing guest evidence. Use the
opt-in KVM job above on an ordinary supported runner without bypassing trust
checks or relabelling an unrelated image.

### Enclave conformance evidence and remaining live gate

`.github/workflows/test-cloud-hypervisor-enclaves.yml` separates deterministic
enclave contract tests from privileged host probes. Ordinary PR CI exercises the
real broker handler, authenticated Unix host protocol v2, schema validation,
information ledger, settlement, and lifecycle using a **mock VM manager**. It
tests both static roles, invalid/oversized/non-UTF-8 output, storage rejection,
partial startup, guest failure, simulated OOM/timeout, cancellation, recovery
without replay, and cleanup-before-settlement. Audit calls and the actual host
journal are checked for raw-output/error sentinels. Artifact tests verify the
release signer/repository arguments for the manifest and both role rootfs
subjects; fixture attestations are not evidence of a real release signature.

Privileged probes require either dispatch with `run_host_probes: true` (default
false) or the `cloud-hypervisor-enclave-conformance` PR label. The job requires
the production GitHub-hosted Ubuntu x86_64 eligibility check, opening the KVM
character device as the privileged orchestrator, and a writable cgroup v2
hierarchy. A missing prerequisite after opt-in fails the job; it does not skip,
fall back to Docker, grant the runner user KVM access, or relax limits.

These probes exercise the real role-sized host tmpfs stores (script 1 GiB,
agent 512 MiB), independent 4 GiB snapshot/preparation/run-state stores,
aggregate sparse/concurrent ENOSPC across writable exports, memory-cgroup accounting,
busy-unmount failure, and invocation isolation. They check executable/read-only
artifact views, `noexec` state, and dead-owner recovery that refuses a replaced
mount and preserves no-replay tombstones. They also send real TCP packets
through the agent nftables boundary and execute the supervisor's guest-limit
probe in a private host mount namespace. They **do not boot an enclave VM**,
exercise the broker in a VM, or establish preview readiness. No repository is
staged and no raw guest/seed logs are uploaded; only synthetic test evidence is
printed. The existing primary-agent KVM smoke is not enclave conformance and
its development artifact bypass must not be reused for enclaves.

Full issue [#9395](https://github.com/github/gh-aw-firewall/issues/9395) acceptance
remains a separate live-VM gate after implementation PRs
[#9397](https://github.com/github/gh-aw-firewall/pull/9397) and
[#9398](https://github.com/github/gh-aw-firewall/pull/9398) merged:

| Required boundary | Current implementation evidence |
| --- | --- |
| Production storage admission | `prepareEnclaves()` supplies the trusted production provider on eligible GitHub-hosted Ubuntu x86_64 KVM/cgroup-v2 hosts. Unsupported hosts retain the existing admission error before seeds, runtime probes, listener, or VM creation. |
| Aggregate writable invocation storage | One invocation-owned tmpfs superblock enforces script 1 GiB or agent 512 MiB across writable exports, requests, and handoff state. Sparse and concurrent writes share the kernel allocation ceiling, which remains enforced until successful close. |
| Snapshot allocation and executable artifacts | Invocation-local executable artifact staging uses a separate, bounded 4 GiB host-only tmpfs and is sealed read-only. It cannot be used as a writable export. Release attestation, digest verification, and launch confinement remain mandatory. |
| Host image preparation and VM state | Trusted dependency hooks derive rootfs preparation and final staged disk/run paths within independent 4 GiB invocation-owned tmpfs stores. All three image copies can coexist without consuming writable-export capacity; no unbounded runner-filesystem copies are used for enclaves. |
| Recovery ownership | Durable journals capture invocation-owned mount/device/inode identities. Recovery reaps VM resources first and refuses changed identities or uncommitted mount intents; it never replays work or uses a global bind mount. |

An empty provider, a free-space check, an export-only tmpfs, or a mock manager
does not meet this contract. The gated privileged storage probes exercise the
production domains, including a fully allocated 1.5 GiB ext4 image through real
snapshot, preparation (`debugfs`/`e2fsck`), and final VMM staging alongside
independent exhaustion of each host store and aggregate writable exports. They do not
establish live VM acceptance.

The integrated privileged storage suite must pass on an eligible Linux runner.
Until that gated job runs successfully, deterministic coverage is not a
substitute for those probes.

The separately opted-in `live-kvm` job now provides a real broker-to-VM
acceptance path. It requires the package-matched GitHub release's signed Cloud
Hypervisor manifest/bundle and signed script/agent rootfs manifest, then uses
the production artifact preflight and storage provider. It invokes both static
executor tools through the public `/mcp/awf-enclave` HTTP route and requires
canonical bounded results. The script guest reports and the harness checks
UID/GID, seed read-only enforcement, no NIC/direct egress, privilege and
capability drop, `no_new_privs`, and the configured process/file/open-file
limits. Synthetic guest stdout/stderr sentinels are checked against AWF,
gateway, broker, audit, proxy, and host-executor journal diagnostics. Diagnostic
files are opened without following symlinks, checked and read through the same
descriptor, and read within a hard bound even if they grow during inspection.
Supported releases authorize the automatic `workflow_dispatch` handoff with
`run_live_kvm: true` for this gate, distinct from host-only probes. No human
dispatch is required after a successful supported release. The job is not
enabled on pull-request events or by PR labels, so untrusted pull-request code
cannot receive the Copilot credential. Ad hoc diagnosis or recovery dispatches
require separate authorization.

The job is not evidence of passing live acceptance until it runs successfully
on the eligible GitHub-hosted Ubuntu x86_64 KVM/cgroup-v2 runner.
`main`'s package version `0.23.1` is intentional: the release workflow bumps
package/lock versions in a tag-only commit rather than updating protected
`main`. Published `v0.28.31` has package version `0.28.31`, but predates the
live acceptance follow-up. Acceptance must check out a future published tag
containing the reviewed implementation, build that tag's package, and use only
its artifacts. The release gate fails before the Copilot secret is introduced
on `main`, PR branches, or tags missing the pinned acceptance commit. It must
not use newer artifacts for older packages, local build artifacts, or an
unattested-artifact switch. The supported release pipeline must publish the
package-matched Cloud Hypervisor archive, manifest and Sigstore bundle, plus
the enclave rootfs manifest/bundle, role rootfs images, SBOMs, and provenance
bundles. Both manifests must name the checked-out release commit.

The live harness checks the agent guest UID/GID, capability and privilege
drop, `no_new_privs`, process/file/open-file limits, the permitted API-proxy
peer and port, and denial of other proxy ports, peers, GitHub MCP, and public
egress.
Both script (1 GiB) and agent (512 MiB) guests must produce actual guest-visible
aggregate `ENOSPC` within a write bound no larger than their configured role
ceiling; the probe removes its files before returning a canonical result. A
storage probe immediately reads its result through both `/output/out` and
`/awf/out`, compares each bounded read with the expected JSON, and verifies that
the compatibility symlink names `/output/out` and both paths identify the same
file. The agent wrapper independently checks the link, file identity and bounded
contents through both paths before and after engine execution. Public evidence
retains only boolean comparisons, size-state buckets and precise failed
operations/errno, never contents, link-target text, hashes or inode/device numbers.
These observations do not replace the required result channel or change result
acceptance; Docker's direct file mount at `/awf/out` is not required to be a
symlink. A
guest memory-pressure probe requires an increased guest `oom_kill` counter and
the memory-consuming child to exit by `SIGKILL`. The harness also requires
canonical guest-failure and timeout responses. Timeout and cancellation must
each create a new owner-matched resource record and reach a guest-written
marker; after cleanup, both terminal and settled host-journal records must
confirm the specific `timeout` or `cancelled` outcome. A canonical error alone
is insufficient. The harness aborts a public request only
after its guest has reached the marker, waits for resource cleanup, and kills an
identified VMM plus the AWF host process to verify that restart cleans the
exact pending journal identity without replaying a successful result.

The trusted host owns deadline interruption and the durable timeout outcome.
After admission, the broker observes its local deadline without sending an
ordinary cancellation that could win the host's timer race. It continues bounded
status polling for at most the existing 10-second drain window, plus a bounded
in-flight protocol request, to observe host cleanup and settlement. If the host
remains nonterminal, the broker closes admissions, attempts cancellation, and
reports `deadline-drain-timeout` rather than accepting a result. Explicit caller
cancellation still interrupts immediately. The host execution limit, its existing
one-second scheduling grace, and strict journal-outcome checks are unchanged.

Crash recovery emits a bounded `AWF_ENCLAVE_ACCEPTANCE_CHECK` for each discovery,
marker, process termination, log capture, Compose teardown, restart/readiness,
tool-list, journal-read, identity-validation, interrupted-response and cleanup
operation. Recovery journal reads use the protected, no-symlink, size-bounded
resource inventory reader. Identity validation reports individual boolean
comparisons, including cleaned state and retained directory, mount, snapshot
and storage identities, without exposing their values. Discovery can observe
the snapshot identity before its bind mount is committed. After the guest-start
marker and before killing the VMM, the harness refreshes the same protected
resource record. It requires the same pending invocation and owner identity,
unchanged non-mount metadata, retention of every previously recorded mount, no
pending mount or snapshot intent, and a committed snapshot mount. Recovery must
then retain the complete refreshed mount list exactly; an early, incomplete
discovery list is not the recovery baseline. The refresh emits only finite
validation booleans and inventory facts, never the resource record itself.
A host exit listener is
registered before `SIGKILL`; kill failures and exit deadlines remove their timers
and listeners and report finite reasons. Graceful shutdown also contains signal
exceptions and child error events inside its awaited operation. A signal-delivery
error for a spawned host is not treated as a spawn failure or a verified exit.
On failure, the harness independently
attempts request cancellation, host shutdown and interrupted-Compose cleanup,
retains the first failed check even if later cleanup fails, and preserves private
state when cleanup cannot complete. Admission-evidence collection failures are
explicit and cannot replace the original error. Public evidence contains only
allowlisted phases, reasons, errno and boolean/response-shape facts, never raw
errors, paths, identifiers or payloads. These guards produce a controlled failed
acceptance result; they do not ignore a recovery failure, resume interrupted
work, change recovery policy or allow a false success.

Both single-executor profile runs use the same bounded acceptance checkpoints.
They distinguish stop-marker creation, host shutdown and exit validation,
marker removal, configuration and launch, broker/gateway/primary readiness,
MCP initialization and broker-server validation, tool listing and exact-tool
validation, invocation and canonical-result validation, resource cleanup,
stdout/stderr/container-log reads, and output-redaction scanning. Initialization,
tool-list and invocation diagnostics retain response-shape facts with the
matching request identity. Broker identity and tool validation expose only fixed
booleans: expected server, array-shaped tool list, script/agent tool presence,
and exact expected-tool match. Unexpected names, descriptions, results and raw
errors are never published. The first failed operation remains available after
later cleanup/history entries and independent upload reprojection. These
diagnostics preserve the existing profile, result, cleanup and redaction
requirements rather than treating an opaque profile failure as success.

Container-log capture follows the enabled profile. All profiles require the
gateway, enclave MCP server, general API proxy and Squid logs; combined and
agent-only profiles also require the dedicated enclave-agent API proxy logs.
Script-only runs omit only that disabled service. Missing required containers
and capture failures remain fatal, and both stdout and stderr from every
required container remain subject to the output-redaction scan.

Resource discovery reports raw-entry, regular-file, resource-suffix and valid-name
count buckets before applying the new-record, owner and readiness filters.
Missing or unreadable directories are explicit inventory failures, never empty
inventories. The observer uses the production journal-directory constant and
the protocol's full 16–64-character identity range. A real journal writer/reader
regression covers publication through discovery rather than only mocked records.
The producer retains protected publication evidence after durable resource-record
creation. Discovery compares its directory identity and mount namespace with the
observer and the live host process; public diagnostics expose only finite
same/different/unavailable classifications, count buckets, publication flags and
failed-operation codes. Paths, filenames, PIDs, inode/device numbers and namespace
identities remain private. Record open, stat, validation, read, close, parse and
identity failures are distinguished. These probes do not change recovery policy,
timeouts, sandboxing or mount permissions.

The trusted host-backend result contract distinguishes ordinary workload
failure from infrastructure failure. A completed guest nonzero exit or signal
may return `executor-failure` with host-only `recoverableFailure: true` and
`cleanupComplete: true` **only after** VM stop, durable cleanup-record completion,
snapshot/export/storage removal, resource-journal completion, and diagnostic
persistence have succeeded. This matches the Docker backend's existing recovery
contract and permits the next charged invocation without changing the caller's
canonical error. Startup, transport, artifact-integrity and other infrastructure
failures do not receive recovery markers. Cleanup or diagnostic-persistence
failure returns `cleanupComplete: false`, retains recovery state where needed,
and keeps admissions closed. Neither the broker nor the primary agent can set
these trusted host-only classifications.

`scripts/ci/cloud-hypervisor-enclave-startup-faults.js` adds a host-only partial
startup probe without changing production APIs or introducing CLI/config/env
controls. It uses the existing trusted storage dependency boundary to provide
an API client that calls the real VMM, then raises a fixed error immediately
after `vmCreate` (inside `manager.start()`) or `vmBoot` (inside
`manager.startInstance()`). Both script and agent roles use the real production
storage provider, artifact preflight, manager, and authenticated broker-to-host
protocol v2 client/server. These startup probes do not use the public MCP route
and never reach workload execution or make model requests.

The fault selector and callback are closures owned by the acceptance host,
not files, guest inputs, environment hooks, or broker fields. The normal CLI
never imports this module. Before raising the fault, the probe requires pending
invocation and VM journals with live VMM/virtio-fs, network, cgroup, storage,
mount and snapshot identities. It requires a terminal executor failure with
no result, identity-preserving cleaned journal metadata (allowing the
explicitly released snapshot mount), removal of recorded paths, and rejection
of replay after settlement. Attested artifacts are not changed; role storage
limits remain script 1 GiB and agent 512 MiB. Deterministic tests establish
transport ordering and evidence rejection only, not privileged cleanup or VM
acceptance. Neither those tests nor a successful host-only probe establishes
full issue
[#9395](https://github.com/github/gh-aw-firewall/issues/9395) acceptance.
This conformance work is a follow-up to
[#9395](https://github.com/github/gh-aw-firewall/issues/9395),
[#9399](https://github.com/github/gh-aw-firewall/pull/9399), and
[#9441](https://github.com/github/gh-aw-firewall/pull/9441); it does not claim
that #9395 or the prior pull requests established these live assertions.

### Explicit enclave acceptance dispatch

The [supported release workflow](releasing.md) automatically dispatches all four
conformance jobs using the required `workflow_dispatch` event after publishing
the complete signed release assets, pinned to that release's tag and source SHA.
No additional human dispatch is required after a successful supported release.
The procedure below remains available for diagnosis, recovery, or releases
published outside that workflow. Ad hoc manual `workflow_dispatch` is a
secret-bearing operation requiring separate maintainer authorization; inspect
existing runs first to avoid duplicate model/KVM work. Creating an automation PR
does **not** authorize an immediate release or dispatch.

1. Merge the reviewed acceptance changes, then separately authorize the
   [supported release workflow](releasing.md) on `main`. Wait for the complete
   signed artifact set to be published. Do not infer a version or use `latest`.
2. Set `RELEASE_TAG` to that exact published tag and `ACCEPTANCE_COMMIT` to the
   full reviewed follow-up SHA recorded in the PR. Verify the tag contains that
   SHA and `scripts/ci/cloud-hypervisor-enclave-startup-faults.js`. The workflow
   enforces both checks with a full-history checkout, and requires tag/package
   equality. Existing `v0.23.1` lacks the assets; `v0.28.31` predates the
   acceptance changes. Neither is an acceptable substitute.
3. Confirm `COPILOT_GITHUB_TOKEN` is configured as a repository secret and
   usable for the configured Copilot model. After explicit authorization,
   dispatch all three optional gates in the same run:

```bash
RELEASE_TAG='<exact-published-tag-containing-the-reviewed-follow-up>'
ACCEPTANCE_COMMIT='<full-reviewed-follow-up-commit-SHA>'
gh workflow run test-cloud-hypervisor-enclaves.yml \
  --repo github/gh-aw-firewall --ref "$RELEASE_TAG" \
  -f run_host_probes=true -f run_live_kvm=true -f run_environment_probe=true \
  -f acceptance_commit="$ACCEPTANCE_COMMIT"
gh run list --repo github/gh-aw-firewall \
  --workflow test-cloud-hypervisor-enclaves.yml --event workflow_dispatch --limit 5
# Select the run for that exact tag; then inspect all four jobs.
gh run view '<run-id>' --repo github/gh-aw-firewall
```

Keep the PR draft until deterministic conformance, privileged host probes, and
live broker-to-VM acceptance all pass on the supported GitHub-hosted
Ubuntu 24.04 x86_64 KVM/cgroup-v2 runner. A skipped job is not acceptance.
The live job must include the two-role startup probes, resource cleanup,
crash recovery without replay, and redaction assertions. A primary-agent
Cloud Hypervisor smoke run is not enclave acceptance. macOS cannot validate
the privileged mounts or KVM boundaries. Failure diagnostics remain private
on the ephemeral runner; guest output and credentials are not uploaded.

### Pre-release branch acceptance

For pre-release validation, the same native workflow also supports an explicitly
selected `artifact_mode=candidate`. This mode requires separate maintainer
authorization for one exact published branch commit; it is not enabled by
ordinary PR CI and does not publish a release:

```bash
BRANCH='<reviewed-published-PR-branch>'
ACCEPTANCE_COMMIT='<full-reviewed-branch-HEAD-SHA>'
gh workflow run test-cloud-hypervisor-enclaves.yml \
  --repo github/gh-aw-firewall --ref "$BRANCH" \
  -f artifact_mode=candidate -f acceptance_commit="$ACCEPTANCE_COMMIT" \
  -f run_live_kvm=true -f run_environment_probe=true
```

Candidate mode reuses the pinned guest builder at the same commit, with no
model credential in the build job. Both live jobs download artifacts from that
same workflow run. The host and guests use a SHA-derived
`v0.0.0-candidate.<commit>` compatibility profile compiled only in those CI jobs.
The primary manifest, enclave manifest, and shared enclave rootfs must have
GitHub attestations from the reusable preview builder, with the exact source
commit, branch ref, and signer commit verified before AWF starts. Candidate
manifests name that builder rather than impersonating a published release.
Their image identity contract is also candidate-only: the signed shared-image
manifest records the fixed local build names and immutable Docker config IDs,
not invented GHCR manifest digests. The enclave config ID must equal its recorded
source digest, and its source commit must equal the compiled candidate SHA.
The primary and enclave manifests must still agree on their guest-base config ID.
Published-release builds continue to require digest-pinned GHCR image references.
The runtime retains normal artifact digests, signatures, ownership, isolation,
resource limits, and private-log cleanup. Its candidate admission still permits
only the fixed public conformance profiles, the exact manually pinned source,
and this native workflow. The environment probe receives no model secret.

The default remains `artifact_mode=release`: its published-tag, reviewed
ancestry, and release-workflow provenance gates are unchanged. Normal production
builds retain their release-only compatibility profile and do not accept
candidate artifacts through an environment variable. Candidate success proves
the reviewed candidate combination, not acceptance of a later published release.

### Public enclave environment probe dispatch

The same workflow has a distinct, false-by-default `run_environment_probe`
input. Its `environment-probe` job runs only the script-only public
[environment probe](../examples/enclave-environment-probe/README.md) through
`scripts/ci/cloud-hypervisor-enclave-environment-probe.js`. It reuses the live
harness's release-asset setup, gateway fixture, AWF launch, startup diagnostics,
readiness waits, and cleanup, but configures no agent executor and
receives no Copilot or model secret; only the job's `github.token` is used for
release metadata and public seed staging. The primary and script workloads both
use Cloud Hypervisor; Squid, mcpg and the mandatory primary API proxy remain
Docker infrastructure. The credential-free API proxy makes no model calls.
The workspace uses `GITHUB_WORKSPACE`, not an additional host mount.
It does not depend on the full
acceptance or host-limit jobs, yet repeats their release, host, and artifact
prerequisites: the release gate runs with `--environment-probe`, so the
published package-matched tag must contain `acceptance_commit`, the
startup-fault harness, the probe harness, and the probe example. Both
downloaded manifests must name the checked-out tag commit, and the runner must
be an eligible GitHub-hosted Ubuntu 24.04 x86_64 KVM/cgroup-v2 host.

Both native live jobs preserve the non-secret GitHub workflow/ref/SHA identity
through sudo. Normal production admission recognizes this `workflow_dispatch`
package-matched release-tag workflow, whether submitted by the supported
release handoff or separately authorized for diagnosis/recovery. The separately
compiled candidate profile additionally recognizes its exact pinned manual
branch dispatch. Both modes retain the fixed public repository and bounded
script-only, agent-only, combined or probe profiles. Neither authorizes arbitrary
primary-with-enclave configurations, untrusted pull-request events, mixed
workload backends, unattested artifacts or model-budget changes. Exact checkout
and manifest-source checks remain mandatory; release mode also retains its
reviewed-commit ancestry check.

The separately compiled daily regression profile admits only its exact main
source SHA and scheduled or manual main-branch workflow identity, with one
public-only, single-use Copilot, Claude or Codex agent enclave. Its primary and
enclave both use Cloud Hypervisor. Production builds do not enable this profile;
artifact attestation, isolation, backend matching and cleanup guards still apply.

The agent-only and combined conformance profiles intentionally omit the optional
`agent.maxModelRequests` and `agent.maxModelTokens` execution-cost limits. The
former one-request/256-token allowance could reject Copilot's serialized request
locally before any upstream inference. Admission requires both limits to remain
omitted for these exact profiles; it does not admit arbitrary cost-limit values.
Provider API calls do not debit the separate enclave-to-primary information
ledger. Agent invocations have a 360-second timeout; the script profile retains
its 120-second timeout. Finite response schemas, per-repository disclosure
accounting, the three-invocation agent cap, task/output bounds, isolation,
and proxy credential custody remain enforced. Production API-proxy model-cost
enforcement remains available and unchanged for configurations that opt into it.

After AWF reports actual host gateway readiness, both native harnesses wait up
to five minutes for the separate primary-VM readiness record. The host publishes
`proxy-logs/awf-primary-vm-readiness.json` privately, marking it ready only after
primary boot, guest network readiness, and trusted-service connectivity checks.
The shared gate verifies the durable cleanup journal's AWF owner and live VMM
identity, network namespace, and cgroup, requiring exactly one of each before
capturing the cleanup baseline or invoking any enclave workload. Gateway readiness
or merely finding one VMM cannot satisfy this gate.

Failures emit bounded `AWF_PRIMARY_VM_READINESS` metadata before harness cleanup:
an allowlisted boot stage/state/attempt, resource counts (capped at 1000),
inspection/identity-verification status, and child exit/signal status. Timeout,
startup failure, child termination/spawn failure, inspection failure, and
unexpected resources have distinct reasons. No paths, process arguments,
exception text, credentials, or guest output are printed. The private readiness
record is removed alongside AWF stdout/stderr and startup-error records.

After verified primary readiness, the environment probe requires the
public tool list to be exactly `enclave_run_script` and submits the request
generated by `build-request.py` (the `probe.py` source is never executed on the
host). It prints one `AWF_ENCLAVE_ENVIRONMENT_PROBE_RESULT` line only for a
canonical `status: ok` result that validates against the probe's finite schema
within 8192 bytes. A canonical error, invalid result, or earlier startup
failure fails the job; gateway startup failures emit only the sanitized
`AWF_HOST_STARTUP_DIAGNOSTIC` metadata.

Both live acceptance and the environment probe use the production
`sensitivity: "public"` retention default; no separate secrecy setting is
introduced. Before deleting their fixtures, including on failure, they collect
bounded diagnostic projections outside the fixture root. The workflow's
`always()` publication/upload steps retain these as
`public-enclave-conformance-diagnostics` and
`public-enclave-environment-probe-diagnostics` for seven days. Download them
from the Actions run's artifacts, or with `gh run download <run-id> -n <name>`.
The acceptance status/stage and sanitized startup evidence, per-invocation
script/agent checks and milestones, closed-vocabulary session events, and
dedicated proxy status/event/token projections cover all run profiles and
recovery attempts, rather than only the final invocation.

Public content is not credential-disclosure permission. The collector reuses
the production public-only eligibility/opt-out policy, excludes stale evidence,
and checks protected ownership, modes, links, schemas and size/count bounds.
It uploads only projected JSON, never the fixture root, gateway environment,
auth-bearing config, control capabilities, resource journals, ordinary audit
payloads, provider credentials, raw AWF stdout/stderr, or raw VM/session logs.
Production's verified-public raw logs remain in the protected host-only debug
root described above; they are not made public by this CI upload. Non-public,
mixed, dynamic, unsupported and explicitly opted-out scopes do not create a
conformance export. Raw child/startup/readiness files are still removed,
private control-file and VM/container cleanup is unchanged, and uncertain
resource cleanup still preserves private recovery state only on the runner.
Collection errors fail the harness without skipping that cleanup or falling
back to uploading raw files. Abrupt host termination cannot guarantee capture.

#### Distinguishing agent-enclave result and file-operation failures

The agent wrapper reserves `result-write-failed` (exit 30) for the final
normalized-output write. Result reads, empty output, oversized output, invalid
UTF-8, whitespace-only output, and the initial output reset have distinct
categories and exit statuses: `result-read-failed` (32), `result-empty` (33),
`result-too-large` (34), `result-invalid-utf8` (35),
`result-whitespace-only` (36), and `result-reset-failed` (37).
Exit 31 retains its existing model-loop meaning. Docker's protected audit maps
the new statuses without changing the caller's canonical error response.

Wrapper-managed input, GitHub configuration, output and diagnostic file I/O
records the exact logical operation, including separate `-open` and `-close`
phases, and numeric errno with a fixed error category. In particular,
`output-read-open`, `output-read`, and `output-read-close` no longer require
guessing which part of the read failed. A buffered write can fail during
`output-write-close`; this is distinct from `output-write` itself.
No exception message or arbitrary filename enters the public projection.
Best-effort observation failures have `fatal: false` and do not replace the
invocation's first fatal failure. If the transcript's stat, open, write or
close fails, the wrapper emits the same safe operation record on stderr;
it also preserves the original operation error or terminal failure rather than
replacing it with the logging failure. The host projects a bounded 16 KiB capture
into `guestFileOperations` and `guestWrapperFailure`.

Before and after engine execution, `output-snapshot` observes the process
identity, output parent/export directories, result symlink and resolved result.
Retained `output` metadata includes file type, permission bits, access checks
and only an empty/within-limit/oversized size category, not result contents or
byte counts. UID/GID values other than root (0) and the fixed guest (65534)
become `other` in the public projection; link targets and arbitrary paths are
never copied. The latest snapshot and last 16 operation errors survive the
32-event milestone cap and are revalidated by the CI collector before upload.
These observations do not change permissions or prove which operation a
Copilot tool attempted; wrapper I/O and tool I/O remain distinct.

The public storage probe also records a small, invocation-private temporary
marker with fixed milestones: started, storage loop complete (ENOSPC observed
or not), cleanup started/completed (probe files removed or not), and result
write started/completed. The wrapper reads at most 4 KiB and 16 records after
engine execution, rejects symlinks/non-regular files, and emits only allowlisted
stages and boolean flags as `storageProbe`. Missing, unsafe, oversized, invalid,
and unreadable markers have explicit statuses. Diagnostic writes are best-effort
and report failures without replacing the original probe error or result.

At its actual result read, the wrapper separately emits `normalization` with
an empty/within-limit/oversized input category and empty/present conversational
stdout. These records survive the event cap and are reprojected before upload;
no marker text, result values, stream contents, hashes or byte counts are copied.
A completed probe write followed by an empty wrapper read points to a
result-channel discrepancy; a probe stopped before its write points earlier in
the probe path; a nonempty read followed by a decode/write failure points to
normalization. Missing marker evidence remains unknown, not proof that the
probe did not execute. Milestones are untrusted guest observations, not
acceptance evidence; normal schema/result checks and resource limits are unchanged.

#### Distinguishing acceptance MCP errors from expected guest failures

For cancellation discovery failures, distinguish these hypotheses rather than
interpreting a canonical error as proof of guest execution:

| Hypothesis | Discriminating evidence |
| --- | --- |
| A prior nonzero exit closed host admissions | Host control `admissionClosure` records the outcome and explicit/absent `cleanupComplete` and `recoverableFailure` markers; a later `closed` rejection confirms admission stopped. |
| A socket/protocol/settlement failure closed the broker lane | Protected host-client phase/reason records and handler `accepting`/`laneClosed` flags distinguish host rejection from broker failure. |
| A budget, request-validation or busy decision prevented launch | Protected admission reasons distinguish tool-call cap, invocation cap, disclosure budget, validation and busy rejection without copying request details. |
| Timeout/cancellation received an unrelated early error | Request-completion records retain finite response-shape/status metadata even when transport succeeds. A passed request is not proof of guest execution or timeout. |
| Resource discovery filtered out a real invocation | Successive zero/one/many candidate buckets identify existing-record, pending-state, owner, storage-directory, identity and snapshot filters. |

Public-only conformance checks snapshot the protected broker audit and host
control diagnostics before fixture cleanup as `AWF_ENCLAVE_ADMISSION_EVIDENCE`.
The latest snapshot and last 16 check records enter `acceptance.json` only after
reprojection. Each evidence source retains at most 32 events and 16 failures;
missing, invalid and unreadable sources remain explicit, not inferred success.
Host admission closure survives the ordinary control-event cap. No raw audit
detail, IDs, paths, owner PIDs, request/result values or credentials are copied.
Discovery timeouts and inventory-read failures have separate reason codes.
These diagnostics do not relax admission closure or change acceptance criteria.

The live conformance harness emits `AWF_ENCLAVE_ACCEPTANCE_CHECK` records for
the agent ENOSPC, script ENOSPC, guest OOM, and deliberate guest failure,
timeout and cancellation probes. Each record names
the probe and its request, result-validation, cleanup, resource-discovery,
marker-wait or disconnect-validation phase, with a started/passed/failed status.
The first failed check is also retained in `acceptance.json`, independently of
later concurrent cancellation progress.

Failure reasons distinguish transport failures, HTTP/non-JSON responses,
timeouts, oversized or interrupted responses, JSON-RPC envelope/version/ID
errors, tool `isError`, missing/invalid structured content, unexpected structured
fields, mismatched text content, an unexpected successful result for an
expected guest failure, a canonical error where success was required, and
a successful result that differs from the expected probe result. Actual and
expected result values are never emitted. Response
metadata contains only boolean shape checks, a finite structured-status and
JSON-RPC error class, and a bounded HTTP status when observed. No response text,
RPC error message/data, result values, headers, URLs, request IDs or arbitrary
exception messages are logged. The collector reprojects this metadata before
upload. Existing acceptance criteria, including rejection of tool `isError`,
are unchanged; an intentionally failing guest is not itself proof that the
broker returned the expected canonical error.

#### Distinguishing agent-enclave authentication failures

Candidate run [39697934942](https://github.com/github/gh-aw-firewall/actions/runs/39697934942)
at `4093a96ed4a99fcb8d3fb4d163757c67c62fd124` passed deterministic contracts,
attested artifact building, script execution, VM boot, guest connectivity,
proxy readiness, and cleanup. Copilot exited with code 1 after 15.5 seconds,
and the dedicated proxy observed three **upstream 401** responses, not local
model-budget rejections. Its old public projections retained status only,
so neither the failing endpoint nor the authentication decision was established.
No canonical registry finding establishes a root cause for this run.

The dedicated proxy now emits `copilot_auth_diagnostic` for completed successful
HTTP requests and upstream 400/401/403 responses. It observes existing traffic
only: no validation call, token exchange, credential rotation, or extra model
request is introduced. The protected run-cumulative container-log projection and
both public collectors retain the same bounded, closed-category fields:

| Hypothesis | Discriminating evidence | What rules it out, and remaining limits |
|---|---|---|
| H1: The proxy selected a missing, placeholder, or unintended credential, including BYOK shadowing the GitHub token. | `credential_source`, `credential_kind`, `credential_shape`, and the actual `method`/`endpoint`. Models GETs can deliberately select the GitHub token while inference uses BYOK. | The intended source and non-placeholder family rule out selection/shadowing for that request. They do not establish that the selected secret belongs to the intended account. |
| H2: The selected credential is unsupported, expired, revoked, or lacks Copilot Requests permission. | Family categories distinguish classic/fine-grained PATs, OAuth, user tokens, installation tokens, and other values. `error_class` records exact known expiry, credential, and scope errors; `challenge` records only fixed authentication-error categories. Successful controls retain their endpoint and route. | A successful request disproves total rejection for that credential/route/endpoint at that time; a models success alone does not prove inference authorization. A generic 401 or `Bad credentials` cannot separate expiry, revocation, and permissions. |
| H3: The request reached a different host or endpoint than the configured Copilot route. | `target`, `target_source`, `server_kind`, `base_path`, `target_match`, and the actual upstream `endpoint` after rewriting. Host/tenant names and paths are never copied. | `target_match=yes` and the expected target category, base-path state, and endpoint rule out an internal routing mismatch. They do not prove that the operator configured the correct tenant. |
| H4: Authorization was malformed, duplicated, lost, or overwritten after injection. | `credential_shape`, actual wire `authorization` category, and `authorization_match` against injected headers, including changes made after header construction. | A well-formed expected scheme and `authorization_match=yes` rule out injection corruption. Scheme correctness still depends on credential family and target; compare the authentication matrix. |
| H5: Integration attribution or account policy/entitlement rejects otherwise well-formed requests. | `integration_source`, actual `integration` category, `integration_match`, and exact known integration/entitlement/scope rejection classes. | The expected integration category and `integration_match=yes` rule out an integration override, not upstream entitlement restrictions. Those require an explicit provider reason or a successful equivalent request; an unclassified 401 remains unresolved. |

The [official Copilot CLI authentication documentation](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli#supported-token-types)
distinguishes supported OAuth, fine-grained PAT, and user-to-server tokens from
unsupported classic PATs. Fine-grained PATs require the account-level
**Copilot Requests** permission; token-family shape alone cannot prove it.
[github/copilot-cli#46](https://github.com/github/copilot-cli/issues/46)
records the exact `Personal Access Token does not have Copilot Requests permission`
401 reason, which is classified as `insufficient_scope`, including its fixed
`401 unauthorized:` prefix. These are diagnostic signals, not changes to AWF's
supported authentication behavior or its target-dependent header selection.

All fields are reconstructed from finite vocabularies. Unknown field values
become `unknown`; unrecognized provider reasons become `unclassified`.
Truncated, undecodable, oversized, or omitted error bodies cannot establish a
reason and yield `uninspectable`; `body_capture` distinguishes capture state.
Only exact known identifiers/messages are classified, including bounded decoded
compressed bodies. Raw error text, arbitrary error codes, headers, token
fragments/lengths/hashes, account identifiers, hosts, URLs, prompts, and request
IDs are not added to these public records. Credential comparisons stay within
the proxy. Collection still uses the existing eligibility, ownership, size,
mode, and teardown controls. Absence of a diagnostic is not evidence that
authentication succeeded.

`v0.28.37` and earlier predate the probe (#9499) and its integration, so they
are ineligible. After a future authorized release whose tag contains both:

```bash
RELEASE_TAG='<exact-published-tag-containing-the-probe-integration>'
ACCEPTANCE_COMMIT='<full-probe-integration-commit-SHA>'
gh workflow run test-cloud-hypervisor-enclaves.yml \
  --repo github/gh-aw-firewall --ref "$RELEASE_TAG" \
  -f run_environment_probe=true \
  -f acceptance_commit="$ACCEPTANCE_COMMIT"
```

The probe cannot execute until host startup, gateway, and primary-VM readiness
succeed. Deterministic readiness tests are not live acceptance proof: after merge,
verify the next published release's automatically dispatched full conformance run,
retaining its exact-release checkout and source-attestation gates.

### Standard enclave startup checklist

Every enclave-enabled AWF startup runs an always-on, versioned checklist before
the primary agent can start; this is not controlled by the optional CI host
probe. `enclaveStartup.startupChecks` has schema version 1, a cumulative
`checks` map keyed by `scope/check-id`, and an overall `ready` boolean. Each
map value is the fixed tuple `[result, reason]`. The list preserves earlier
storage and trust outcomes when connectivity starts, and resets for each new
startup instead of inheriting prior success. The primary-agent startup hook
requires every applicable check to pass. Only explicitly configuration-dependent
checks can be `not-required`; required checks cannot be skipped.

Same-scope reporter forks share accumulated check state while preserving the
emitting profile and phase. Script and agent artifact checks therefore survive
later common-scope reports; the enclosing artifact-set check passes only after
every applicable role has been verified. Legacy v1 manifests still require
SBOM trust and digest verification, but mark the v2-only final-filesystem SBOM
contents check `not-required`.

The common checklist covers configuration, enabled runtime availability,
private storage isolation, directory layout, run identity, seed catalog and
private capability custody, network enforcement, Compose configuration,
infrastructure service startup, gateway identity and exclusive network membership,
actual MCP initialize/initialized/exact-tools proof, optional GitHub route
attachment/readiness, and optional dynamic admission. A gateway handshake
alone is not overall readiness. Testcontainers-only runs have no MCP gateway,
so gateway attachment, gateway readiness, and capability staging are
`not-required` only in that mode. The existing guest isolation controls remain
per-invocation controls; this host startup checklist does not claim guest
boot, guest DNS, data-plane connectivity, or workload execution.

For an enclave-enabled Cloud Hypervisor primary, `enclave-runtime/primary-runtime`
is recorded only after the selected external runtime backend's trusted preflight
succeeds for that run. Cloud Hypervisor is not checked as a Docker OCI runtime;
missing or failed backend evidence leaves the required checklist check failed
or unattempted and blocks startup. Attempts to skip a required check identify
only its allowlisted `scope/check-id` in the error.

`src/cloud-hypervisor/host-preflight-schema.ts` is the canonical catalog of
check IDs, optional checks, and safe reason codes, shared by AWF and the
diagnostic harness. New prerequisites must be added there, instrumented at
their actual fail-closed operation, and covered by failure-injection and
readiness-blocking tests. There must not be a second, ad-hoc implementation
of a prerequisite or an inferred pass from stderr. The deterministic enclave
suite exercises the catalog, workflow gate, storage and gateway origins, safe
serialization, and exact bounds on every PR.

### Fine-grained host preflight diagnostics

The optional `enclaveStartup.hostPreflight` record identifies the checks AWF
actually executes, not guesses derived from stderr. Its schema version is 1;
`scope` identifies the currently executing group. Each fixed check ID has a
`result` of `not-attempted`, `not-required`, `attempted`, `passed`, or `failed`,
plus an allowlisted `reason` (`none` unless
failed). Later unexecuted checks remain `not-attempted`; checks skipped by a
different code path are not claimed to have passed. The canonical plans and
reason allowlist are in `src/cloud-hypervisor/host-preflight-schema.ts`,
shared by AWF and the harness.

| Scope | Actual prerequisite checks |
|---|---|
| `startup` | Common lifecycle gates and overall readiness before primary-agent startup |
| `enclave-runtime` / `enclave-storage` | Enabled runtime prerequisites and the private seed/storage/capability staging gates |
| `gateway-attachment` / `gateway-handshake` | Compiler contract, container identity, network attachment/membership, and actual bounded MCP requests and tool contract |
| `host-isolation` / `provider-selection` | Recovery-journal, invocation, allocation-root, and persistent debug-artifact isolation from primary-agent mounts; missing trusted storage provider |
| `storage-admission` | Root UID, existing GitHub-hosted eligibility helper, Ubuntu distribution, effective mount capability, kernel tmpfs support, KVM access/device/open, writable cgroup hierarchy, and CPU/memory/PID controllers |
| `bounded-runtime` | Configured role, mount/umount lookup, invocation directory trust, journaled aggregate storage allocation/mount/private-propagation/layout/verification, artifact configuration/trust/snapshot/attestation/digests/versions, each required host tool, platform/architecture, KVM access/group, root/kernel controls/cgroup v2, Docker daemon and Compose |
| `artifact-snapshot` | Actual staging root validation, directory creation/identity capture, per-artifact copy and chmod, directory mode, mount intent/bind/identity capture, read-only executable remount, and sealed aggregate storage verification |
| `storage-mount-capture` | Snapshot mount canonical path, actual mount-table read/parse, exact match count, filesystem/source validation, and each durable journal commit operation |
| `bounded-cleanup` | Identity-journaled storage close, captured invocation directory release, and journal completion; original failure evidence is retained if cleanup also fails |
| `bounded-artifacts` | The same bounded allocation and invocation checks, rsync lookup, verification directory, and enclave artifact verification (distinct from runtime preflight) |
| `host-invocation` | Invocation policy, filesystem, export plan, snapshot and digests, input staging, manager creation/start, VM instance start, guest execution, and result read |
| `host-invocation-cleanup` | Pending-work drain, manager stop and cleanup record, snapshot/filesystem removal, storage close, and resource-journal completion |

#### Host-executor invocation evidence

Enclave execution validates the initial working directory against the guest
root, for both no-network script and networked agent roles. Enclaves have no
primary workspace export; the agent entrypoint subsequently launches Copilot
in its admitted read-only seed (or its private agent directory for dynamic
admission). Primary-agent execution remains confined to its workspace mount.
Older supervisors that select the guest root only for no-network execution
can reject agent-enclave startup with `guest-rejected`, `invalid_request`, and
`cwd-validation`, before the entrypoint runs. The v0.28.66 verified release supervisor includes this correction (#10189).
The remaining Cloud Hypervisor enclave smoke selects that release's attested
artifacts; the temporary exact-PR development-supervisor override has been
removed. Rebuilding the host CLI does not replace the release supervisor or
relax artifact verification.

After startup, the Cloud Hypervisor host executor uses the same check catalog
and `[result, reason]` tuples in an invocation-scoped snapshot, separate from
`enclaveStartup.startupChecks.ready`. Production storage and snapshot subchecks
publish into that snapshot too; a more specific failed subcheck is retained
instead of being replaced by its enclosing filesystem/snapshot gate.

Snapshots are atomically committed and fsynced under the trusted recovery
journal's `diagnostics/` directory before resource creation and at each
check transition. They are outside invocation storage and VM teardown roots.
The first `failure` and first `cleanupFailure` are independent: each contains
an allowlisted stage/reason, an allowlisted errno `code` (otherwise `unknown`),
a native error category, and a sequence number. Cumulative checks retain
unexecuted stages as `not-attempted`; sequence and elapsed milliseconds record
non-sensitive progress. No messages, stacks, stderr, environment, credentials,
script/request/result bytes, or repository names/paths are included.

Host shutdown copies these snapshots before and after teardown to
`<auditDir>/diagnostics/cloud-hypervisor/host-executor/` even when executor
shutdown or recovery verification rejects. Without `auditDir`, the existing
default audit-artifact preservation applies. Files remain `0600` inside
`0700` directories and are excluded from public artifact permission repair;
the durable journal copy remains available if audit export itself fails.
A later persistence failure is explicitly reported, resources still drain,
and the executor fails closed rather than releasing a successful result.

This is evidence instrumentation, not a fix or a root-cause attribution for
an unresolved launch failure. Generic broker `launch-failed` or lifecycle
errors and earlier transient gateway DNS/refusal logs do not identify the
failed host operation.

The protected broker audit also includes `enclave-host-executor.jsonl`.
It records availability, socket connection, invoke/status/cancel/settle
exchanges, parsed lifecycle state, terminal digest/schema validation, and
the precise phase that failed. Error reasons and socket errno values are
allowlisted; request bodies, capabilities, results, paths, raw exceptions,
and stacks are never copied. Each runner emits at most 4,096 records plus a
limit marker. This audit stays outside the primary guest and is preserved
with the existing enclave audit directory, including on invocation failure.
The caller still receives only the canonical finite result or error.

A separate `component: "host-executor-control"` snapshot in the same protected
host-executor evidence directory covers request rejection, plan derivation,
durable registration, backend entry/completion/failure, settlement, and shutdown.
It is created when the host listener starts, so failures before VM manager
creation or invocation snapshot construction still leave evidence.
It retains 128 events and the first failure independently, using only finite
reason/error categories. Later persistence failures report a fixed error
without preventing resource cleanup.

Control events carry a sequence number and the validated `invocationId` when
available, including plan rejection before backend entry. Join that ID to the
broker audit and invocation snapshot; run-wide shutdown and undecodable requests
have no invocation ID. `invoke-plan` is an attempt, `invocation-register` precedes
the durable registration write, and only `backend-start` proves the backend was
entered. Missing events alone prove nothing if `dropped` is nonzero, the runtime
predates this instrumentation, or artifact export is incomplete.

Within an invocation, `vm-launch/*` checks split the shared manager path into
artifact/preflight, recovery, identity, network setup, rootfs preparation,
run-directory/cgroup/artifact staging, VMM spawn, API socket readiness and ping,
confinement, virtiofsd, `vm-create`, `vm-boot`, and `guest-connect`.
These are the actual host operations, not probes or retries. A passed
`vmm-launch` means the spawn call returned, not that the VMM became ready.
A passed `vm-create` does not mean boot succeeded; a passed `vm-boot` does not
mean the guest supervisor connected. Unreached checks remain `not-attempted`;
operations between these gates can still fail at the enclosing
`host-invocation/manager-start` or `instance-start` gate. The first origin
failure is recorded before partial-start cleanup, whose failure is retained
separately as `host-invocation-cleanup/manager-stop`. All these records use the
same durable protected export, even without public-fixture raw guest capture.

Activation follows the executing artifacts, not the workflow checkout's SHA.
Host control correlation and `vm-launch` checks require an AWF host binary
built with this instrumentation; broker exchange diagnostics require the
corresponding enclave MCP image. Merging source into main does not update a
run pinned to an older published AWF binary/image. Absence of these fields in
such a run cannot identify its failing stage. These host checks need no guest
rootfs rebuild and do not change artifact acceptance, launch policy, or caller
errors.

Script and Copilot enclaves share the host/storage/artifact/VM/guest-connection
checklist and execution transport diagnostics. `guestExecution` records bounded
host elapsed times, execute-send completion, first response, last frame type,
frame/stream byte counters, partial-frame bytes, and whether an actual result
arrived. Typed failure reasons distinguish disconnect, socket error, read/write
timeout, output-capture failure, protocol failure, and guest rejection. A guest
error retains its protocol code and a finite rejection stage for recognized
supervisor message prefixes (workspace/cwd/command resolution, identity,
process start/wait, or request validation), never the message itself. Unknown
formats remain `unknown`; these are guest-reported categories, not host proof.
Actual result
exit/signal/timeout fields are separate from the broker's generic exit 1.
A host-synthesized timeout has `resultReceived: false`. No heartbeat or
inactivity timeout is added for silent commands.

Copilot additionally publishes `enclave-network/*` origin checks for compiler
gateway identity (when enabled), Docker topology and exact membership, dedicated
API-proxy running/healthy status, optional gateway identity/running status, and
the Docker bridge. These are host-side readiness checks, not proof of a guest
TCP connection, provider authentication, or inference. They send no API request
and do not open additional network paths.

After confirmed VM stop and before invocation storage removal, `guestSession`
projects the agent's existing `/runtime/session.jsonl` onto bounded, closed
event/path/stage/category vocabularies. It retains up to 32 events, the last
milestone, first failure, and last resource snapshot independently. Missing,
empty, unsafe, oversized, invalid, or unreadable evidence is explicit and does
not replace the invocation or cleanup failure. The reader checks canonical
runtime directory identity, owner/mode, non-symlink regular file, device and
single-link identity, and a 1 MiB input bound. No raw engine streams, stream
hashes, exception text, prompts, repository contents or bearer files are copied.
Guest events remain untrusted evidence, not authoritative execution outcomes.
The existing protected host snapshot export carries this projection, without
requiring public raw-log capture or widening artifact permissions.

These host additions work with existing attested guests that emit session
events. New supervisor milestones or guest-origin TCP/API-proxy probes require
a separately rebuilt and verified guest artifact; updating the host alone
cannot add those guest events to a release-pinned run.

For script guests, the entrypoint emits bounded JSON lifecycle records on stderr:
startup identity, seed copy, output link, working-directory setup, and script
execution, with elapsed time and native error category/errno on failure.
These do not enter script stdout or the bounded result. Guest streams remain
discarded for non-public scopes; verified public-only retention captures them
in `guest-stderr.raw.log`. They require a rebuilt, release-attested script rootfs.
Broker and host diagnostics do not require a new guest rootfs and can explain
failures that occur before the guest starts.

`bounded-runtime/artifact-snapshot` remains the enclosing gate.
`bounded-runtime/snapshot-journal` identifies preparation of the recovery
journal before any snapshot directory is created. Within `artifact-snapshot`,
`vmm`, `virtiofsd`, `kernel`, `rootfs`, `supervisor`, `manifest`, and `bundle`
each have separate `-copy` and `-mode` checks. A successful copy is not a
sealed artifact: `readonly-exec` and `sealed-storage` must also pass before
attestation, digests, or execution. `partial-remove` is not required after a
successful copy; after a failed copy it records actual partial-directory
cleanup. Disabled development-only manifest/bundle copies are explicitly not
required. No source metadata, file contents, paths, or command output are
included in these check records.

`artifact-snapshot/mount-capture` now publishes the nested, required
`storage-mount-capture` scope. Its successful checks eliminate hypotheses
**at that capture**, not for every future invocation. No diagnostic retry,
alternate namespace, mount selection, or cleanup bypass is introduced.

| Hypothesis | Discriminating evidence | Coverage |
|---|---|---|
| Stacked or repeated bind | `match-count` fails with `storage-mount-multiple`; exactly one matching mount passes | Injected duplicate entries and real Linux stacked binds |
| Path or namespace mismatch | `canonical-path` rejects canonical-path divergence; a mount absent from the reader's namespace fails `match-count` with `storage-mount-missing` | Injected canonical/missing paths; real symlink-resolving mount and isolated child mount namespace |
| Wrong backing filesystem or source | Separate `filesystem` / `source` checks fail with `storage-mount-filesystem` / `storage-mount-source` | Injected foreign identities, real disk-backed bind, and foreign tmpfs source |
| Mount-table read or parse failure | Separate `mountinfo-read` errno and `mountinfo-parse` / `mountinfo-malformed` checks | Injected read/malformed-table failures, escaped paths and unknown optional fields, plus real Linux mount-table reads |
| Journal persistence failure after valid capture | All identity checks pass; the failing `journal-*` check identifies staging open/write/file sync/close, publication, directory sync, or staging removal | Per-operation errno injection, durable-intent recovery rejection before publication, and a real successful fsync/rename commit |

A zero match alone does not distinguish a namespace mismatch from an absent
mount; it is not a namespace diagnosis. Filesystem/source values and paths
are never exported. Later checks remain `not-attempted` when an earlier gate
fails; finalizers can still report their actually executed close/removal checks.
`bounded-cleanup/storage-close` distinguishes
`storage-identity-uncommitted` (including a pending mount capture),
`storage-mount-identity-changed`, and `storage-mount-unrecorded`. It does not
automatically adopt or unmount an unidentified mount.

The real mount tests are a separate step in the existing false-by-default
privileged host-probe job, before the broader storage/network suites. They
exercise production capture and journaling in a private Linux mount namespace,
not a guest VM or the released environment probe. Deterministic fault injection
can establish diagnostic discrimination, but cannot establish which condition
occurred on the failing hosted runner.

Filesystem exceptions retain only allowlisted errno classifications.
`mount-noexec` identifies an observed staging mount that rejects execution;
sealed verification distinguishes `storage-mount-options`,
`storage-path-changed`, and `storage-cap-changed`. The trusted rsync invocation
reports fixed exit classes: `rsync-file-io` (11), `rsync-partial-transfer` (23),
and `rsync-source-vanished` (24), otherwise `command-failed`. An rsync I/O or
partial-transfer exit does **not** prove `ENOSPC`; stderr is never parsed into
a checklist reason. Other unclassified failures remain `unknown`. If both
preparation and cleanup fail, the thrown error retains the original error as
`cause` and the cleanup exception as `cleanupError`; both failing check
records survive. Cleanup never falls back to lazy unmount or releases an
unconfirmed active allocation.

The startup failure descriptor is bounded to 64 KiB (16 KiB before the
pre-broker exit evidence below). If the cumulative
checklist plus a duplicate active `hostPreflight` scope exceeds that bound,
the writer omits the optional duplicate `hostPreflight`, retaining **every**
`startupChecks` entry and its schema version. It never truncates the catalog
or substitutes success for missing evidence.

For the public environment probe in
[run 37546226833](https://github.com/github/gh-aw-firewall/actions/runs/37546226833)
(v0.28.39), startup failed at artifact preparation before guest execution.
The published enclave manifest records script/agent rootfs logical sizes of
127,422,464 / 1,026,367,488 bytes, respectively. The main runtime archive's
tar header records `rootfs.ext4` at 1,314,160,640 bytes; that main runtime
image is also staged before enclave-specific verification. These are
**logical sizes**, not allocated bytes. At that revision, the role-sized aggregate
caps were 1 GiB (script) and 512 MiB (agent), including artifacts and writable state.
Sparse copying can fit an image whose logical size exceeds its cap, so neither
the manifest sizes nor the compressed archive size establishes exhaustion.
The failed subcheck and its reason are the next discriminating evidence;
the root cause remains unconfirmed. See the
[published manifests and archive](https://github.com/github/gh-aw-firewall/releases/tag/v0.28.39).

In [run 37554009561](https://github.com/github/gh-aw-firewall/actions/runs/37554009561)
(v0.28.40), artifact copies and the bind passed, while mount capture and storage
close failed with unknown reasons; read-only sealing, gateway readiness, and
guest execution were not attempted. That immutable release does not contain
the nested capture diagnostics. A new release containing these checks and an
authorized release-pinned environment probe are required to distinguish the
five hypotheses on the original execution path.

### Snapshot bind topology evidence

The v0.28.41
[probe run 37562487508](https://github.com/github/gh-aw-firewall/actions/runs/37562487508)
identified `storage-mount-multiple`: canonical path and mount-table reading/
parsing passed, but more than one entry matched the snapshot directory. This
does not yet distinguish actual stacked mounts from repeated mount-table rows,
or explain which operation introduced them.

Snapshot startup now retains a bounded `enclaveStartup.mountTopology` record
with schema version 1, `bindCalls` (`zero`, `one`, `multiple`), and nullable
`before` / `after` observations. `artifact-snapshot/topology-before` reads the
table immediately before binding. `storage-mount-capture/mountinfo-topology`
derives the after observation from the **same table read** used by the
exact-one-match guard, before that guard can reject the mount. No second
post-bind read or retry can substitute a different observation.

Every observation contains only the fixed enums in
`src/cloud-hypervisor/mount-topology-schema.json`. It reports root/artifact-parent
propagation classes, whether those mounts share an overlapping local peer group,
whether peers outside the allocation are visible, zero/one/multiple snapshot
entries, unique/repeated/mixed snapshot IDs, and whether distinct snapshot IDs
form a parent stack. It never publishes mount IDs, peer IDs, device numbers,
namespace identities, paths, sources, filesystem contents, or raw optional
fields. `null` means not observed, not an inferred zero or private mount.

| Hypothesis | Evidence that can eliminate it for the observed bind | Remaining uncertainty |
|---|---|---|
| Local overlapping shared peers duplicate the nested bind | Root/artifact-parent `private`, or a known `not-shared` / `different-group` relation, excludes the specific same-group local mechanism | `same-group-overlap` is supporting topology, not proof of causation |
| Propagation from external peers/namespaces | Both root and artifact parent `private` exclude incoming propagation through those observed mounts | `visibleOutsidePeers: absent` covers only this namespace and cannot rule out peers in another namespace; a slave can receive events without a visible shared peer |
| AWF calls the same snapshot bind twice | `bindCalls: one` excludes repeated calls to this allocation's wrapper for that directory | Counts exclude other processes, other allocation instances, and extra syscalls inside the mount helper |
| Snapshot is already mounted before AWF binds | `before.snapshotEntries: zero` excludes a mount present at that observation | An external mount can still race between observation and bind |
| Duplicate rows rather than distinct kernel mounts | `after.snapshotIds: unique` excludes repetition of an identical mount ID within the captured table | `repeated` / `mixed` is not itself proof of a kernel bug; unknown topology stays unknown |

Before/after evidence survives the outer failure, subsequent cleanup scopes,
and omission of the duplicate active host-preflight scope. The complete
catalog plus maximum-size topology evidence is tested against the 64 KiB
descriptor bound. A new startup clears the previous observations.
Missing or failed observation checks block readiness; no check selects a
topmost mount, deduplicates the table, changes propagation, or adopts an
unrecorded resource.

The opt-in Linux mount suite compares a minimal unisolated shared-parent
baseline against the actual production allocation, artifact-parent self-bind,
invocation bind, and snapshot sequence beneath private and shared synthetic
parents in separate private namespaces. Shared propagation is intentionally
enabled only inside the disposable test namespace. These tests are
host-topology reproductions, not live VM acceptance; they require a supported
privileged Linux runner and are not claimed to have passed from deterministic
mocks.

### Private invocation allocation propagation

The v0.28.42
[probe run 37566610268](https://github.com/github/gh-aw-firewall/actions/runs/37566610268)
reported zero snapshot entries before a single wrapper bind, followed by
multiple distinct mount IDs. Both the allocation root and artifact parent were
shared members of the same overlapping peer group, with outside peers visible.
That evidence supports local shared-peer propagation rather than repeated
wrapper calls or repeated identical rows; it does not alone exclude incoming
events from outside peers.

Production storage now breaks that propagation relationship at the freshly
mounted, identity-journaled invocation tmpfs **before** creating its layout or
any child bind. `storage-propagation-set` verifies the journal's exact mount
identity and executes `mount --make-private <allocation-root>`.
`storage-propagation` verifies the identity again and requires exactly one
mount-table entry with private propagation. Both are mandatory in
`bounded-runtime` and `bounded-artifacts`; an error, a successful no-op mount
command, missing/duplicate entries, or residual shared/slave/unbindable state
blocks setup before child mounts. Ordinary journal cleanup remains available
for the identity-known root if setup fails.

This is a non-recursive operation on a new, empty allocation, not on `/`,
`/run`, the shared storage parent, another invocation, or the whole host mount
namespace. It preserves the tmpfs mount identity, source, allocation ceiling,
and noexec/nosuid/nodev flags. Binds from that private domain remain private
only when the destination covering mount is also non-shared. Every later
storage-option verification also checks private
propagation on the allocation, invocation state, runtime/rootfs directories,
artifact parent, and sealed snapshot; a propagation change fails with
`storage-mount-propagation`. No duplicate is selected, deduplicated, or adopted,
and exact-one-match capture and identity-checked cleanup are unchanged.

The Linux regression suite asserts that the unisolated baseline has duplicate
distinct IDs, while fixed production snapshots have a single entry beneath
either parent mode, both root/artifact-parent observations are private, the
parent's original shared/private state is unchanged, and ordinary allocation
close succeeds. It is still opt-in and needs real privileged Linux execution.
The later v0.28.43 observation below passed this allocation-private stage and
isolated a separate invocation-destination propagation failure, subsequently
fixed in [#9536](https://github.com/github/gh-aw-firewall/pull/9536).
See [RT-002](diagnostics/findings/runtime/RT-002.json) for the combined
current-source diagnosis. This does not establish end-to-end guest acceptance.
The immutable v0.28.39 and v0.28.42 assets are not patched by source changes or
workflow dispatches.

### Post-bind storage propagation evidence

The v0.28.43
[probe run 37571367739](https://github.com/github/gh-aw-firewall/actions/runs/37571367739)
passed setting and immediately verifying private allocation propagation, layout,
artifact/run binds, and the invocation bind. Later `bounded-runtime/storage-verification`
failed with `storage-mount-propagation`; all bounded cleanup checks passed.
Snapshot preparation, guest boot, and gateway readiness were not attempted.
That aggregate observation alone did not establish the failing mount role.
The later v0.28.44 evidence in **Private invocation state mount** isolated it;
[RT-002](diagnostics/findings/runtime/RT-002.json) now records the verified
source fix without retroactively treating every propagation error as identical.

At that point the missing distinction was **which mount role** failed and whether the guard
saw non-private propagation, zero entries, or multiple entries. The guard's
aggregate reason covers all three. Journal identity verification had already
passed, so missing/duplicate-entry alternatives require a later change or
different table observation; they are less likely than destination inheritance.

The source and destination are not the same storage location. Production
`mountTmpfs` binds `<allocation>/state` onto the separately derived
`plan.invocationHostDir` under `run.invocationsDir`. Making the allocation
private does not make that external destination's covering mount private.
Linux's [shared-subtree bind semantics](https://docs.kernel.org/filesystems/sharedsubtree.html)
explicitly make a private-source clone shared when it is attached to a shared
destination mount. The kernel
[`attach_recursive_mnt()` implementation](https://raw.githubusercontent.com/torvalds/linux/v6.8/fs/namespace.c)
tests the destination and calls `set_mnt_shared()` on the attached tree.
This kernel reference establishes the mechanism, not the probe's unrecorded
exact kernel version. A
[`remount,bind`](https://github.com/util-linux/util-linux/blob/master/sys-utils/mount.8.adoc)
changes per-mount flags, not automatically its propagation class.

These are five hypotheses, ordered by code/semantic support, not five findings:

| Hypothesis | Diagnostic that can disprove it for the observed failure |
|---|---|
| Private state source is bound beneath a shared external invocation destination | A known non-shared `destinationBeforeBind`, or a unique private `invocationAfterBind`, excludes immediate shared-destination inheritance at that observation. A private source, shared destination, then one shared invocation entry supports it. |
| Allocation root regains non-private propagation after the initial private check | A unique private `rootVerified` from the failing verification table excludes root propagation as that guard's culprit. Compare `rootAfterPrivate` and `rootAfterLayout` for the interval of change; identities remain independently checked. |
| A local artifact/run/rootfs child bind or remount introduces non-private propagation | Unique private observations for all three local roles after layout and at verification exclude those roles. A private root with a non-private local child separates this from a changed root. Invocation after-bind/after-remount observations separately identify a helper-time transition. |
| The propagation reason actually represents ambiguous duplicate entries | One exact entry at the failed role excludes ambiguity. Multiple entries with unique IDs distinguish distinct mounts from repeated or mixed IDs, without selecting a topmost entry or blaming the kernel. |
| The expected exact entry is absent because of a late removal or path/view mismatch | An exact entry at the failed role excludes absence. Zero exact entries distinguish normalized-only spelling from no normalized match. This does not identify a symlink target, prove a namespace mismatch, or distinguish removal from a wrong view. |

Startup retains fixed-size `enclaveStartup.storagePropagation`, schema version
1. `invocationLocation` is only `inside`/`outside`; `sourceBeforeBind` and
`destinationBeforeBind` are propagation classes of the most specific visible
covering mounts immediately before binding. An ambiguous covering mount or
stacked ancestor is `unknown`; this observation never authorizes selection
among stacked mounts.
`null` means unobserved. Pre-bind observations cannot exclude a subsequent race.

`mounts` has exactly fourteen fixed slots: the root after the private check;
root/artifacts/runs/rootfs after local layout binds; invocation before bind,
after bind, and after remount; and root/invocation/runs/rootfs/artifacts/snapshot
at verification. Each non-null slot is a compact four-element tuple:

| Tuple position | Codes |
|---|---|
| 0: exact entry count | `0` zero, `1` one, `2` multiple |
| 1: propagation | `0` private, `1` shared, `2` slave, `3` shared-slave, `4` unbindable, `5` unknown |
| 2: mount-ID relationship | `0` none, `1` unique, `2` repeated, `3` mixed |
| 3: path-match relationship | `0` exact, `1` normalized-only, `2` absent |

Thus `[1,1,1,0]` means one exact shared entry; `[2,5,1,0]` means multiple
distinct-ID exact entries with no single propagation class. The canonical
allowlist and legend live in `src/cloud-hypervisor/storage-propagation-schema.json`.
No IDs, paths, namespace identifiers, device numbers, sources, raw rows,
stderr, or filesystem content are exported. A normalized-only observation
does not weaken the exact-match guard.

The nested `storage-verification` checklist identifies journal identity,
mount-table read/observation, and allocation-root, invocation-state,
run-storage, rootfs-preparation, artifact-parent, and sealed-snapshot checks.
The snapshot check is `not-required` only while no sealed snapshot exists.
All applicable mount-role checks still require private propagation and the
original mount options. Every verified role's evidence is derived **before
the first role guard from the same single read used by all role guards**;
no second read can replace the failed observation. If journal identity fails
first, the verification slots are reset to null: prior phase evidence is not
evidence of the failed identity-check table. Each verification attempt clears
all six verification slots before reading, so an unreadable/malformed later
table cannot inherit a previous successful observation.

Evidence survives cleanup and omission of the duplicate active scope, is
deep-copied, and resets on a new startup/allocation. Compact tuples keep the
full 188-check catalog and both evidence records inside the 64 KiB
descriptor limit. When the total would exceed the bound, only the duplicate
active scope and then the optional fatal-message text are replaced/omitted;
the complete cumulative checklist and evidence remain. No guard, storage cap,
trust requirement, propagation operation, or cleanup policy is relaxed.

The opt-in Linux suite now varies the allocation parent and **separate
invocation destination** independently, inside disposable private namespaces.
This closes the earlier fixture gap that left the invocation destination under
a private namespace while varying only the allocation parent. These tests do
not run on macOS and are not guest acceptance.

### Private invocation state mount

The v0.28.44
[probe run 37576714531](https://github.com/github/gh-aw-firewall/actions/runs/37576714531)
failed only `storage-verification/invocation-state` with
`storage-mount-propagation`; cleanup passed. The evidence was
`invocationLocation: outside`, `sourceBeforeBind: private`,
`destinationBeforeBind: shared`, `invocationBeforeBind: [0,5,0,2]`, and one
exact shared invocation entry (`[1,1,1,0]`) after bind, after remount, and at
verification. Root, artifacts, runs, and rootfs were unique private entries
after layout and at verification. That supports the first hypothesis and
disproves the other four for this failure.

Production `mountTmpfs` therefore keeps the identity-journaled bind, then
re-verifies the journal and executes non-recursive
`mount --make-private <invocation-state>` before the restrictive remount.
`invocationAfterBind` still records the inherited class, while
`invocationAfterRemount` must be one exact private entry; otherwise setup
fails with `storage-mount-propagation` and ordinary journal cleanup unmounts
the captured identity. The shared destination's covering mount, the host
namespace, and every other mount are left unchanged. As with any bind beneath
a shared mount, the kernel may already have propagated a copy to destination
peers at bind time; those copies keep the shared parent's unmount propagation
and are not adopted or selected.

A failed mount command remains a tool failure: a nonzero exit is reported as
`command-failed`, while an execution error retains its allowlisted errno (for
example, `EPERM`). `storage-mount-propagation` specifically reports a mount
command that succeeds but leaves the invocation mount shared, including a
subsequent remount that re-shares it.

The opt-in Linux shared-destination cases now expect the invocation to be
shared after bind, private after remount and at verification, a single-entry
sealed snapshot, an unchanged shared destination, and successful allocation
cleanup. A new release and release-pinned environment probe are required to
establish whether live startup progresses beyond this guard.

Host-tool failures distinguish `tool-not-found`, unsafe ancestor/file
symlink, ownership, write permissions, file type, and allowlisted access
errno such as `EACCES`, `EPERM`, or `ENOTDIR`. Version checks distinguish
`version-format`, `version-mismatch`, execution errno, and `command-failed`.
Unsupported errors stay `unknown`: messages, stderr/stdout, PATH values,
paths, hostnames, credentials, and repository contents are never copied into
the public subcheck record. Ownership, executable, digest, attestation,
mount, and eligibility requirements are unchanged; no fallback is introduced.
Nested failures can mark both an aggregate gate and its more specific child.

The original admission error is still the no-fallback storage-provider error,
with its cause retained privately. Before these subchecks, that one error
collapsed all admission failures. Private-root mount isolation also runs under
`host-preflight` before admission. The `v0.28.38` environment probe's
`host-preflight` / `not-attempted` failure therefore establishes no gateway
request or guest execution and does not establish which host requirement
failed. There is no matching diagnosis-registry finding for its specific cause.
A future authorized release containing this change, followed by the same
release-pinned environment probe, is needed to obtain that evidence.

The gated privileged `host-probes` job also executes the same production
admission method through
`scripts/ci/cloud-hypervisor-enclave-host-preflight.js`. It emits a bounded
`AWF_HOST_PREFLIGHT_PROBE` with perspective `preflight-harness`, passes or
fails explicitly, and does not allocate storage, expose a listener, or boot a
VM. This separate read-only observation cannot prove AWF passed admission,
gateway readiness, or guest success. Local macOS tests exercise rejection
and injected Linux prerequisites, not live eligible-Linux/KVM/mount behavior.

The acceptance harness also distinguishes actual AWF host gateway readiness
from broker health and its own independent MCP requests. Bounded schema-2
startup diagnostics identify earlier preflight/artifact/storage/recovery stages,
explicitly not-attempted readiness, and allowlisted DNS, connectivity, HTTP,
protocol, or readiness-deadline failures. A successful AWF initialize and exact
tools proof and complete startup checklist emit `AWF_HOST_GATEWAY_READINESS`
before harness requests begin (older records without a checklist retain their
handshake-only semantics).
This is a host-to-loopback Docker gateway observation, not CH guest DNS or
data-plane evidence. See [diagnostic fields and bounds](INTEGRATION-TESTS.md#unified-enclave-coverage).
The cause of the `v0.28.36` pre-broker exit remains unknown; immutable releases
cannot receive these diagnostics, and an authorized future release and eligible
live run are required to establish it.

### Pre-broker exit evidence

The `v0.28.45` probe
([run 37637164901](https://github.com/github/gh-aw-firewall/actions/runs/37637164901))
exited with code 1 before the broker started, with
`logInspection: unavailable` and no structured record. Five hypotheses remain,
and each has a field that can rule it out:

| Hypothesis | Eliminating evidence |
| --- | --- |
| H1: AWF cleanup removes `awf-work` (and the record within it) after writing | `AWF_STARTUP_EXIT.recordAfterCleanup`, `evidence.record.final` and `source: cached` |
| H2: The record exceeded the former 16 KiB writer bound and was skipped | `AWF_STARTUP_EXIT.recordWrite` / `lastProgressWrite`, `evidence.record.size` |
| H3: `--build-local` compose output pushed stderr past the 64 KiB reader bound | `evidence.stderr.inspection` / `size` |
| H4: Inherited descendant writers kept stderr unstable | `evidence.stderr.attempts` and `unstable` |
| H5: The failure is in a stage or check without a mapped category | `AWF_STARTUP_EXIT.stage`, `failedCheck`, `containersStarted`, `elapsed` |

The `v0.28.46` probe
([run 37649953345](https://github.com/github/gh-aw-firewall/actions/runs/37649953345))
confirmed H1 and H3 and ruled out H2 and H4. For H5, it located the failure:
host storage and infrastructure passed, and the first gateway `initialize`
returned HTTP 502. That 502 came from the public probe's gateway fixture, which
returned a permanent 502 while `awf-enclave-mcp` was still unreachable. The
fixture now matches mcpg's late-backend contract: it returns
`503 {"error":"backend_unavailable","retryable":true}` until the backend
responds, so AWF retries within `AWF_ENCLAVE_MCP_READINESS_TIMEOUT_MS`.
Invalid or oversize backend responses remain a permanent 502.

Limits were raised to reduce truncation:

- The writer's record bound is now 64 KiB. Writer outcomes are reported as
  `written`, `oversize`, `unsafe-target`, `io-error`, `error`, or
  `not-attempted` instead of being skipped silently.
- The harness reads records up to 64 KiB. It scans up to 8 MiB of stderr in
  full and the stable final 1 MiB of larger files (`tail`). Each read is
  retried up to five times on the same inode; a replaced pathname reports
  `replaced` and is never read.
- During broker polling, the harness caches the last validated record. A record
  deleted by cleanup is still classified, with `source: cached`.

For runs with enclaves enabled, AWF writes a fixed-code `AWF_STARTUP_EXIT` line
to stderr even with `--log-level error`: once before cleanup (`pending`) and
again after it. The harness accepts the last marker only if its exact key set
and every enumerated value validate; `failedCheck` must name a check in the
startup schema. The harness prints a second line, `AWF_HOST_STARTUP_EVIDENCE`,
that contains only buckets, enums, and counters. Neither line includes
messages, paths, or identifiers.

## Troubleshooting

### Preflight rejects the host

Confirm the job runs on the selected Ubuntu x86_64 runner profile and that
KVM is usable:

```bash
uname -m
test -r /dev/kvm && test -w /dev/kvm
stat -c '%A %U %G %n' /dev/kvm
```

For self-hosted jobs, invoke AWF directly and check the
[runner requirements](cloud-hypervisor-runner-guide.md) rather than changing
runner metadata or disabling any preflight check.

### Inspect preserved resources

Run with `--keep-containers`, then inspect the namespace and interfaces:

```bash
sudo ip netns list | grep '^awfvm-'
sudo ip -o link show | grep -E ' (vmh|vmn|vmt)[0-9a-f]{12}[:@]'
sudo nft list ruleset
```

Inspect preserved workspace data under
`<workDir>/microvm-images/<runId>/` and VMM diagnostics under the run's
preserved log directory. `confinement.json` contains the production
post-launch verification evidence captured before `vm.create`.

:::caution
Preserved namespaces and processes continue consuming host resources. Remove
them only after collecting the diagnostics you need.
:::

### Guest network readiness timeout

If the guest network readiness check times out (error:
`guest-network-not-ready`), loopback or the configured guest interface,
address, and default route did not become ready before the bounded phase
timeout. AWF cleans up and recreates the Cloud Hypervisor VM up to two times,
with 5-second and 10-second delays, before failing. The wrapped command is
never dispatched during these recovery attempts.

1. **Guest image mismatch** — The guest supervisor contract requires loopback to be brought up before opening the VSOCK listener. A mismatched or incompatible guest image may violate this ordering.
2. **Host system issue** — Delays in kernel, KVM, interface, address, or route initialization may exhaust all automatic recovery attempts.
3. **Supervisor crash** — The guest supervisor may have crashed before initializing networking. Check preserved guest logs under `<workDir>/microvm-images/<runId>/` for supervisor output.

Each failed attempt preserves diagnostics under
`<workDir>/diagnostics/cloud-hypervisor/boot-attempt-<n>/` (or the equivalent
`auditDir` path). Verify the recorded interface and route state, guest image
digest, and supervisor version before retrying the AWF invocation.

### Guest cannot reach Squid or the API proxy

Check the namespace nftables rules, TAP state, and Squid/API proxy health. The
guest must not have a direct route to the internet; fixing connectivity by
loosening the default-deny policy would break the security boundary.
Squid, API proxy, and topology-peer probes retry independently inside the same
VM; an exhausted transient failure then enters the bounded pre-agent boot
recovery described above.

### VMM boot fails with TAP permission errors

Verify the TAP was pre-created with the VMM uid/gid and `vnet_hdr` in the
expected namespace, `/dev/net/tun` is accessible, and the Landlock allowlist
includes `/sys/class/net/<tapName>/tun_flags` read-only. Do not grant
`CAP_NET_ADMIN`; the VMM capability sets must remain empty.

## Related documentation

- [Architecture](./architecture.md)
- [Integration tests](./INTEGRATION-TESTS.md)
- [Configuration specification](./awf-config-spec.md)
- [Docker Sandboxes integration](./sbx-integration.md)
- [gVisor integration](./gvisor-integration.md)
