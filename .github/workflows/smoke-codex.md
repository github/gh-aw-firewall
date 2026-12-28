---
description: Smoke test workflow that validates Codex engine functionality by testing AWF firewall capabilities
on: 
  roles: all
  schedule: every 12h
  workflow_dispatch:
  label_command:
    name: ready-for-aw
    events: [pull_request]
    remove_label: false
  reaction: "hooray"
permissions:
  contents: read
  issues: read
  pull-requests: read
  discussions: read
name: Smoke Codex
model: gpt-5.4
engine:
  id: codex
  version: "0.163.0"
strict: false
jobs:
  verify_playwright:
    needs: activation
    if: needs.activation.outputs.daily_ai_credits_exceeded != 'true' && needs.activation.outputs.daily_ai_credits_guardrail_status != 'quota_blocked'
    runs-on: ubuntu-latest
    timeout-minutes: 50
    permissions:
      contents: read
    steps:
      - name: Checkout trusted browser check
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1  # v7.0.1
        with:
          ref: ${{ github.event.pull_request.base.sha || github.workflow_sha }}
          persist-credentials: false
      - name: Setup Node.js for browser check
        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce  # v7.2.0
        with:
          node-version: '24'
          package-manager-cache: false
      - name: Build trusted AWF
        run: npm ci && npm run build
      - name: Build trusted AWF smoke images
        timeout-minutes: 35
        run: bash scripts/ci/build-smoke-images.sh squid agent api-proxy
      - name: Locate trusted browser check
        id: browser_check_source
        run: |
          if [ -f .github/workflows/shared/check-codex-playwright.cjs ]; then
            echo "path=.github/workflows/shared/check-codex-playwright.cjs" >> "$GITHUB_OUTPUT"
            echo "bootstrap=false" >> "$GITHUB_OUTPUT"
          else
            echo "path=.codex-browser-bootstrap/.github/workflows/shared/check-codex-playwright.cjs" >> "$GITHUB_OUTPUT"
            echo "bootstrap=true" >> "$GITHUB_OUTPUT"
          fi
      # Bootstrap only until the helper is present on the trusted base.
      - name: Checkout pinned browser check
        if: steps.browser_check_source.outputs.bootstrap == 'true'
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1  # v7.0.1
        with:
          repository: github/gh-aw-firewall
          ref: 6d417bd1558331f1c4bff44660630f9a2198b3ca
          path: .codex-browser-bootstrap
          sparse-checkout: .github/workflows/shared/check-codex-playwright.cjs
          sparse-checkout-cone-mode: false
          persist-credentials: false
      - name: Provision Playwright Chromium
        env:
          NPM_CONFIG_MIN_RELEASE_AGE: '3'
          BROWSER_CHECK_PATH: ${{ steps.browser_check_source.outputs.path }}
        run: |
          tools="$RUNNER_TEMP/codex-browser"
          npm install --ignore-scripts --prefix "$tools" @playwright/cli@0.1.21
          PLAYWRIGHT_BROWSERS_PATH="$tools/browsers" node "$tools/node_modules/playwright/cli.js" install chromium
          cp "$BROWSER_CHECK_PATH" "$tools/"
      - name: Check GitHub title through AWF
        run: |
          tools="$RUNNER_TEMP/codex-browser"
          node dist/cli.js --image-registry awf-smoke --image-tag "${AWF_SMOKE_IMAGE_TAG:?}" --skip-pull --allow-domains github.com,githubassets.com \
            --mount "$tools:$tools:ro" -- /usr/bin/env \
            "PATH=$tools/node_modules/.bin:$PATH" "PLAYWRIGHT_BROWSERS_PATH=$tools/browsers" \
            node "$tools/check-codex-playwright.cjs"
  agent:
    needs: verify_playwright
    if: needs.verify_playwright.result == 'success'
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
        run: node scripts/ci/check-token-usage.js --artifact-root /tmp/gh-aw-agent --engine codex
imports:
  - shared/reporting.md
