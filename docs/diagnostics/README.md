# AWF Diagnosis Registry

This directory is the **canonical, versioned home of AWF diagnosis knowledge**.
Every diagnosis producer (agents, skills, maintenance workflows) reads from and
proposes changes to the records here through the same primitives.

Start here when you have an AWF error, a failing run URL, or a symptom.

## Contents

| File | Purpose |
|---|---|
| [`schema.json`](./schema.json) | Validated schema for a single finding record |
| [`findings/`](./findings) | Canonical machine-readable records, grouped by boundary |
| [`patterns.md`](./patterns.md) | The observe → classify → verify → propose → review → publish protocol |
| [`agent-playbook.md`](./agent-playbook.md) | Authored diagnosis procedure (never generated) |

Generated consumers (do not edit by hand — run `npm run diagnostics:render`):

- `.github/workflows/shared/diagnosis-findings.md` — gh-aw runtime-importable catalog
- `.github/agents/diagnose-awf.md` — portable agent artifact for use without a clone
- the index section of this README

## Routing by boundary

| Boundary | Use when | Specialist references |
|---|---|---|
| `runner` | ARC/DinD, self-hosted, GHES/GHEC runner and daemon problems | [`self-hosted-failure-modes.md`](../../.github/workflows/shared/self-hosted-failure-modes.md), [`docs/arc-dind.md`](../arc-dind.md) |
| `runtime` | Container runtime, chroot, gVisor/Kata, Cloud Hypervisor and enclave startup/storage/cleanup | [`docs/gvisor-integration.md`](../gvisor-integration.md), [`docs/cloud-hypervisor-foundation.md`](../cloud-hypervisor-foundation.md), [`docs/compatibility.md`](../compatibility.md) |
| `network` | Squid denials, DNS, egress and proxy behaviour | [`docs/egress-filtering.md`](../egress-filtering.md), [`debug-firewall` skill](../../.github/skills/debug-firewall/SKILL.md) |
| `auth` | Provider credentials, api-proxy, enterprise Copilot, OIDC | [`docs/auth-matrix.md`](../auth-matrix.md), [`docs/authentication-architecture.md`](../authentication-architecture.md) |
| `ci` | GitHub Actions, gh-aw compile/safe-output failures | [`debugging-workflows` skill](../../.github/skills/debugging-workflows/SKILL.md) |
| `security` | Suspected isolation or credential-boundary regression | [`docs/security.md`](../security.md) — route to security review, never to a bypass |

`docs/auth-matrix.md` stays authoritative for supported auth combinations and
`docs/compatibility.md` for supported platforms. Findings link to them and
describe failures and probes rather than copying those matrices. Code and tests
on the default branch remain authoritative for actual AWF behaviour.

Per-run logs, cache-memory, and incident reports are **evidence**, not competing
sources of truth.

## Enclave startup diagnosis

Enclave-enabled AWF runs publish the always-on, versioned
`enclaveStartup.startupChecks` checklist before primary-agent startup. Start
with the failed `scope/check-id` and its allowlisted reason; retain earlier
passed checks and later `not-attempted` checks as evidence, not inferred
success. The common checklist spans runtime/storage preparation, network
enforcement, infrastructure service startup, and real gateway connectivity and
protocol checks; Cloud Hypervisor adds its trusted host and bounded storage
prerequisites. Only explicitly optional, disabled features are `not-required`.
`startupChecks.ready` requires all applicable checks to pass.

