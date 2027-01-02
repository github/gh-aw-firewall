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
    allowed: [pull_request_read, search_pull_requests, issue_read, search_issues]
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

Require `${{ github.event.repository.default_branch }}` = `main`. Run once:

```bash
./node_modules/.bin/tsx scripts/diagnostics/network-review.ts /tmp/gh-aw/agent --gateway
```

On failure or wrong branch stop and call `report-incomplete`. Use only the
printed coverage and verdicts for triage. Handle `publication-only` first;
review deltas only for `verified`. Record `needs-evidence`, copy any
`deferredAttemptedAt` and leave `not-attempted` pending. On `stopped`, stop
PR-content reads. Never retry, refetch PRs or refs, or request patches via MCP.
Keep `gh` unauthenticated; use the gateway for issues and deduplication.
For evidence only, group file lists and redacted body matches (≤120 characters
per PR) from `/tmp/gh-aw/agent/run/prs.jsonl`. Never print full bodies or patches.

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
set -e
summary=/tmp/gh-aw/agent/run/freshness.json
npm run --silent diagnostics:freshness > "$summary" || { rc=$?; [ "$rc" -eq 1 ] || exit "$rc"; }
jq -ce '{overdue: (.overdue | length), network: [.overdue[] | select(.boundary == "network").id]}' "$summary"
npm run --silent diagnostics:validate
npm run --silent diagnostics:render >/dev/null
npm run --silent diagnostics:check
```

Review overdue network findings even on an empty batch. Correct errors or
make warranted edits and rerun the combined checks before publishing. Keep
generated changes outside `allowed-files` out of the proposal. Before committing,
run `npm run lint && npm run build` (summarize logs). Use a conventional commit
subject. Run `git commit` alone; fix failures before checking `git status`.
Never bypass hooks.

Use GFM headings starting at `###`. Include expected policy versus defect,
current-main code/tests and validation results alongside the shared report fields.
Attribute reviewed changes to the humans using automation. No auto-merge.