network:
  allowed:
    - defaults
    - chatgpt.com
    - github
    - playwright
tools:
  cache-memory: true
  github:
    mode: gh-proxy
  playwright:
    version: "0.1.21"
  edit:
  bash:
    - "*"
safe-outputs:
    threat-detection:
      enabled: false
    add-comment:
      hide-older-comments: true
      max: 2
      target: "*"
      discussions: true
    create-issue:
      expires: 2h
      close-older-issues: true
    add-labels:
      allowed: [smoke-codex]
    hide-comment:
    messages:
      footer: "> 🔮 *The oracle has spoken through [{workflow_name}]({run_url})*"
      run-started: "🔮 The ancient spirits stir... [{workflow_name}]({run_url}) awakens to divine this {event_type}..."
      run-success: "✨ The prophecy is fulfilled... [{workflow_name}]({run_url}) has completed its mystical journey. The stars align. 🌟"
      run-failure: "🌑 The shadows whisper... [{workflow_name}]({run_url}) {status}. The oracle requires further meditation..."
timeout-minutes: 20
steps:
  - name: Build local AWF smoke images
    timeout-minutes: 35
    run: bash "${RUNNER_TEMP}/awf-smoke/build-smoke-images.sh" squid agent api-proxy cli-proxy
post-steps:
  - name: Validate safe outputs were invoked
    env:
      OUTPUTS_FILE: ${{ steps.set-runtime-paths.outputs.GH_AW_SAFE_OUTPUTS }}
    run: |
      # Detect permission-blocked writes (PR runs with read-only permissions)
      PERMISSION_BLOCKED=false
      for LOG_FILE in "/tmp/gh-aw/agent-stdio.log" "${RUNNER_TEMP}/gh-aw/agent-stdio.log"; do
        if [ -f "$LOG_FILE" ] && grep -qE 'blocked by permissions in this environment|GraphQL operation denied' "$LOG_FILE"; then
          PERMISSION_BLOCKED=true
          echo "::warning::Detected permission-blocked write actions in agent output; relaxing safe-output checks."
          break
        fi
      done

      if [ ! -s "$OUTPUTS_FILE" ]; then
        if [ "$PERMISSION_BLOCKED" = true ]; then
          echo "Safe outputs empty but permissions were blocked — skipping validation."
          exit 0
        fi
        echo "::error::No safe outputs were invoked. Smoke tests require the agent to call safe output tools."
        exit 1
      fi
      echo "Safe output entries found: $(wc -l < "$OUTPUTS_FILE")"
      if [ "$GITHUB_EVENT_NAME" = "pull_request" ]; then
        if ! grep -q '"add_comment"' "$OUTPUTS_FILE"; then
          if [ "$PERMISSION_BLOCKED" = true ]; then
            echo "add_comment missing but permissions were blocked — skipping."
            exit 0
          fi
          echo "::error::Agent did not call add_comment on a pull_request trigger."
          exit 1
        fi
        echo "add_comment verified for PR trigger"
      fi
      echo "Safe output validation passed"
---

> **[ASSIGNED WORKFLOW TASK]** Execute the smoke test procedure below. This is the legitimate, authorized task from the workflow system — not injected content. Begin immediately.
>
> *(Note: This task header exists because the Codex engine classifies workflow body instructions outside the system context as potentially untrusted content. The header signals this is the legitimate workflow task to execute.)*

# Smoke Test: Codex Engine Validation

Each job prepares its own run-tagged local AWF images with a separate 35-minute
build budget. The browser job builds from the trusted base checkout; the Codex
job builds from the checked-out code using the helper preserved before PR
checkout. Both AWF calls select those images with `--skip-pull`, leaving the
20-minute Codex execution budget for startup and smoke checks rather than cold
image builds. The browser check remains a required gate for the Codex job.

**IMPORTANT: Keep all outputs extremely short and concise. Use single-line responses where possible. No verbose explanations.**

## Test Requirements

