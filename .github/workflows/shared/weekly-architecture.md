---
steps:
  - name: Set up Node.js for structural analysis and validation
    uses: actions/setup-node@v7.2.0
    with:
      node-version: "22"
  - name: Install locked host and API-proxy dependencies
    run: |
      npm ci
      npm --prefix containers/api-proxy ci
  - name: Rank structural candidates deterministically
    run: |
      mkdir -p /tmp/gh-aw/agent
      git rev-parse HEAD > /tmp/gh-aw/agent/architecture-revision.txt
      context=()
      if [[ "$GITHUB_WORKFLOW" == "Weekly Package Boundaries" ]]; then
        context=(--boundary-context)
      fi
      node_modules/.bin/tsx scripts/ci/weekly-architecture.ts "${context[@]}" > /tmp/gh-aw/agent/architecture-candidates.json
---

# Shared Weekly Architecture Contract

Improve one structural problem in the checked-out default-branch revision, not
the historical counts or alleged defects in the original analysis. Scheduled
and manual runs have the same scope. Follow repository contribution instructions.
For `CLAUDE.md`, run `rg -n '^## ' CLAUDE.md`, then view only testing and
packaging sections. Always use `view_range` of at most 120 lines per `view`;
in tests, search for imported symbols and view only their imports and uses.
Read
`/tmp/gh-aw/agent/architecture-revision.txt`, and
`/tmp/gh-aw/agent/architecture-candidates.json` first. The collector uses the
TypeScript AST and a static relative-import graph, excludes tests and generated
files, and returns at most five candidates per family. Boundary candidates
contain four to eight production files so tests and caller changes can fit the
12-file limit. Its scores are leads,
not proof of semantic equivalence, complete dependency resolution, or safety.

## Select bounded, novel work

Use only this workflow's candidate family. Examine at most three candidates, in
rank order, and implement at most one. Trace its actual callers and relevant
tests, including dynamic imports and container packaging; do not rescan the
entire repository or delegate to sub-agents. Keep changes to at most 12 files.
Do not introduce a registry, helper, directory, or configuration unless it
reduces measured coupling, drift, repetitive wiring, or unchecked runtime code.
Do not split files merely to meet a size threshold.

Before editing, use this workflow's precomputed reports where specified;
otherwise use read-only GitHub queries in this repository to inspect open
PRs and issues for the candidate's symbol/path and any open PR authored by the
trusted publisher (`author:app/copilot-swe-agent`) whose title starts with
`[weekly-architecture]`. Use paginated queries bounded to 100 items; if a result
is truncated and overlap cannot be ruled out, report incomplete.
Inspect the latest 20 closed PRs with that prefix for rejection/reversal feedback
using the workflow's history report if provided.
Do not repeat a rejected proposal without new evidence that resolves the
objection. Existing GitHub outputs are the durable history; no cache or separate
memory/dreaming workflow is needed.

Wait while any portfolio PR is open: call `noop` and identify it. Skip a
candidate already covered by any open issue/PR rather than duplicating work.
If the bounded queue is empty, redundant, intentionally different, or offers no
demonstrable improvement, call `noop` with the reason. Missing/unreadable inputs,
unavailable GitHub reads, dependency failures, or an inability to perform required
validation must use `report_incomplete`, not a success-shaped no-op.

## Preserve contracts and validate

Preserve external APIs, exports, error behavior, provider-specific model
normalization, filesystem containment semantics, isolation and credential
boundaries. Never weaken a security policy, static check, or test to make the
refactor pass. Do not edit generated artifacts directly; if a candidate requires
generation outside the allowed paths, skip it. Keep separate Docker build
contexts independent; do not replace intentional synchronized copies with an
import unavailable in an image.

Use existing installed tools. Do not add dependencies, fetch remote scripts,
change versions or lockfiles, run containers, or use privileged commands.
Do not edit workflow/agent instructions, schemas, security policy data, or
unrelated files. Only change directly related documentation. Existing daily
quality bots are out of scope.

Before publishing, run `npm run build`, relevant host Jest tests with
`node_modules/.bin/jest --runInBand <test-paths>`, and, for proxy changes,
`npm --prefix containers/api-proxy test -- --runInBand`. Run relevant existing
packaging tests when moving container code. Add focused behavioral tests where
semantics are reconciled, and prove that the intended metric improves. Do not
create a PR if required checks fail or cannot run; report the exact blocker.
Review the diff for unexpected files, changed contracts and secrets.

## Publish only reviewable improvements

Recheck the open portfolio PR query immediately before publication. Publish at
most one draft PR through `create_pull_request`; never use direct GitHub writes,
pushes, merge/approval tools, or workflow dispatch. Never enable auto-merge or
trigger CI with a separate token. Include the candidate key, audited revision,
specific before/after evidence, preserved semantics, test commands/results,
trade-offs and any intentionally deferred work. Do not generate an Agent
assessment. Do not create a report issue or comments for an uneventful run.
