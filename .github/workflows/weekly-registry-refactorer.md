---
name: Weekly Registry Refactorer
description: Replace one proven repetitive fan-out point with a small declarative table or registry.
intent: Reduce multi-site wiring and semantic drift when runtime handlers or guards are extended.
on:
  schedule: weekly on wednesday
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
    title-prefix: "[weekly-architecture] registry: "
    draft: true
    max: 1
    expires: 21d
    max-patch-files: 12
    github-token-for-extra-empty-commit: none
    fallback-as-issue: false
    allowed-files:
      - "src/**/*.ts"
      - "containers/api-proxy/*.test.js"
      - "containers/api-proxy/**/*.js"
      - "containers/api-proxy/**/*.cjs"
      - "containers/api-proxy/Dockerfile"
      - "scripts/ci/**/*.ts"
      - "scripts/ci/**/*.js"
      - "scripts/ci/**/*.cjs"
      - "docs/**/*.md"
---

# Weekly Table-Driven Fan-Out Refactorer

Use the `registries` queue. The AST collector ranks functions with at least
eight branches or three calls from a repeated get/parse/register/create family.
It also detects parallel arrow-hook forwarding in object literals, and excludes
nested callbacks from a parent's branch count. A complex function
is not automatically repetitive or suitable for a registry.

Select one orchestrator with demonstrably parallel wiring, such as repeated
guard/reflect-state hooks in the API proxy. Read its full contract and consumers.
Replace the repeated structure with a small typed/JSDoc-described table and
explicit iteration, not a generic plugin framework or dynamic code generation.
Leave materially different branches explicit.

Preserve registration and evaluation order, short-circuiting, per-provider
exceptions, optional hooks, async behavior, error propagation, and fail-closed
defaults. Test a representative entry, an absent/disabled entry and any
order-sensitive or failure path affected by the refactor.

For proxy changes, start full validation as soon as the edits are ready, within
the first 15 minutes. For this workflow replace the shared serial proxy command
with `timeout -k 30s 20m npm --prefix containers/api-proxy test -- --maxWorkers=2`.
Run it asynchronously while completing the shared build and relevant host tests.
Redirect output to a temporary log, not a pipeline through `tail`. Check progress
at most 60 seconds apart and capture each command's exit status. Do not publish
unless all checks exit zero. On timeout, failure or insufficient remaining time,
call `report_incomplete` with the command, status and last observed suite rather
than waiting for the harness cutoff.

Show how many independent wiring sites a new entry needed before versus after.
Prefer a single source of registration truth; do not merely move switches into
several smaller files. If a candidate's branches encode distinct policy rather
than repetitive dispatch, skip it.