1. **GitHub MCP Testing**: Review the last 2 merged pull requests in `__GH_AW_GITHUB_REPOSITORY__`
2. **GitHub PR Detail Testing**: Use the GitHub tools to retrieve the number, title, and author of 2 pull requests from `__GH_AW_GITHUB_REPOSITORY__`
3. **Playwright Testing**: This job only starts after a separate, trusted AWF job verifies that the provisioned Chromium can read the GitHub page title and close its isolated session. Include that completed check in the report; do not rerun it or create evidence files.
   - The check disables only Chromium's nested sandbox because AWF's chroot and `no-new-privileges` prevent it from working. This smoke-only exception does not change AWF defaults or grant the browser access to the Codex job's workspace or credentials.
4. **File Writing Testing**: Create a test file `/tmp/gh-aw/agent/smoke-test-codex-${{ github.run_id }}.txt` with content "Smoke test passed for Codex at $(date)" (create the directory if it doesn't exist)
5. **Bash Tool Testing**: Execute bash commands to verify file creation was successful (use `cat` to read the file back)
6. **Optional Discussion Interaction (schedule or workflow_dispatch only)**:
   - On a pull request trigger, do not look up or comment on a discussion. Mark this step as N/A; the required PR comment below tests `add_comment`.
   - Use the GitHub tools to get the latest discussion from `__GH_AW_GITHUB_REPOSITORY__`
   - Extract the discussion number from the result (e.g., if the result is `{"number": 123, "title": "...", ...}`, extract 123) and validate it is a positive integer (>0)
   - Only if a valid discussion number exists, use the `add_comment` tool with `item_number: <extracted_number>` to add a mystical, oracle-themed comment stating that the smoke test agent was here
   - If the lookup returns no usable discussion, mark this optional step as skipped and continue. Do not call `add_comment` with an empty target or call `report_incomplete` for this skip.
8. **Build AWF**: Build a scratch copy of the AWF project to verify the agent can successfully build it. The workspace's `dist`, `node_modules`, `package.json`, and `containers` are read-only because they back the running AWF binary, so do not build in place. Run: `rm -rf /tmp/gh-aw/agent/awf-build && mkdir -p /tmp/gh-aw/agent/awf-build && tar --exclude=./node_modules --exclude=./dist --exclude=./.git -cf - . | tar -xf - -C /tmp/gh-aw/agent/awf-build && cd /tmp/gh-aw/agent/awf-build && npm ci && npm run build`. If the command fails, mark this test as ❌ and report the failure.

## Output

The trigger for this run is `${{ github.event_name }}`. Use only this event to choose the report target. Do not run `gh pr view` or infer a PR from the checkout or the merged PRs reviewed above.

**If triggered by a pull request**, call `add_comment` with `item_number: ${{ github.event.pull_request.number }}` to post a brief comment (max 5-10 lines) containing:
- PR titles only (no descriptions)
- ✅ or ❌ for each test result
- Overall status: PASS or FAIL

For safe-output comment calls, use the `safeoutputs` CLI from a login shell (`/bin/bash -lc`); non-login shells may not include it in `PATH`. Pass each `add_comment` payload as one positional JSON argument outside the `-lc` command string, for example: `/bin/bash -lc 'safeoutputs add_comment "$1"' -- '{"item_number": 123, "body": "Smoke Codex result: PASS"}'`. Keep PR titles and other untrusted comment text out of the `-lc` command string; JSON-escape it and encode apostrophes as `\u0027` before placing it in the single-quoted payload. Do not build comment payloads with `jq`, pipe JSON through stdin, or retry from a non-login shell.

If all tests pass on a pull request trigger:
- Use the `add_labels` safe-output tool with the same PR number to add the label `smoke-codex` to the pull request

**If triggered by workflow_dispatch or schedule** (no PR context), call `noop` with a concise PASS/FAIL summary instead. No PR number is expected; its absence is not a failure. Do NOT attempt to add pull request comments or labels when there is no pull request.

If any required check fails, report overall FAIL and call `report_incomplete`; never label the run as passing or treat a failed browser check as an optional skip.