The [standard checklist contract and extension
rules](../cloud-hypervisor-foundation.md#standard-enclave-startup-checklist)
describe the canonical check catalog, origin instrumentation, safe output,
and regression requirements. Extend that catalog and its tests when adding a
startup prerequisite; do not invent parallel diagnostic-only checks. An
unknown reason still needs evidence before becoming a finding in this registry.
Host-to-gateway readiness does not prove guest execution or guest connectivity;
the separate CI admission probe's `preflight-harness` perspective cannot prove
an `awf-host` check passed.

For Cloud Hypervisor, a failed `bounded-runtime/artifact-snapshot` is host
artifact preparation, not a guest network failure. Read the corresponding
`artifact-snapshot` copy/mode/identity/bind/remount/sealed-storage subcheck,
then the nested `storage-mount-capture` path/read/parse/match/filesystem/source
and journal-commit checks when capture fails. Retain `bounded-cleanup`
evidence separately. An rsync partial-transfer
or file-I/O reason does not prove storage exhaustion; logical release image
sizes do not measure sparse allocation. Unknown reasons remain unknown until
the failed operation supplies discriminating evidence. No new root-cause
finding is asserted for a generic v0.28.39/v0.28.40 snapshot error without its
discriminating operation evidence. Later mount evidence and source fixes are
captured by **RT-002**; explicit verification-copy ENOSPC is **RT-003**, not a
retroactive diagnosis of every earlier rsync failure.

If capture reports `storage-mount-multiple`, inspect the bounded
`enclaveStartup.mountTopology` before/after evidence and wrapper bind-call
bucket. Distinct mount IDs differ from repeated rows; local overlapping peers
differ from peers visible outside the allocation. An absent visible peer does
not prove absence in another namespace. The
[topology interpretation contract](../cloud-hypervisor-foundation.md#snapshot-bind-topology-evidence)
states which observations can eliminate each hypothesis without assuming a
root cause or changing propagation.

Newer production storage establishes an invocation-scoped private propagation
boundary before any child bind. Check `storage-propagation-set` and
`storage-propagation` in the active bounded scope; neither can be skipped.
`storage-mount-propagation` denotes an observed missing/ambiguous or non-private
mount, not permission to select a topmost duplicate. See the
[private allocation contract](../cloud-hypervisor-foundation.md#private-invocation-allocation-propagation).
The fix does not change host-wide propagation or relax recovery identity checks.

A post-startup Cloud Hypervisor enclave launch failure needs the protected
`diagnostics/cloud-hypervisor/host-executor/` invocation snapshot, not only the
MCP container's startup log classification. Read its first `failure` and
separate `cleanupFailure`, cumulative catalog checks, and sequence ordering.
The durable recovery-journal copy survives invocation teardown; host shutdown
exports it even if cleanup rejects. See the
[host-executor evidence contract](../cloud-hypervisor-foundation.md#host-executor-invocation-evidence).
An `unknown` category/code remains unknown; this instrumentation asserts no
new root-cause finding.

A later `storage-verification` failure is not evidence that snapshot binding was
attempted. Read its journal/read/observation and fixed mount-role checks, then
`enclaveStartup.storagePropagation`. The compact observations distinguish a
non-private mount from a missing or ambiguous exact match. The
[post-bind investigation contract](../cloud-hypervisor-foundation.md#post-bind-storage-propagation-evidence)
documents the tuple legend and five falsifiable hypotheses, including the
separate invocation destination outside the private allocation. No registry
finding should be selected from that aggregate reason alone. The later
[v0.28.44 observation and merged fix](https://github.com/github/gh-aw-firewall/pull/9536)
isolated `invocation-state`: a private source bound beneath a shared external
destination yielded one exact shared entry while the other roles stayed private.
**RT-002** records both this invocation-mount fix and the earlier
[allocation fix](https://github.com/github/gh-aw-firewall/pull/9530).
Current source privatizes the identity-captured invocation bind before remount;
it does not change host-wide propagation or weaken identity/cleanup checks.
Historical immutable assets remain unchanged, and source regression coverage
does not establish a fixed release tag or live guest acceptance.

For eligible, positively verified static public-only default Docker or attested
Cloud Hypervisor enclaves, start with the protected `diagnostics.json` invocation
envelope and its runtime, stage, failure, workload-stop proof, and stream
availability. Read bounded operation `stages`, the original `primaryFailure`,
and separate `cleanupFailure`; a succeeded observation is not necessarily
successful workload execution. `stdout.log`, `stderr.log`, and `enclave-session.log` are bounded,
credential-redacted host-only evidence, not canonical results or ordinary audit
artifacts. Setup failure can precede any workload exit code or session; explicit
missing/unavailable evidence must not be interpreted as success. Check retention
and cleanup failures separately. Top-level `enclaveDebugPublic: false` opts out;
private, mixed, dynamic, custom-image and unsupported-runtime scopes cannot opt
in. See [protected paths and controlled sharing](../cloud-hypervisor-foundation.md#public-fixture-enclave-debugging);
never upload the whole host-state, work, journal, or proxy-log tree.

When Docker cleanup cannot prove removal, the protected envelope may retain
host-only operation metadata with `workloadStopped: false`,
`stopProof: unavailable`, and all streams `unavailable`. This is not a workload-stop or
cleanup proof: source storage and recovery journals remain protected, and AWF
must still fail finalization. Read `primaryFailure` separately from
`cleanupFailure`; neither absent streams nor a created container's default exit
status identifies the workload outcome. Docker verification requires the exact
audited supervisor capability set; coding engines still run non-root without
capabilities.

For an eligible attested, static public-only Cloud Hypervisor enclave, additionally inspect
the protected run-cumulative `enclave-proxy-events.jsonl` and closed-vocabulary
`enclave-proxy-container.log`, separately from per-invocation `enclave-session.log`.
Proxy projections are retained under the run's protected journal identity even
when no invocation debug directory exists. Raw dedicated-proxy stdout/stderr is not
published because it can include credentials and prompts.
Distinguish an observed local rejection from an upstream non-2xx; missing
request accounting or token records does not prove the client made no request.
The primary agent's `api-proxy-logs` do not diagnose the dedicated enclave
proxy. Check collection status separately from the original invocation and
cleanup failures. Public visibility permits protected retention under the
explicit disclosure policy, not unrestricted publication; private, mixed, and
dynamic scopes must not expose these records. The 403 in smoke run
39192139592 has no established canonical diagnosis finding.

For agent-enclave upstream 401s, read the projected `copilot_auth_diagnostic`
fields before attributing failure to the credential. They distinguish selected
credential source/family, effective target and endpoint, actual Authorization
shape and injection match, integration attribution, and fixed upstream rejection
classes, without publishing credential or provider text. The
[five authentication hypotheses and elimination limits](../cloud-hypervisor-foundation.md#distinguishing-agent-enclave-authentication-failures)
describe the evidence contract. A generic 401 cannot establish expiry,
revocation, missing scope, or policy as the cause; unknown and incomplete evidence
must remain unknown. Run 39697934942 has no established registry finding.

For current public-fixture regressions, first separate ordinary-workflow
admission (**CI-003**), AWF-host gateway handshake (**CI-002**), rootfs copy
capacity (**RT-003**) and transcript-writer setup (**RT-004**). These are different
stages and evidence contracts. A preflight session-log failure is not an engine
exit, inference failure or bad provider key. The collector's `startup.json`
retains the startup checklist and early-failure classification independently of
invocation journals and `collection-status.txt`; it may omit topology/propagation
fields available in the owning host's bounded startup-error descriptor. Do not
upload raw host-state trees to fill that gap.

## Maintenance and reviewed evidence

The daily **Runtime and Enclave**, **Network**, and **CI and Integration Doctor
Updaters** complement the existing **Auth** and **Runner Doctor Updaters**.
All five import the same intake/verification contract, use complete merged-PR
enumeration plus supplemental issue searches, persist per-workflow review
receipts, and catch up older seven-day windows back to repository creation.
`diagnosis-intake` artifacts expose unclassified/deferred changes and cursors;
retrieval completion is not diagnosis review completion. See
[`patterns.md`](./patterns.md) for cache loss, backlog, publication and safety
rules. CI Doctor remains an incident investigator; security remains a restricted
human/security-review lane, with no automatic canonical security editor.

The read-only **Diagnosis Freshness** workflow checks real calendar dates and
generated parity on relevant PRs, and checks review deadlines weekly and on
manual invocation. Overdue records fail with a JSON artifact/step summary naming
their owner; dates are never automatically extended. `reviewBy` is inclusive in
UTC, and superseded records are excluded from deadline alerts.

### Review snapshot: 2026-12-12 (ci)

Reviewed against default-branch source revision `3cc5d21`. CI-002, CI-003,
CI-004, CI-005 and CI-006 were overdue (`reviewBy` 2026-12-09); their cited
code, tests and probe fields were re-confirmed (for example the
`enclaveStartup` diagnostic, regional OIDC endpoint validation, the
`AWF-REGRESSION-COMPLETE` marker, and `claudeStartupFailure` classification),
so only `reviewBy` moved to 2027-06-12. Status, version scope (`unknown`) and
probes are unchanged. Backing tests: `src/enclave/gateway.test.ts`,
`src/enclave/github-gateway.test.ts`, `src/cloud-hypervisor/runtime-validation.test.ts`,
`src/enclave/claude-unattended.test.ts`,
`src/enclave/agent-entrypoint-engine-policy.test.ts`,
`src/enclave/agent-entrypoint-stream.test.ts`,
`src/enclave/agent-entrypoint-output-ownership.test.ts`,
`src/enclave/agent-entrypoint-transcript-redaction.test.ts`,
`scripts/ci/enclave-agent-regression.test.ts`,
`scripts/ci/collect-enclave-smoke-debug.test.ts`,
`scripts/ci/collect-agent-regression-evidence.test.ts` and
`scripts/ci/agent-runtime-regression.test.ts`. The CI intake batch of merged
PRs was not reviewed in this run because PR-content reads were
integrity-filtered; it remains pending in the `diagnosis-intake` artifact.

### Review snapshot: 2026-12-17 (network)

Reviewed against default-branch source revision `754d1a9`. Added NET-012
(merged [#13368](https://github.com/github/gh-aw-firewall/pull/13368), lowercase
`http_proxy` for network-isolated Compose agents, backed by
`src/services/agent-environment/proxy-environment.ts` and
`src/services/agent-environment-proxy.test.ts`) and NET-013 (merged
[#13333](https://github.com/github/gh-aw-firewall/pull/13333), non-TLS CONNECT
deny with scoped API sidecar and HTTPS OTLP exceptions, backed by
`src/squid/port-acl-sections.ts`, `src/squid/config-sections.test.ts` and
`src/squid/policy-manifest.test.ts`). Fixed release versions remain `unknown`.
Both records are due for evidence review on 2027-06-17. Existing NET-001 to
NET-011 had no overdue `reviewBy`.

### Review snapshot: 2026-12-10 (network)

Reviewed against default-branch source revision
`5afc737`. NET-002, NET-003 and NET-004 were overdue (`reviewBy` 2026-12-09);
their claims were re-confirmed in code and tests, so only `reviewBy` moved to
2027-06-10. Status, version scope (`unknown`) and probes are unchanged.
Backing tests: `src/squid/config-sections.test.ts`,
`src/host-iptables-shared.test.ts`, `src/squid/api-proxy-upstreams.test.ts` and
`src/trusted-service.test.ts` (146 passing). The network intake batch of merged
PRs was not reviewed in this run; it remains pending in the `diagnosis-intake`
artifact.

### Review snapshot: 2026-11-09

Reviewed against default-branch source revision
`3fb6affe7ebf6a0a5508409d3fe58738ed1b02e0`; this is a targeted refresh, not a
claim that every legacy runner lesson or all 13 original records were reviewed.
New/changed records below are due for evidence review on 2026-12-09.
`fixed` denotes verified current-source corrections; fixed release versions
remain `unknown` unless independently established.

| Findings | Evidence reviewed and correction |
|---|---|
| RT-002 | Merged [#9530](https://github.com/github/gh-aw-firewall/pull/9530) / [#9536](https://github.com/github/gh-aw-firewall/pull/9536), `trusted-enclave-storage.ts` and its unit/Linux integration cases: allocation and separate invocation-destination propagation are distinct. |
| RT-003 | Merged [#11239](https://github.com/github/gh-aw-firewall/pull/11239), artifact preflight, host executor and storage-profile tests: 4 GiB host verification domain, per-role copy release, explicit `rootfs-copy` ENOSPC. |
| RT-004 | Merged [#11275](https://github.com/github/gh-aw-firewall/pull/11275), invocation staging, entrypoint and supervisor session-log tests: trusted transcript writer is distinct from non-root engine identity. |
| NET-003 | Merged [#10776](https://github.com/github/gh-aw-firewall/pull/10776), exact Squid upstream ACLs and target-port tests: explicit custom ports survive routing without broadening agent policy. |
| NET-004 | Agent iptables, entrypoint and core-environment code: raw TLS DNAT is not CONNECT; configure the client's explicit proxy rather than bypassing it. |
| AUTH-004 | Merged [#10495](https://github.com/github/gh-aw-firewall/pull/10495), API-proxy service configuration and Compose tests: healthy Squid precedes primary proxy OIDC initialization. |
| CI-002 | Merged [#9488](https://github.com/github/gh-aw-firewall/pull/9488), gateway and GitHub-gateway tests plus integration contract: bounded retryable backend unavailability is not arbitrary protocol/auth failure. |
| CI-003 | Merged [#11223](https://github.com/github/gh-aw-firewall/pull/11223), ordinary-workflow admission and runtime-validation regressions: regional OIDC endpoints and finite rejection reasons, without token probes. |
| CI-004 | Merged [#11194](https://github.com/github/gh-aw-firewall/pull/11194), regression finalization gates and collector projection tests: validated invocation results are separate from post-success audit/cleanup failures, with audit retained outside the AWF work directory. |
| CI-005 | Merged [#11158](https://github.com/github/gh-aw-firewall/pull/11158) / [#11191](https://github.com/github/gh-aw-firewall/pull/11191), regression evidence collector and host/guest harness tests: standalone completion-marker evidence and persisted Codex routing audit are independently classified. |
| CI-006 | Merged [#11222](https://github.com/github/gh-aw-firewall/pull/11222), Claude unattended policy and enclave session-diagnostics tests: invalid startup options retain a finite classification in protected diagnostics without raw stderr. |
| CI-008 | Merged [#11317](https://github.com/github/gh-aw-firewall/pull/11317) / [#11318](https://github.com/github/gh-aw-firewall/pull/11318) / [#11314](https://github.com/github/gh-aw-firewall/pull/11314), [#11311](https://github.com/github/gh-aw-firewall/pull/11311) / [#11383](https://github.com/github/gh-aw-firewall/pull/11383), [#11473](https://github.com/github/gh-aw-firewall/pull/11473) / [#11569](https://github.com/github/gh-aw-firewall/pull/11569), smoke image-preparation, installer-retry and published-release patch tests: pre-agent setup failures are classified by step (prepared images, installer download, published-release image mode) and are distinct from engine exit or provider failures. |
| A4, RT-001, NET-002 | Corrected misleading probes: an Alpine probe container does not identify daemon libc; daemon default does not establish explicit runtime selection; chroot DNS and transient Squid failures need distinct checks. Current `config-sections.ts` uses a 10-second DNS timeout, not the 5 seconds in historical [#8171](https://github.com/github/gh-aw-firewall/pull/8171). |

## Agent entry point

Agents should load [`.github/skills/diagnose-awf/SKILL.md`](../../.github/skills/diagnose-awf/SKILL.md).
Without a clone, use the portable artifact
[`.github/agents/diagnose-awf.md`](../../.github/agents/diagnose-awf.md) — prefer
a tag or commit matching your AWF version.

## Tooling

```bash
npm run diagnostics:validate                       # schema, IDs, provenance, safety
npx tsx scripts/diagnostics/cli.ts search "TCP_DENIED" --boundary network
npm run diagnostics:render                         # regenerate all consumers
npm run diagnostics:check                          # fail if generated output is stale
npm run diagnostics:freshness                      # overdue owner/record JSON; exit 1 if overdue
npm run diagnostics:freshness -- --as-of 2026-11-09 # reproducible UTC deadline check
```

## Index

<!-- BEGIN GENERATED: docs/diagnostics/findings -->

| Finding | Boundary | Title | Status | Record |
|---|---|---|---|---|
| A1 | runner | Bind-mounted files are missing inside containers on ARC / DinD split filesystems | workaround | [`findings/runner/A1.json`](./findings/runner/A1.json) |
| A28 | runner | ARC/DinD streaming logs target a read-only parent mount | workaround | [`findings/runner/A28.json`](./findings/runner/A28.json) |
| A29 | runner | ARC/DinD api-proxy token-usage log not found at /tmp/gh-aw | workaround | [`findings/runner/A29.json`](./findings/runner/A29.json) |
| A30 | runner | ARC/DinD startup aborts on an optional NODE_EXTRA_CA_CERTS path not staged in the chroot | fixed | [`findings/runner/A30.json`](./findings/runner/A30.json) |
| A31 | runner | Host TMPDIR discarded by --env-all can redirect Copilot session state outside /tmp/gh-aw on ARC/DinD | fixed | [`findings/runner/A31.json`](./findings/runner/A31.json) |
| A32 | runner | Launch aborts validating opt-in runner.actions defaults | workaround | [`findings/runner/A32.json`](./findings/runner/A32.json) |
| A33 | runner | Squid runs out of memory at startup on DinD with a very high open-files limit | fixed | [`findings/runner/A33.json`](./findings/runner/A33.json) |
| A4 | runner | capsh, /bin/bash, or node missing inside the DinD chroot | workaround | [`findings/runner/A4.json`](./findings/runner/A4.json) |
| B36 | runner | setup-uv paths under RUNNER_TEMP are unwritable with --env-all | fixed | [`findings/runner/B36.json`](./findings/runner/B36.json) |
| B37 | runner | No-sudo self-hosted VM blocked by gh-aw compiler and setup commands | unresolved | [`findings/runner/B37.json`](./findings/runner/B37.json) |
| B38 | runner | Claude Code apiKeyHelper exits 127 in chroot because config references the host path | fixed | [`findings/runner/B38.json`](./findings/runner/B38.json) |
| B39 | runner | Rootless Docker sub-UID mapping may block agent input access and audit redaction | needs-evidence | [`findings/runner/B39.json`](./findings/runner/B39.json) |
| B40 | runner | Explicit network isolation rejects an IPv6-loopback DIFC proxy host before the agent starts | fixed | [`findings/runner/B40.json`](./findings/runner/B40.json) |
| B41 | runner | WSL2 startup rejects duplicate identical host mounts under /usr/lib/wsl/drivers | fixed | [`findings/runner/B41.json`](./findings/runner/B41.json) |
| B42 | runner | Packaged AWF mistakes its snapshot for a recursive mount | fixed | [`findings/runner/B42.json`](./findings/runner/B42.json) |
| B43 | runner | Copilot shim overlay drops existing absolute symlinks | fixed | [`findings/runner/B43.json`](./findings/runner/B43.json) |
| B44 | runner | Diagnostic logs lost when --audit-dir is on a different filesystem | fixed | [`findings/runner/B44.json`](./findings/runner/B44.json) |
| B45 | runner | Generated chroot hosts file unreadable by the agent under restrictive umask | fixed | [`findings/runner/B45.json`](./findings/runner/B45.json) |
| C11 | runner | GHE.com installs fail with 401 when public github.com release and attestation lookups carry an enterprise token | fixed | [`findings/runner/C11.json`](./findings/runner/C11.json) |
| D17 | runner | Self-hosted Cloud Hypervisor / NVX run stops at the shared host preflight | workaround | [`findings/runner/D17.json`](./findings/runner/D17.json) |
| D18 | runner | Concurrent Cloud Hypervisor startups race to recover a vanished record | fixed | [`findings/runner/D18.json`](./findings/runner/D18.json) |
| D19 | runner | Cloud Hypervisor stale VMM account deletion failure leaves the runner without /dev/kvm access | fixed | [`findings/runner/D19.json`](./findings/runner/D19.json) |
| D20 | runner | Pending Cloud Hypervisor enclave journal blocks startup after a host reboot | fixed | [`findings/runner/D20.json`](./findings/runner/D20.json) |
| RT-001 | runtime | Alternative container runtime rejects the AWF agent container configuration | needs-evidence | [`findings/runtime/RT-001.json`](./findings/runtime/RT-001.json) |
| RT-002 | runtime | Cloud Hypervisor enclave storage inherits shared mount propagation | fixed | [`findings/runtime/RT-002.json`](./findings/runtime/RT-002.json) |
| RT-003 | runtime | Shared enclave rootfs exceeds the host verification storage ceiling | fixed | [`findings/runtime/RT-003.json`](./findings/runtime/RT-003.json) |
| RT-004 | runtime | Cloud Hypervisor enclave transcript writer fails session-log preflight | fixed | [`findings/runtime/RT-004.json`](./findings/runtime/RT-004.json) |
| RT-005 | runtime | JVM HTTPS fails after the chroot CA overlay hides Adoptium or Debian JDK cacerts targets | fixed | [`findings/runtime/RT-005.json`](./findings/runtime/RT-005.json) |
| RT-006 | runtime | ARC DinD agent startup aborts on an inherited NODE_EXTRA_CA_CERTS path absent from the chroot | fixed | [`findings/runtime/RT-006.json`](./findings/runtime/RT-006.json) |
| RT-007 | runtime | Host TMPDIR is filtered when forwarding the environment into the sandbox | workaround | [`findings/runtime/RT-007.json`](./findings/runtime/RT-007.json) |
| RT-008 | runtime | Private host socket isolation fails closed on unsupported runtime topology | unresolved | [`findings/runtime/RT-008.json`](./findings/runtime/RT-008.json) |
| RT-009 | runtime | Root-owned ~/.gradle blocks the Gradle wrapper lock on fresh agent homes | fixed | [`findings/runtime/RT-009.json`](./findings/runtime/RT-009.json) |
| RT-010 | runtime | pnpm from pnpm/action-setup is not visible inside the Compose agent sandbox | workaround | [`findings/runtime/RT-010.json`](./findings/runtime/RT-010.json) |
| RT-011 | runtime | Chromium Crashpad fails when the agent config home is read-only | fixed | [`findings/runtime/RT-011.json`](./findings/runtime/RT-011.json) |
| RT-012 | runtime | Claude apiKeyHelper exits 127 in chroot when the config keeps a host-only helper path | needs-evidence | [`findings/runtime/RT-012.json`](./findings/runtime/RT-012.json) |
| RT-013 | runtime | Self-hosted Cloud Hypervisor run stops at host preflight instead of falling back to Docker | needs-evidence | [`findings/runtime/RT-013.json`](./findings/runtime/RT-013.json) |
| RT-014 | runtime | Cloud Hypervisor server or browser VM startup failure crashes AWF with an unhandled vsock stream error | fixed | [`findings/runtime/RT-014.json`](./findings/runtime/RT-014.json) |
| RT-015 | runtime | Enclave backend differs from the primary sandbox backend; a default HTTP server enclave rejects a Docker primary | workaround | [`findings/runtime/RT-015.json`](./findings/runtime/RT-015.json) |
| RT-016 | runtime | Agent HOME bind becomes read-only when a protected executable directory is missing | fixed | [`findings/runtime/RT-016.json`](./findings/runtime/RT-016.json) |
| RT-017 | runtime | Agent entrypoint exits before the command when the sandbox /tmp is not writable | fixed | [`findings/runtime/RT-017.json`](./findings/runtime/RT-017.json) |
| RT-018 | runtime | Compose rejects the agent volumes as non-unique when a mount is passed with and without the /host prefix | fixed | [`findings/runtime/RT-018.json`](./findings/runtime/RT-018.json) |
| RT-019 | runtime | Testcontainers enclave rejects image builds: builds:true fails preflight and /build is denied by the broker | workaround | [`findings/runtime/RT-019.json`](./findings/runtime/RT-019.json) |
| RT-020 | runtime | Docker agent is stopped (exit 143) after JWT-shaped text such as a signed URL appears in its output | workaround | [`findings/runtime/RT-020.json`](./findings/runtime/RT-020.json) |
| NET-001 | network | Squid denies a request because the domain is not in the allowlist | workaround | [`findings/network/NET-001.json`](./findings/network/NET-001.json) |
| NET-002 | network | DNS resolution fails because the resolver is not in the trusted DNS server list | workaround | [`findings/network/NET-002.json`](./findings/network/NET-002.json) |
| NET-003 | network | Custom provider upstream port is lost or rejected by Squid | fixed | [`findings/network/NET-003.json`](./findings/network/NET-003.json) |
| NET-004 | network | Proxy-unaware HTTPS client sends raw TLS to the forward proxy | workaround | [`findings/network/NET-004.json`](./findings/network/NET-004.json) |
| NET-005 | network | Published host-service port is rejected after Docker DNAT despite --allow-host-service-ports | fixed | [`findings/network/NET-005.json`](./findings/network/NET-005.json) |
| NET-006 | network | awf-net subnet collides with host or cluster DNS resolver or routes | workaround | [`findings/network/NET-006.json`](./findings/network/NET-006.json) |
| NET-007 | network | Compose refuses to start because a leftover awf-net belongs to another project | fixed | [`findings/network/NET-007.json`](./findings/network/NET-007.json) |
| NET-008 | network | Denied hostname lookups reach the resolver because a Squid IP exception resolves names | fixed | [`findings/network/NET-008.json`](./findings/network/NET-008.json) |
| NET-009 | network | Network-isolation egress fails with HIER_NONE after the host accepts Tailscale routes | workaround | [`findings/network/NET-009.json`](./findings/network/NET-009.json) |
| NET-010 | network | Domain allowlist entry rejected before startup | workaround | [`findings/network/NET-010.json`](./findings/network/NET-010.json) |
| NET-011 | network | awf-net remains after teardown because a topology-attached peer is still connected | fixed | [`findings/network/NET-011.json`](./findings/network/NET-011.json) |
| NET-012 | network | Plain-HTTP curl or wget fails in a network-isolated Compose agent because lowercase http_proxy is unset | fixed | [`findings/network/NET-012.json`](./findings/network/NET-012.json) |
| NET-013 | network | CONNECT to a non-TLS port is denied by Squid | workaround | [`findings/network/NET-013.json`](./findings/network/NET-013.json) |
| NET-014 | network | DNS fails in legacy-security mode with --dns-over-https because iptables-init omits the DoH flag | fixed | [`findings/network/NET-014.json`](./findings/network/NET-014.json) |
| NET-015 | network | HTTPS-only allowlist entry is terminated or denied under --ssl-bump | fixed | [`findings/network/NET-015.json`](./findings/network/NET-015.json) |
| AUTH-001 | auth | Enterprise or Business Copilot target rejects the Authorization header prefix | fixed | [`findings/auth/AUTH-001.json`](./findings/auth/AUTH-001.json) |
| AUTH-002 | auth | API-proxy OIDC mode is configured but the Actions token request variables are missing | workaround | [`findings/auth/AUTH-002.json`](./findings/auth/AUTH-002.json) |
| AUTH-003 | auth | gh-aw-launched HTTP MCP GitHub server fails the OIDC boundary check | workaround | [`findings/auth/AUTH-003.json`](./findings/auth/AUTH-003.json) |
| AUTH-004 | auth | Primary API-proxy OIDC initialization races Squid readiness | fixed | [`findings/auth/AUTH-004.json`](./findings/auth/AUTH-004.json) |
| AUTH-005 | auth | API-proxy refuses an upstream response it cannot safely inspect for credential echoes | workaround | [`findings/auth/AUTH-005.json`](./findings/auth/AUTH-005.json) |
| AUTH-006 | auth | Copilot /v1/decisions rejects a personal access token with a plain-text HTTP 400 | workaround | [`findings/auth/AUTH-006.json`](./findings/auth/AUTH-006.json) |
| AUTH-007 | auth | Config-file apiProxy.auth.provider rejects openai although the runtime supports OpenAI native WIF | unresolved | [`findings/auth/AUTH-007.json`](./findings/auth/AUTH-007.json) |
| AUTH-008 | auth | Azure, AWS, GCP or Databricks OIDC is configured but the API-proxy adapter does not bind it to its upstream | workaround | [`findings/auth/AUTH-008.json`](./findings/auth/AUTH-008.json) |
| AUTH-009 | auth | AWS OIDC-signed Bedrock Runtime requests return 403 because the SigV4 credential scope used the wrong service name | fixed | [`findings/auth/AUTH-009.json`](./findings/auth/AUTH-009.json) |
| CI-001 | ci | gh-aw safe-output step fails because the emitted payload violates the declared contract | workaround | [`findings/ci/CI-001.json`](./findings/ci/CI-001.json) |
| CI-002 | ci | Compiler-owned enclave gateway is unavailable or violates the handoff contract | workaround | [`findings/ci/CI-002.json`](./findings/ci/CI-002.json) |
| CI-003 | ci | Cloud Hypervisor regression admission rejects a regional Actions OIDC endpoint | fixed | [`findings/ci/CI-003.json`](./findings/ci/CI-003.json) |
| CI-004 | ci | Enclave regression fails after a successful invocation at a finalization gate | fixed | [`findings/ci/CI-004.json`](./findings/ci/CI-004.json) |
| CI-005 | ci | Daily agent regression rejects an exit-0 run at a completion or routing evidence gate | fixed | [`findings/ci/CI-005.json`](./findings/ci/CI-005.json) |
| CI-006 | ci | Claude enclave agent exits 1 before initialization with an invalid launch option | fixed | [`findings/ci/CI-006.json`](./findings/ci/CI-006.json) |
| CI-007 | ci | Prestarted enclave gateway cannot resolve the private enclave service after network attachment | fixed | [`findings/ci/CI-007.json`](./findings/ci/CI-007.json) |
| CI-008 | ci | Agentic workflow fails in pre-agent setup before the engine starts | fixed | [`findings/ci/CI-008.json`](./findings/ci/CI-008.json) |
| CI-009 | ci | Supply-chain PR-image scan is cancelled at its job timeout during a slow package-mirror build | workaround | [`findings/ci/CI-009.json`](./findings/ci/CI-009.json) |
| CI-010 | ci | Codex enclave exits 0 but its shell tool fails in nested bubblewrap | fixed | [`findings/ci/CI-010.json`](./findings/ci/CI-010.json) |
| CI-011 | ci | Daily primary-agent regression fails at the guest credential or Codex invocation contract | fixed | [`findings/ci/CI-011.json`](./findings/ci/CI-011.json) |
| CI-012 | ci | Agentic workflow exits 0 without a terminal safe output, so completion is unconfirmed | fixed | [`findings/ci/CI-012.json`](./findings/ci/CI-012.json) |
| CI-013 | ci | Agent build step fails with EROFS when it rebuilds the protected workspace AWF install | fixed | [`findings/ci/CI-013.json`](./findings/ci/CI-013.json) |
| CI-014 | ci | Stale generated model files block catalogue publication before artifact upload | workaround | [`findings/ci/CI-014.json`](./findings/ci/CI-014.json) |
| SEC-001 | security | Suspected isolation or credential-boundary regression must go to security review, not a bypass | needs-evidence | [`findings/security/SEC-001.json`](./findings/security/SEC-001.json) |

### Symptom lookup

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

<!-- END GENERATED: docs/diagnostics/findings -->
