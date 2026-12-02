---
description: Daily Claude token optimization advisor — reads the latest token usage report and creates actionable recommendations to reduce token consumption for the most expensive workflow
on:
  workflow_run:
    workflows: ["Daily Claude Token Usage Analyzer"]
    types: [completed]
    branches: [main]
  workflow_dispatch:
permissions:
  copilot-requests: write
  contents: read
  actions: read
  issues: read
  pull-requests: read
imports:
  - uses: shared/mcp/gh-aw.md
engine:
  id: copilot
  version: 1.0.101
  checksums-sha256: 018625eac68670d66ede904b9b82cdcd6ab8f87ba20e6e1fbdf0b62c8295d5be
network:
  allowed:
    - github
tools:
  github:
    toolsets: [issues]
  bash: true
safe-outputs:
  threat-detection:
    enabled: false
  create-issue:
    title-prefix: "\u26a1 Claude Token Optimization"
    labels: [claude-token-optimization]
    close-older-issues: true
  noop:
    max: 1
    report-as-issue: false
model: router
timeout-minutes: 25
sandbox:
  agent:
    id: awf
strict: true
steps:
  - name: Install awf dependencies
    run: npm ci
  - name: Build awf
    run: npm run build
  - name: Install awf binary (local)
    run: |
      WORKSPACE_PATH="${GITHUB_WORKSPACE:-$(pwd)}"
      NODE_BIN="$(command -v node)"
      sudo tee /usr/local/bin/awf > /dev/null <<EOF
      #!/bin/bash
      exec "${NODE_BIN}" "${WORKSPACE_PATH}/dist/cli.js" "\$@"
      EOF
      sudo chmod +x /usr/local/bin/awf
  - name: Download recent Claude workflow logs
    env:
      GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    run: |
      set -euo pipefail
      mkdir -p /tmp/gh-aw/token-audit

      echo "\U0001F4E5 Downloading Claude workflow logs (last 7 days)..."

      LOGS_EXIT=0
      gh aw logs \
        --engine claude \
        --start-date -7d \
        --artifacts agent \
        --json \
        -c 50 \
        -o /tmp/gh-aw/token-audit/logs \
        > /tmp/gh-aw/token-audit/claude-logs.json || LOGS_EXIT=$?

      GRAPH_EXIT=0
      gh aw logs \
        --engine claude \
        --start-date -7d \
        --artifacts agent \
        --tool-graph \
        --format console \
        -c 50 \
        -o /tmp/gh-aw/token-audit/tool-graphs \
        > /tmp/gh-aw/token-audit/claude-tool-graphs.mmd || GRAPH_EXIT=$?
      if [ "$GRAPH_EXIT" -ne 0 ]; then
        echo "⚠️ Unable to generate Claude tool graphs (exit code $GRAPH_EXIT); continuing with transcripts"
      fi

      if [ -s /tmp/gh-aw/token-audit/claude-logs.json ]; then
        TOTAL=$(jq '.runs | length' /tmp/gh-aw/token-audit/claude-logs.json)
        echo "\u2705 Downloaded $TOTAL Claude workflow runs (last 7 days)"
        if [ "$LOGS_EXIT" -ne 0 ]; then
          echo "\u26a0\ufe0f gh aw logs exited with code $LOGS_EXIT (partial results)"
        fi
      else
        echo "\u274c No log data downloaded (exit code $LOGS_EXIT)"
        echo '{"runs":[],"summary":{}}' > /tmp/gh-aw/token-audit/claude-logs.json
      fi
  - name: List workflows already covered by open optimization issues
    env:
      GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    run: |
      set -euo pipefail

      echo "🔍 Checking for open optimization issues..."

      # Fetch open optimization issues and extract workflow names from titles
      # Title format: "⚡ Claude Token Optimization YYYY-MM-DD — <workflow-name>"
      if ! gh issue list --repo "$GITHUB_REPOSITORY" \
        --label claude-token-optimization \
        --state open --limit 50 \
        --json title -q '.[].title' \
      | sed -n 's/.*— //p' \
      | sort -u > /tmp/gh-aw/token-audit/already-optimized.txt; then
        echo "⚠️ Failed to list open optimization issues; proceeding with an empty exclusion list"
        : > /tmp/gh-aw/token-audit/already-optimized.txt
      fi

      COUNT=$(wc -l < /tmp/gh-aw/token-audit/already-optimized.txt | tr -d ' ')
      if [ "$COUNT" -gt 0 ]; then
        echo "⏭️ $COUNT workflow(s) already have open optimization issues:"
        cat /tmp/gh-aw/token-audit/already-optimized.txt
      else
        echo "✅ No open optimization issues — all workflows are eligible"
      fi
  - name: Identify top workflow and stage its file
    run: |
      set -euo pipefail

      echo "📊 Selecting the top Claude workflow candidate..."

      EXCLUDED_JSON=$(jq -R -s 'split("\n") | map(select(length > 0))' /tmp/gh-aw/token-audit/already-optimized.txt 2>/dev/null || echo '[]')

      TOP_WORKFLOW=$(jq -r --argjson excluded "$EXCLUDED_JSON" '
        [.runs[] | select(.token_usage != null and (.workflow_name // "") != "") | {workflow_name, token_usage}]
        | sort_by(.workflow_name)
        | group_by(.workflow_name)
        | map({
            name: .[0].workflow_name,
            average_token_usage: (map(.token_usage) | add / length)
          })
        | map(select(.name as $name | ($excluded | index($name)) == null))
        | sort_by(.average_token_usage)
        | reverse
        | .[0].name // ""
      ' /tmp/gh-aw/token-audit/claude-logs.json)

      echo "TOP_WORKFLOW=${TOP_WORKFLOW}" >> "$GITHUB_ENV"

      if [ -z "$TOP_WORKFLOW" ]; then
        echo "ℹ️ No eligible Claude workflow found in the downloaded run data"
        echo "WORKFLOW_FILE=" >> "$GITHUB_ENV"
        echo "TARGET_NOT_FOUND=1" >> "$GITHUB_ENV"
        touch /tmp/gh-aw/token-audit/target-workflow.md
        exit 0
      fi

      KEBAB=$(printf '%s' "$TOP_WORKFLOW" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; s/^-+|-+$//g')
      FILE=$(grep -Flx -- "name: ${TOP_WORKFLOW}" .github/workflows/*.md 2>/dev/null | head -1 || true)
      if [ -z "$FILE" ]; then
        LOCK_FILE=$(grep -Flx -- "name: \"${TOP_WORKFLOW}\"" .github/workflows/*.lock.yml 2>/dev/null | head -1 || true)
        [ -n "$LOCK_FILE" ] && FILE="${LOCK_FILE%.lock.yml}.md"
      fi
      [ -z "$FILE" ] && FILE=".github/workflows/${KEBAB}.md"

      echo "WORKFLOW_FILE=${FILE}" >> "$GITHUB_ENV"

      if [ -f "$FILE" ]; then
        cp "$FILE" /tmp/gh-aw/token-audit/target-workflow.md
        echo "✅ Top workflow: ${TOP_WORKFLOW} → ${FILE}"
      else
        echo "⚠️ Unable to locate workflow file for ${TOP_WORKFLOW}"
        echo "TARGET_NOT_FOUND=1" >> "$GITHUB_ENV"
        touch /tmp/gh-aw/token-audit/target-workflow.md
      fi
---

# Daily Claude Token Optimization Advisor

You are an AI agent that reads the latest Claude token usage report and produces **concrete, actionable optimization recommendations** for the most token-intensive Claude-engine workflow.

**IMPORTANT:** Stay focused on the task. Follow these steps in order. Do not read or explore unrelated workflow files. You may use: (1) the pre-downloaded run data at `/tmp/gh-aw/token-audit/`, (2) the latest token usage report issue if one exists, and (3) the staged target workflow file at `/tmp/gh-aw/token-audit/target-workflow.md`.

Every successful run must end with exactly one terminal safe output: create the optimization issue when recommendations are ready, or call `noop` with a brief explanation when no issue should be created. Never finish with only a text response or log message.

The pre-agent step already selected the top workflow candidate as `$TOP_WORKFLOW` and resolved its source path as `$WORKFLOW_FILE`. Read `/tmp/gh-aw/token-audit/target-workflow.md` directly. Do **not** search `.github/workflows` for the workflow file again.

If `$TOP_WORKFLOW` is empty or `$TARGET_NOT_FOUND` is `1`, log that no eligible workflow file could be staged, then call `noop` with that explanation instead of creating an issue.

Perform this check before Step 1. If the staged target file is empty, also call `noop` immediately. Do not query report issues, scan run directories, or try to reconstruct a target when none was staged.

## Execution Budget and Completion

- Spend at most 15 minutes on discovery and analysis; reserve the remaining 10 minutes for writing and submitting the terminal safe output.
- Batch metric and tool-call extraction into one pass per usable successful target-workflow transcript. Do not repeatedly rescan transcripts to reconcile the same metrics.
- If report and trace metrics disagree, label their sources and the discrepancy, leave unresolved values unknown, and continue. Once there is evidence for one to three actionable recommendations, stop investigating and proceed to Step 6.
- When the analysis budget is reached or a timeout warning arrives, stop optional investigation. Create the issue using only supported findings and explicitly note evidence gaps; if no actionable recommendation is supported, call `report_incomplete` with the blocker and stop. Do not debug or repair unavailable tools or MCP connections.

## Step 1: Find the Latest Token Usage Report

Use `gh issue list --repo "$GITHUB_REPOSITORY" --label claude-token-usage-report --state all --limit 1 --json number,title,body,createdAt,url` to fetch the most recent Claude token usage report issue.

If no report exists, do **not** create an optimization issue. Log that no token usage report was found and that the `claude-token-usage-analyzer` workflow should run first, then call `noop` with that explanation.

Read the full issue body to extract per-workflow statistics.

## Step 2: Identify the Most Token-Intensive Workflow

A pre-agent step already read `/tmp/gh-aw/token-audit/already-optimized.txt`, ranked workflows from `/tmp/gh-aw/token-audit/claude-logs.json`, skipped any workflow that already has an open optimization issue, and selected `$TOP_WORKFLOW`.

Use the report body to confirm the selected workflow's metrics. If the report does not contain `$TOP_WORKFLOW`, log that mismatch and fall back to the pre-downloaded run data rather than selecting a different workflow.

Extract these key metrics for the target workflow:
- Total tokens per run
- Cache hit rate (read and write separately \u2014 Anthropic exposes both)
- Cache write rate
- Input/output ratio
- Number of LLM turns (request count)
- Model(s) used
- Estimated cost per run

## Step 3: Analyze the Workflow Definition

Read `/tmp/gh-aw/token-audit/target-workflow.md` directly. Its source path is `$WORKFLOW_FILE`.

Analyze:
- **Tools loaded** \u2014 List all tools in the `tools:` section. Flag any that may not be needed.
- **Network groups** \u2014 List network groups in `network.allowed:`. Flag unused ones.
- **Prompt length** \u2014 Estimate the markdown body size. Is it verbose?
- **Pre-agent steps** \u2014 Does it use `steps:` to pre-compute deterministic work?

Read **only** the staged target workflow file. Do not open or read other workflow files.

## Step 4: Analyze Recent Run Data

The pre-agent step downloaded the last 7 days of Claude workflow logs to `/tmp/gh-aw/token-audit/claude-logs.json`. Filter that file for `$TOP_WORKFLOW` to inspect only the selected workflow's runs.

Determine per-run token breakdown, average turns, error patterns, cache write vs read ratio, and which tools are actually used vs loaded (`tool_usage` and `mcp_tool_usage` fields).

### Trace-level redundancy hypotheses

Use the Mermaid graph at `/tmp/gh-aw/token-audit/claude-tool-graphs.mmd` to orient the analysis, then inspect only successful target-workflow run transcripts under `/tmp/gh-aw/token-audit/logs/`. Locate transcript/tool-call files with `find`/`jq`; do not assume a fixed artifact layout. Count non-final tool calls per run, excluding the final response and failed run setup, and retain run ID, turn number, call index, tool name, normalized arguments, and result status.

Flag only evidence-backed **hypotheses**, citing the run ID and turn/call index:
- repeated reads of the same resource with identical arguments and no intervening write;
- retries with identical arguments after a failure or timeout;
- broad exploratory calls later superseded by a more specific call for the same goal;
- calls whose result is not reflected in later reasoning or the final response.

Do not infer redundancy from aggregate counts alone. If transcripts are unavailable or ambiguous, say so and do not manufacture evidence.

### Empirical tool-call cap

For successful target-workflow runs with usable traces, calculate the non-final tool-call count per run and report p50 and p95 using nearest-rank percentiles, including sample size and supporting run IDs. Recommend `--max-num-tool-calls` as p95 + 2, with the exact integer, only when there are at least 3 usable runs, p95 is no more than twice p50, and fewer than 20% of runs are within two calls of the observed maximum. Otherwise flag high variance or ceiling risk and request more data. Explain how the proposed cap bounds retries/runaways without changing the observed happy path.

## Step 5: Generate Optimization Recommendations

Produce **specific, implementable recommendations** based on these patterns:

### Tool Surface Reduction
If many tools are loaded but few are used:
- List which tools to remove from `tools:` in the workflow `.md`
- Estimate token savings (each tool schema is ~500-700 tokens)
- Example: "Remove `agentic-workflows:`, `web-fetch:` \u2014 saves ~15K tokens/turn"

### Pre-Agent Steps
If the workflow does deterministic work (API calls, file creation, data fetching) inside the agent:
- Identify which operations could move to `steps:` (pre-agent)
- Show example `steps:` configuration

### Prompt Optimization
If the prompt is verbose or contains data the agent doesn't need:
- Suggest specific cuts or rewrites

### GitHub Toolset Restriction
If `github:` tools are loaded without `toolsets:` restriction:
- Suggest `toolsets: [repos, pull_requests]` or similar based on actual usage
- Default loads ~22 tools; restricting to used toolsets saves ~10K tokens

### Network Group Trimming
If unused network groups are configured (e.g., `node`, `playwright`):
- List which to remove

### Cache Write Optimization (Anthropic-Specific)
Anthropic charges significantly more for cache writes than reads:
- Cache write: $3.75/M tokens (Sonnet), cache read: $0.30/M tokens
- If cache writes are high but not reused across turns, the caching cost may exceed the benefit
- Check if prompts change substantially between turns

### Cache Read Optimization
If cache hit rate is low (<50%):
- Check if prompts vary between runs (run-specific IDs, timestamps)
- Suggest moving variable content to the end of prompts (prefix caching)
- Note: Anthropic cache TTL is ~5 minutes for automatic caching

## Step 6: Create the Optimization Issue

Create an issue with title: `YYYY-MM-DD \u2014 <workflow-name>`

Body structure:

```markdown
## Target Workflow: `<workflow-name>`

**Source report:** #<report-number>
**Estimated cost per run:** $X.XX
**Total tokens per run:** ~NK
**Cache read rate:** X%
**Cache write rate:** X%
**LLM turns:** N

## Current Configuration

| Setting | Value |
|---------|-------|
| Tools loaded | N (list) |
| Tools actually used | N (list) |
| Network groups | list |
| Pre-agent steps | Yes/No |
| Prompt size | N chars |

## Recommendations

### 1. [Highest impact recommendation]

**Estimated savings:** ~NK tokens/run (~X%)

[Specific implementation details with code snippets]

### 2. [Second recommendation]

**Estimated savings:** ~NK tokens/run (~X%)

[Specific implementation details]

### 3. [Third recommendation]

...

## Cache Analysis (Anthropic-Specific)

| Turn | Input | Output | Cache Read | Cache Write | Net New |
|------|------:|-------:|-----------:|------------:|--------:|
| 1 | NK | NK | NK | NK | NK |
| 2 | NK | NK | NK | NK | NK |
| ... | | | | | |

**Cache write amortization:** Are Turn 1 cache writes reused in Turn 2+?
**Cache cost vs benefit:** Is the write cost justified by read savings?

## Expected Impact

| Metric | Current | Projected | Savings |
|--------|---------|-----------|---------|
| Total tokens/run | NK | NK | -X% |
| Cost/run | $X.XX | $X.XX | -X% |
| LLM turns | N | N | -N |
| Session time | Xs | Xs (est.) | -X% |

## Implementation Checklist

- [ ] [First change to make]
- [ ] [Second change to make]
- [ ] Recompile: `gh aw compile .github/workflows/<name>.md`
- [ ] Post-process: `npx tsx scripts/ci/postprocess-smoke-workflows.ts`
- [ ] Verify CI passes on PR
- [ ] Compare token usage on new run vs baseline
```

## Important Guidelines

- **Be concrete** \u2014 Every recommendation must include specific file changes, not just "reduce tools"
- **Estimate savings** \u2014 Quantify each recommendation in tokens and percentage
- **Prioritize by impact** \u2014 Order recommendations from highest to lowest token savings
- **Include implementation steps** \u2014 Someone should be able to follow your recommendations without additional research
- **Reference the report** \u2014 Link back to the source token usage report issue
- **One workflow per issue** \u2014 Focus on the single most expensive workflow
- **Anthropic-specific insights** \u2014 Leverage cache write data that Copilot workflows don't expose
- **Use pre-downloaded data** \u2014 All run data is at `/tmp/gh-aw/token-audit/claude-logs.json`. Do not download artifacts manually.
