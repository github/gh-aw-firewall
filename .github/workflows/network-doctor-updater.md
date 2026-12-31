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

In one Bash script call, read `/tmp/gh-aw/agent/network-batch.json` once,
verify the entire batch through the gateway and write the results. The batch
`entries` include verified merge ancestry and first-parent file lists. Do not
run `git merge-base`, `git diff` or jq projections over `candidates.json`.
Require `snapshot` = `git rev-parse HEAD` = `origin/main` and
`${{ github.event.repository.default_branch }}` = `main`; otherwise stop and
call `report-incomplete`. Never fetch history or refs.

Handle publication receipts first, even for missing metadata. For remaining
entries require `status == "ready"` and complete gateway metadata/body matching
number, `updated_at`, `merge_commit_sha`, merged state and `github/gh-aw-firewall:main`;
otherwise `needs-evidence`. Use sequential `github pull_request_read`, one `get` per distinct PR.
No retries or background loops. On denial or filtering (even partial), stop PR-content reads
immediately. Do not request `get_files`, `get_diff` or `get_commit`. Keep `gh`
unauthenticated; use the gateway also for issues and deduplication.

In that same call, create `/tmp/gh-aw/agent/run/` and save one batch-metadata
row, even for an empty batch, followed by each entry, verdict and available
response by PR in one run-local JSONL file there (`prs.jsonl`). The metadata row
must retain `snapshot`, `since`, `updatedSince`, `historyBefore`, `historyFloor`,
`scanSince`, `pending`, `firstTime`, `deferred` and `humanReview`; reuse it for
coverage and backlog reporting.
Print only counts and per-PR verdicts, never full bodies or patches.
Do not reopen the batch or re-fetch any PR. For later evidence checks, reuse
`/tmp/gh-aw/agent/run/prs.jsonl` with at most one redacted match per PR
(≤120 characters). Group related source and test reads by path and reuse excerpts.

Review integrated changes and tests in the frozen checkout with
`git show --diff-merges=first-parent --no-ext-diff --no-textconv` for verified
merges and squashes. Independently verify the entire range and PR association
for rebases; the last commit is insufficient. Check for superseding changes at `snapshot`.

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

## Final checks

Before proposing or calling `noop`, run the shared checks in one Bash call:

```bash
npm run diagnostics:freshness || { rc=$?; [ "$rc" -eq 1 ] || exit "$rc"; }
npm run diagnostics:validate && npm run diagnostics:render && npm run diagnostics:check
```

Review overdue network findings even on an empty batch. Correct errors or
make warranted edits and rerun the combined checks before publishing. Keep
generated changes outside `allowed-files` out of the proposal.

Use GFM headings starting at `###`. Include expected policy versus defect,
current-main code/tests and validation results alongside the shared report fields.
Attribute reviewed changes to the humans using automation. No auto-merge.
