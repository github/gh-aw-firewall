---
name: Network Doctor Updater
description: Reconcile Squid, DNS, proxy and topology diagnosis guidance with merged fixes and current policy.
on:
  schedule: daily
  workflow_dispatch:
  skip-if-match:
    query: 'is:pr is:open in:title "[docs] network-doctor:"'
    max: 1
env:
  DIAGNOSIS_NETWORK_REVIEW: "true"
  DIAGNOSIS_INTAKE_RUNTIME_MERGE_METADATA: "true"
  DIAGNOSIS_INTAKE_RUNTIME_METADATA_BATCH_LIMIT: "50"
permissions:
  copilot-requests: write
  contents: read
  issues: read
  pull-requests: read
checkout:
  ref: refs/heads/main
  fetch-depth: 1000
  pull-request: false
  submodules: "false"
  lfs: false
imports:
  - shared/diagnosis-maintenance.md
engine:
  id: copilot
  version: "1.0.98"
model: router/balanced
tools:
  github:
    toolsets: [issues, pull_requests]
    allowed-repos: [github/gh-aw-firewall]
    min-integrity: unapproved
  bash: true
  edit:
sandbox:
  agent:
    id: awf
network:
  allowed:
    - github
safe-outputs:
  create-pull-request:
    title-prefix: "[docs] network-doctor: "
    labels: [documentation, ai-generated]
    max: 1
    allowed-files:
      - docs/diagnostics/findings/network/*.json
      - docs/diagnostics/README.md
      - docs/egress-filtering.md
      - docs/troubleshooting.md
      - docs/logging_quickref.md
  create-issue:
    title-prefix: "[network-doctor] "
    labels: [documentation, ai-generated]
    max: 1
    expires: 30d
timeout-minutes: 30
---

# Network Doctor Updater

Maintain `NET-*` records in `docs/diagnostics/findings/network/` using the shared
intake, evidence, freshness, deduplication and receipt contract. Cover Squid
domain/port ACLs, trusted DNS, HTTP/HTTPS proxy behavior, upstream proxies,
network subnets, sidecar connectivity and topology-specific failures.

Read `docs/egress-filtering.md`, `docs/troubleshooting.md` and existing network
findings. Confirm claims in `src/squid/`, `src/squid-config.ts`,
`src/host-iptables.ts`, `src/services/`, `containers/squid/`,
`containers/agent/setup-iptables.sh` and their tests. Supplement complete merged
intake with issues about TCP_DENIED, SERVFAIL, CONNECT, DNS, cache_peer, custom
ports, subnet overlap and sidecar resolution.

## Batch PR review

Aim for at most eight model requests on a routine run, without skipping evidence.
Use one Bash script call for the batch, not separate SHA or verification lookups:

1. Read `/tmp/gh-aw/agent/candidates.json` once with jq. Keep `scanSince`, cursors,
   backlog counts, `snapshot`, `runtimeMergeMetadata` and the shared batch
   (`.reviewQueue | (.firstTime[:50] + .deferred[:10])[:50]`) locally.
   Require `snapshot` = `git rev-parse HEAD` = `origin/main` and
   `${{ github.event.repository.default_branch }}` = `main`; otherwise stop and
   call `report-incomplete`. Never fetch history or PR refs.
2. Handle publication receipts first per shared policy. For remaining PRs use
   gateway `github pull_request_read` sequentially: one `get` per distinct PR.
   No retries or background loops. Skip CLI help probes and cache listings.
   Keep `gh` unauthenticated. Use the gateway only for metadata/body, issues and
   deduplication. Do not request `get_files`, `get_diff` or `get_commit`.
   On denial or filtering (even partial), stop PR-content reads immediately.
3. Save responses keyed by PR in one run-local JSONL file outside cache-memory
   and the workspace. In the same loop verify complete MCP metadata/body,
   merged state, base `github/gh-aw-firewall:main`, positive number and exact
   `updated_at` against candidate and metadata. Require matching `merge_commit_sha`
   and `check.status == "ready"` (40-hex SHA, `git merge-base --is-ancestor`
   and first-parent diff succeeded). Missing, mismatched or ambiguous evidence
   means `needs-evidence`, never a checkout fallback for denied reads.
4. Print only cursor/count totals and per-PR number, verification booleans,
   path count and one redacted match (≤120 characters), never full bodies or patches.
   Reuse saved results for targeted excerpts; never dump records or refetch.

Use the frozen checkout instead of PR file lists. `check.samplePaths` is a hint,
not coverage. Inspect complete integrated changes and tests for verified merges
and squashes against the first parent using `git diff --no-ext-diff --no-textconv`.
For rebases independently verify the entire range and PR association; the last
commit is insufficient. Check for superseding changes at `snapshot`.

## Network policy

An expected policy denial is not a regression. A TLS failure from a client that
ignores HTTPS_PROXY is not proof of a blocked domain or broken certificate.
Resolver failures do not all establish DNS filtering; separate trust-list
rejection from resolver outage, negative caching and daemon topology.
Differentiate agent and trusted sidecar policy and cross-link runner causes.
Never recommend wildcards, opening dangerous ports, switching off DNS/egress
filtering or bypassing the proxy. Suspected successful unauthorized egress
belongs to restricted human/security review, not an ordinary public issue.
Do not send test traffic, start containers, dump environments or publish URLs
with credentials/query contents. Use only safe, read-only projections.

Use GFM headings starting at `###`. Include expected policy versus defect,
current-main code/tests and validation results alongside the shared report fields.
Attribute reviewed changes to the humans using automation. No auto-merge.
