---
name: Weekly Proxy Typecheck Ratchet
description: Add enforced, incremental JavaScript type checking to one small API-proxy module cluster.
intent: Reduce unchecked API-proxy runtime code without weakening static or behavioral guarantees.
on:
  schedule: weekly on thursday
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
    title-prefix: "[weekly-architecture] types: "
    draft: true
    max: 1
    expires: 21d
    max-patch-files: 12
    github-token-for-extra-empty-commit: none
    fallback-as-issue: false
    allowed-files:
      - "containers/api-proxy/*.js"
      - "containers/api-proxy/**/*.js"
      - "containers/api-proxy/*.cjs"
      - "containers/api-proxy/**/*.cjs"
      - "containers/api-proxy/*.d.ts"
      - "containers/api-proxy/**/*.d.ts"
      - "tsconfig.api-proxy.json"
      - "package.json"
      - "docs/**/*.md"
---

# Weekly API-Proxy Type-Checking Ratchet

Use the `types` queue: unchecked API-proxy JavaScript modules ranked by static
coupling, with preference for routing/upstream modules. Inspect existing
type-checking configuration and scripts before adding any new ones; reuse
existing checks rather than creating a parallel system.

Choose one module or a tightly coupled cluster of at most three production
files. Add `// @ts-check` and accurate JSDoc parameter/result/object types,
preserving runtime behavior and public CommonJS exports. Do not migrate to
TypeScript or ESM, introduce `any`, add suppression directives, or paper over
errors with casts that discard information. Model nullable/error paths properly.
If imported declarations make the change too large, choose a smaller candidate.

Make checking enforceable, not just an editor annotation. If no incremental
proxy check exists, add `tsconfig.api-proxy.json` with `allowJs`, `noEmit`, strict
checking for opted-in files, and an explicit initial input list. Unchecked
transitive JS may remain unchecked initially, but opted-in files must be checked.
Add a root npm script using the already locked TypeScript dependency and wire
that command into the existing root `type-check` script so existing CI runs it.
Do not edit workflow YAML or install new dependencies. Subsequent runs extend
the existing input list monotonically; never remove checked files or lower the
checking settings. Preserve all existing root type-check commands.

Run the incremental proxy check, `npm run type-check`, the shared build and full
API-proxy tests. Confirm that a deliberately invalid assignment in a newly
checked file causes the real command to fail, then restore it and rerun cleanly.
Report the exact increase in checked production modules and commands proving
enforcement. If proper typing or existing-CI wiring cannot fit the allowed scope,
report incomplete rather than publishing an unenforced annotation-only change.
