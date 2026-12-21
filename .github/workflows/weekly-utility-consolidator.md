---
name: Weekly Utility Consolidator
description: Reconcile one cluster of short duplicated helpers without erasing intentional semantic differences.
intent: Reduce semantic drift and maintenance risk from independently reinvented small utilities.
on:
  schedule: weekly on monday
  workflow_dispatch:
  skip-if-match: 'is:pr is:open author:app/copilot-swe-agent in:title "[weekly-architecture]"'
permissions:
  contents: read
  issues: read
  pull-requests: read
  copilot-requests: write
engine:
  id: copilot
  version: "1.0.98"
model: router
strict: true
timeout-minutes: 40
checkout:
  ref: ${{ github.event.repository.default_branch }}
concurrency:
  group: weekly-architecture-${{ github.repository }}
  cancel-in-progress: false
imports:
  - shared/weekly-architecture.md
sandbox:
  agent:
    id: awf
network:
  allowed: [defaults, node, github]
tools:
  github:
    mode: gh-proxy
    toolsets: [repos, issues, pull_requests]
safe-outputs:
  report-incomplete:
    create-issue: false
  create-pull-request:
    title-prefix: "[weekly-architecture] utilities: "
    draft: true
    max: 1
    expires: 21d
    max-patch-files: 12
    github-token-for-extra-empty-commit: none
    fallback-as-issue: false
    allowed-files:
      - "src/*.ts"
      - "src/**/*.ts"
      - "containers/**/*.js"
      - "containers/**/*.cjs"
      - "containers/**/Dockerfile"
      - "scripts/ci/**/*.ts"
      - "scripts/ci/**/*.js"
      - "scripts/ci/**/*.cjs"
      - "docs/**/*.md"
---

# Weekly Small-Utility Consolidator

Use the `utilities` queue. It clusters top-level named functions of at most 30 lines by
normalized name across at least three production files, and reports AST-shape
variants and exact parameter order. It does not assert equivalence.

Choose one genuinely shared responsibility. Compare each definition and caller
before extracting one tested helper and migrating its callers. Reuse an existing
shared implementation when one already owns the contract. For a cluster too
large for 12 changed files, migrate a cohesive subset of at least three
definitions and explicitly document the remainder; do not broaden the patch.
Investigate
`isWithin`, `canonicalizeModel`, and `formatError` only if current candidates
justify them; the original report is not proof of a defect.

For containment helpers, preserve argument order deliberately and test equality,
siblings sharing a prefix, traversal, separators, and existing symlink/canonical
path assumptions. Never substitute string-prefix checks for stronger containment.
For model helpers, preserve provider/namespace, query, date-suffix, case and
punctuation rules; use named policy-specific adapters when differences are
intentional. Do not force them through one lossy normalizer.

Prove fewer independent implementations without importing host code from a
container or expanding the shipped image with tests, secrets or development
files. Update explicit Dockerfile COPY coverage and packaging tests if needed.
If the only overlap is superficial or build-context duplication is intentional,
skip the candidate. Keep callers outside the allowed paths unchanged by choosing
a different bounded candidate.
