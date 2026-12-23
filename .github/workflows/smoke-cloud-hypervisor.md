---
description: Smoke test Cloud Hypervisor with Copilot
on:
  roles: all
  workflow_dispatch:
  label_command:
    name: [ready-for-aw, test-cloud-hypervisor-copilot]
    events: [pull_request]
    remove_label: false
  reaction: "eyes"
permissions:
  contents: read
  pull-requests: read
  issues: read
  actions: read
  copilot-requests: write
name: Smoke Cloud Hypervisor
concurrency:
  job-discriminator: ${{ github.run_id }}
model-routing: false
engine:
  id: copilot
  version: 1.0.101
  checksums-sha256: 018625eac68670d66ede904b9b82cdcd6ab8f87ba20e6e1fbdf0b62c8295d5be
network:
  allowed:
    - defaults
    - github
tools:
  github: false
  bash:
    - "*"
safe-outputs:
  add-comment:
    max: 1
    target: triggering
    hide-older-comments: true
  add-labels:
    max: 1
    allowed: [smoke-cloud-hypervisor]
  noop:
    max: 1
    report-as-issue: false
  messages:
    footer: "> Cloud Hypervisor + Copilot smoke test by [{workflow_name}]({run_url})"
    run-started: "[{workflow_name}]({run_url}) is testing Cloud Hypervisor with Copilot..."
    run-success: "[{workflow_name}]({run_url}) completed. Cloud Hypervisor + Copilot passed."
    run-failure: "[{workflow_name}]({run_url}) reports {status}. Cloud Hypervisor + Copilot failed."
timeout-minutes: 15
sandbox:
  agent:
    id: awf
    version: v0.28.31
    # SHA256 of checksums.txt from the v0.28.31 release asset metadata.
    checksums-sha256: 11fba7950602d4d5623a01e3db80becfbc57c5e13d44af523b8edaee36a59bb7
    runtime: cloud-hypervisor
    config:
      filesystem:
        allow-write:
          - /tmp/gh-aw/aw_info.json
strict: false
steps:
  - name: Pre-compute merged PR check
    env:
      GH_TOKEN: ${{ github.token }}
    run: |
      mkdir -p /tmp/gh-aw/agent
      gh pr list --repo "$GITHUB_REPOSITORY" --state merged --limit 1 --json number,title > /tmp/gh-aw/agent/merged-pr.json
  - name: Syntax-check Cloud Hypervisor smoke checks
    run: |
      bash -n <<'SMOKE_CHECKS'
      set -e -o pipefail
      smoke_dir=/tmp/gh-aw/agent
      MERGED_PR_RESULT=FAIL
      if jq -e 'type == "array" and length > 0' "$smoke_dir/merged-pr.json" >/dev/null 2>&1; then MERGED_PR_RESULT=PASS; fi
      GITHUB_CODE=$(curl -q -s -o /dev/null -w "%{http_code}" --max-time 10 https://github.com || :)
      GITHUB_CODE=${GITHUB_CODE:-000}
      GITHUB_RESULT=FAIL
      if [ "$GITHUB_CODE" = 200 ] || [ "$GITHUB_CODE" = 301 ]; then GITHUB_RESULT=PASS; fi
      TEST_FILE="$smoke_dir/smoke-cloud-hypervisor-${GITHUB_RUN_ID}.txt"
      EXPECTED="Cloud Hypervisor smoke test ${GITHUB_RUN_ID}"
      FILE_RESULT=FAIL
      if printf '%s\n' "$EXPECTED" > "$TEST_FILE" && FILE_CONTENT=$(cat "$TEST_FILE") && [ "$FILE_CONTENT" = "$EXPECTED" ]; then FILE_RESULT=PASS; fi
      BLOCKED_CODE=$(curl -q -s -o /dev/null -w "%{http_connect}" --max-time 5 https://example.com || :)
      BLOCKED_CODE=${BLOCKED_CODE:-000}
      BLOCKED_RESULT=FAIL
      if [ "$BLOCKED_CODE" = 403 ]; then BLOCKED_RESULT=PASS; fi
      jq -cn --arg merged "$MERGED_PR_RESULT" --arg github "$GITHUB_RESULT" \
        --arg file "$FILE_RESULT" --arg blocked "$BLOCKED_RESULT" '
        {merged_pr: $merged, github: $github, file: $file, blocked: $blocked}
        | map_values(. == "PASS") | .overall = all
      ' > "$smoke_dir/smoke-result.json"
      SMOKE_CHECKS
jobs:
  verify_token_usage:
    needs: agent
    if: needs.agent.result == 'success'
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - name: Checkout repository
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1  # v7.0.1
        with:
          persist-credentials: false
      - name: Download agent artifact
        uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333  # v8.0.2
        with:
          name: agent
          path: /tmp/gh-aw-agent
      - name: Token-usage sanity check
        run: node scripts/ci/check-token-usage.js --artifact-root /tmp/gh-aw-agent --engine copilot
post-steps:
  - name: Render Cloud Hypervisor smoke outputs
    if: always()
    env:
      OUTPUTS_FILE: ${{ steps.set-runtime-paths.outputs.GH_AW_SAFE_OUTPUTS }}
      PR_NUMBER: ${{ github.event.pull_request.number }}
    run: |
      set -eu
      # Remove untrusted records before validation: ingestion runs even on failure.
      mv -- "$OUTPUTS_FILE" "$OUTPUTS_FILE.raw"
      test -f "$OUTPUTS_FILE.raw" && test ! -L "$OUTPUTS_FILE.raw" || exit 1
      jq -esc '
        def status: if . then "PASS" else "FAIL" end;
        select(length == 1 and .[0].type == "noop")
        | .[0].message | fromjson
        | select(keys == ["blocked","file","github","merged_pr","overall"])
        | select(all(.[]; type == "boolean"))
        | select(.overall == (.merged_pr and .github and .file and .blocked))
        | (["Cloud Hypervisor + Copilot smoke test",
            "1. Merged PR lookup: \(.merged_pr | status)",
            "2. github.com connectivity: \(.github | status)",
            "3. File write/read: \(.file | status)",
            "4. example.com blocked: \(.blocked | status)",
            "Overall: \(.overall | status)"] | join("\n")) as $summary
        | if env.GITHUB_EVENT_NAME == "pull_request" then
            (env.PR_NUMBER | tonumber) as $pr
            | {type: "add_comment", item_number: $pr, body: $summary},
              (select(.overall) | {type: "add_labels", item_number: $pr, labels: ["smoke-cloud-hypervisor"]})
          else {type: "noop", message: $summary} end
      ' "$OUTPUTS_FILE.raw" > "$OUTPUTS_FILE"
---

The guest ran the checks. Record only the five boolean results for host
validation. The exact safeoutputs invocation is below; no discovery is needed.
Run as one shell command, then stop. Do not post comments or labels.

```bash
set -o pipefail
jq -ec 'select(keys == ["blocked","file","github","merged_pr","overall"] and all(.[]; type == "boolean")) | {message: tojson}' /tmp/gh-aw/agent/smoke-result.json | safeoutputs noop .
```