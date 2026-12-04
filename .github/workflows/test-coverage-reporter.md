---
description: |
  Daily workflow that measures test coverage, identifies files with declining coverage or
  newly-uncovered code paths, and posts a trend report as a GitHub Discussion.
  Runs daily on a schedule and after Test Coverage completes for pushes to main to catch
  coverage regressions early. Reuses coverage from the triggering revision when available.
  Complements test-coverage-improver (which writes actual tests) by
  providing visibility into coverage trends over time.

on:
  schedule: daily
  workflow_run:
    workflows: ["Test Coverage"]
    types: [completed]
    branches: [main]
  workflow_dispatch:

if: ${{ github.event_name != 'workflow_run' || (github.event.workflow_run.event == 'push' && github.event.workflow_run.head_branch == 'main' && github.event.workflow_run.head_repository.full_name == github.repository) }}

checkout:
  ref: ${{ github.event.workflow_run.head_sha || github.sha }}

permissions:
  copilot-requests: write
  contents: read
  actions: read
  issues: read
  discussions: read

sandbox:
  agent:
    id: awf
strict: false
concurrency:
  group: "test-coverage-reporter-${{ github.event_name }}-${{ github.event.workflow_run.head_sha || github.sha }}"
  cancel-in-progress: false
network:
  allowed:
    - github

tools:
  github: false
  bash:
    - "cat:/tmp/gh-aw/agent/coverage-gaps-brief.txt"
    - "cat:/tmp/gh-aw/agent/coverage-report-template.txt"

model: summarization
engine:
  id: copilot
  version: "1.0.101"
  checksums-sha256: 018625eac68670d66ede904b9b82cdcd6ab8f87ba20e6e1fbdf0b62c8295d5be
  concurrency: "test-coverage-reporter-agent-${{ github.event_name }}-${{ github.event.workflow_run.head_sha || github.sha }}"
safe-outputs:
  threat-detection:
    enabled: false
  create-discussion:
    title-prefix: "[Coverage Report] "
    category: "general"

timeout-minutes: 30

steps:
  - name: Cache npm dependencies
    uses: actions/cache
    with:
      path: ~/.npm
      key: npm-${{ hashFiles('package-lock.json') }}
      restore-keys: npm-

  - name: Install dependencies
    run: set -o pipefail && npm ci 2>&1 | tail -5

  - name: Download coverage summary
    id: download-coverage
    if: github.event_name == 'workflow_run' && github.event.workflow_run.conclusion == 'success'
    continue-on-error: true
    uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
    with:
      name: coverage-summary-${{ github.event.workflow_run.head_sha }}
      path: ${{ runner.temp }}/coverage-artifact
      run-id: ${{ github.event.workflow_run.id }}
      github-token: ${{ github.token }}

  - name: Validate coverage summary
    id: coverage-artifact
    if: steps.download-coverage.outcome == 'success'
    env:
      COVERAGE_SHA: ${{ github.event.workflow_run.head_sha }}
      COVERAGE_ARTIFACT: ${{ runner.temp }}/coverage-artifact/coverage-summary.json
    run: |
      if [ "$(git rev-parse HEAD)" != "$COVERAGE_SHA" ]; then
        echo "::warning::Coverage revision does not match checkout; running coverage locally"
        exit 0
      fi
      if node <<'NODE'
      const fs = require('fs');
      const raw = fs.readFileSync(process.env.COVERAGE_ARTIFACT, 'utf8');
      const summary = JSON.parse(raw);
      const metrics = ['statements', 'branches', 'functions', 'lines'];
      // Istanbul adds branchesTrue to the root total; this workflow does not use it.
      const IGNORED_METRIC_KEYS = ['branchesTrue'];
      const MAX_KEYS = 20000;
      const MAX_KEY_LENGTH = 512;
      const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

      if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
        throw new Error('Invalid coverage summary root');
      }

      const entries = Object.entries(summary);
      if (entries.length === 0 || entries.length > MAX_KEYS) {
        throw new Error('Invalid coverage summary size');
      }

      const normalized = {};
      let hasNonTotal = false;

      for (const [file, value] of entries) {
        if (typeof file !== 'string' || file.length === 0 || file.length > MAX_KEY_LENGTH || CONTROL_CHARS.test(file)) {
          throw new Error('Invalid coverage summary key');
        }

        // Producer and consumer workspaces may have different absolute paths.
        const key = file === 'total' ? 'total' : file.replace(/^.*\/src\//, 'src/');

        // Strict allowlist: only "total" or "src/..."
        if (key !== 'total') {
          if (!key.startsWith('src/')) throw new Error('Disallowed coverage summary key');
          if (key.includes('..') || key.includes('\\') || CONTROL_CHARS.test(key)) {
            throw new Error('Unsafe coverage summary key');
          }
          hasNonTotal = true;
        }

        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error('Invalid coverage summary entry');
        }

        const metricsOnly = Object.fromEntries(
          Object.entries(value).filter(([key]) => !IGNORED_METRIC_KEYS.includes(key))
        );
        const metricKeys = Object.keys(metricsOnly);
        if (metricKeys.some(k => !metrics.includes(k))) {
          throw new Error('Unexpected coverage metric key');
        }

        if (!metrics.every(metric =>
          Number.isFinite(value?.[metric]?.pct) &&
          value[metric].pct >= 0 &&
          value[metric].pct <= 100
        )) {
          throw new Error('Invalid coverage metric values');
        }

        normalized[key] = metricsOnly;
      }

      if (!normalized.total || !hasNonTotal) {
        throw new Error('Coverage summary missing total or file entries');
      }

      fs.mkdirSync('coverage', { recursive: true });
      fs.writeFileSync('coverage/coverage-summary.json', JSON.stringify(normalized));
      NODE
      then
        echo "available=true" >> "$GITHUB_OUTPUT"
      else
        echo "::warning::Coverage artifact is missing or invalid; running coverage locally"
      fi

  - name: Run coverage
    id: coverage
    if: steps.coverage-artifact.outputs.available != 'true'
    run: |
      set +e
      set -o pipefail
      npm run test:coverage 2>&1 | tee /tmp/coverage-full.log | tail -20
      COVERAGE_EXIT=${PIPESTATUS[0]}
      if [ "${COVERAGE_EXIT}" -ne 0 ]; then
        echo "::warning::test:coverage exited with code ${COVERAGE_EXIT} (some tests may have failed); continuing with available coverage data"
      fi
      # Continue even if tests fail — this is a reporter, not a gate
      exit 0

  - name: Compute per-file coverage table
    id: coverage-table
    run: |
      {
        echo "COVERAGE_TABLE<<EOF"
        node -e "
          const fs = require('fs');
          const raw = fs.readFileSync('coverage/coverage-summary.json', 'utf8');
          const d = JSON.parse(raw);
          const SECURITY_CRITICAL = [
            'docker-manager',
            'host-iptables',
            'squid-config',
            'domain-patterns',
            'cli',
          ];
          const rows = Object.entries(d)
            .filter(([k]) => k !== 'total')
            .map(([k, v]) => ({
              file: k.replace(process.cwd() + '/', ''),
              stmts: v.statements.pct,
              branch: v.branches.pct,
              funcs: v.functions.pct,
              lines: v.lines.pct,
            }))
            .filter(r => r.stmts < 80 || SECURITY_CRITICAL.some(s => r.file.includes(s)))
            .sort((a, b) => a.stmts - b.stmts)
            .slice(0, 20);
          console.log('| File | Stmts | Branch | Funcs | Lines | Status |');
          console.log('|------|------:|-------:|------:|------:|--------|');
          rows.forEach(r => {
            const status = r.stmts >= 80 ? '✅' : r.stmts >= 50 ? '⚠️' : '❌';
            console.log(\`| \${r.file} | \${r.stmts}% | \${r.branch}% | \${r.funcs}% | \${r.lines}% | \${status} |\`);
          });
          const t = d.total;
          if (t) {
            console.log(\`| **TOTAL** | **\${t.statements.pct}%** | **\${t.branches.pct}%** | **\${t.functions.pct}%** | **\${t.lines.pct}%** | |\`);
          }
        " 2>/dev/null || echo "Coverage data not available"
        echo "EOF"
      } >> "$GITHUB_OUTPUT"

  - name: Identify critical paths with low coverage
    id: critical-gaps
    run: |
      {
        echo "CRITICAL_GAPS<<EOF"
        node -e "
          const fs = require('fs');
          const raw = fs.readFileSync('coverage/coverage-summary.json', 'utf8');
          const d = JSON.parse(raw);
          const priority = [
            'src/docker-manager.ts',
            'src/host-iptables.ts',
            'src/squid-config.ts',
            'src/cli.ts',
            'src/domain-patterns.ts',
          ];
          priority.forEach(p => {
            const key = Object.keys(d).find(k => k.includes(p.replace('src/', '')));
            if (key && d[key]) {
              const v = d[key];
              const label = v.statements.pct < 50 ? '🔴 CRITICAL' : v.statements.pct < 80 ? '🟡 LOW' : '🟢 OK';
              console.log(\`\${label} \${p}: stmts=\${v.statements.pct}% branch=\${v.branches.pct}% funcs=\${v.functions.pct}%\`);
            } else {
              console.log(\`⬜ NOT FOUND: \${p}\`);
            }
          });
        " 2>/dev/null || echo "Coverage data not available"
        echo "EOF"
      } >> "$GITHUB_OUTPUT"

  - name: Identify exported functions in security-critical files
    id: func-audit
    run: |
      {
        echo "FUNC_AUDIT<<EOF"
        echo "=== host-iptables.ts ==="
        grep -nE "^export[[:space:]]+(async[[:space:]]+)?function|^export[[:space:]]+const" src/host-iptables.ts 2>/dev/null | head -20
        echo "=== squid-config.ts ==="
        grep -nE "^export[[:space:]]+(async[[:space:]]+)?function|^export[[:space:]]+const" src/squid-config.ts 2>/dev/null | head -20
        echo "=== domain-patterns.ts branch count ==="
        echo "if-branches: $(grep -cE "\\bif[[:space:]]*\\(" src/domain-patterns.ts 2>/dev/null || echo 0)"
        echo "switch-branches: $(grep -cE "\\bswitch[[:space:]]*\\(" src/domain-patterns.ts 2>/dev/null || echo 0)"
        echo "Test files: $(find src -name '*.test.ts' | wc -l) / Source files: $(find src -name '*.ts' ! -name '*.test.ts' | wc -l)"
        echo "EOF"
      } >> "$GITHUB_OUTPUT"

  - name: Identify recently changed source files
    id: recent-changes
    run: |
      {
        echo "RECENT_FILES<<EOF"
        if [ "$(git rev-parse --is-shallow-repository)" = "true" ]; then
          git fetch --shallow-since="7 days ago" --no-tags origin HEAD
        fi
        git log --since="7 days ago" --name-only --format="" | grep -E "^src/.*\.ts$" | sort -u | head -10
        echo "---"
        git log --since="7 days ago" -p -- "src/*.ts" 2>/dev/null | grep -E "^\\+.*export.*function|^\\+.*export.*const.*=.*\\(" | head -10
        echo "EOF"
      } >> "$GITHUB_OUTPUT"

  - name: Identify top coverage gaps for agent brief
    run: |
      mkdir -p /tmp/gh-aw/agent
      {
        node -e "
          const fs = require('fs');
          const d = JSON.parse(fs.readFileSync('coverage/coverage-summary.json','utf8'));
          const SEC = ['docker-manager','host-iptables','squid-config','domain-patterns','cli'];
          const gaps = Object.entries(d)
            .filter(([k]) => k !== 'total')
            .map(([k, v]) => ({
              file: k.replace(process.cwd() + '/', ''),
              stmts: v.statements.pct,
              branch: v.branches.pct,
              isSec: SEC.some(s => k.includes(s)),
            }))
            .filter(r => r.stmts < 80)
            .sort((a, b) => (b.isSec - a.isSec) || (a.stmts - b.stmts))
            .slice(0, 5);
          if (!gaps.length) {
            console.log('All files >= 80% coverage. No gaps found.');
          } else {
            gaps.forEach(g => {
              const tag = g.isSec ? '[SECURITY]' : g.stmts < 50 ? '[CRITICAL]' : '[LOW]';
              console.log(tag + ' ' + g.file + ': stmts=' + g.stmts + '% branch=' + g.branch + '%');
            });
          }
        " 2>/dev/null || echo "Coverage data unavailable"
      } > /tmp/gh-aw/agent/coverage-gaps-brief.txt

  - name: Pre-build discussion template
    id: discussion-template
    env:
      EXPR_STEPS_CRITICAL_GAPS_OUTPUTS_CRITICAL_GAPS: ${{ steps.critical-gaps.outputs.CRITICAL_GAPS }}
      EXPR_STEPS_COVERAGE_TABLE_OUTPUTS_COVERAGE_TABLE: ${{ steps.coverage-table.outputs.COVERAGE_TABLE }}
      EXPR_STEPS_FUNC_AUDIT_OUTPUTS_FUNC_AUDIT: ${{ steps.func-audit.outputs.FUNC_AUDIT }}
      EXPR_STEPS_RECENT_CHANGES_OUTPUTS_RECENT_FILES: ${{ steps.recent-changes.outputs.RECENT_FILES }}
      EXPR_GITHUB_EVENT_NAME: ${{ github.event_name }}
    run: |
      mkdir -p /tmp/gh-aw/agent
      {
        TODAY=$(date -u +"%Y-%m-%d")
        echo "## 📊 Test Coverage Report — ${TODAY}"
        echo ""
        echo "### Overall Coverage"
        echo ""
        node -e "
          const fs = require('fs');
          const d = JSON.parse(fs.readFileSync('coverage/coverage-summary.json', 'utf8'));
          const t = d.total;
          if (t) {
            console.log('| Metric | Coverage |');
            console.log('|--------|---------|');
            console.log(\`| Statements | \${t.statements.pct}% |\`);
            console.log(\`| Branches | \${t.branches.pct}% |\`);
            console.log(\`| Functions | \${t.functions.pct}% |\`);
            console.log(\`| Lines | \${t.lines.pct}% |\`);
          }
        " 2>/dev/null || echo "Coverage data unavailable"
        echo ""
        echo "### 🛡️ Security-Critical Path Status"
        echo '```'
        echo "$EXPR_STEPS_CRITICAL_GAPS_OUTPUTS_CRITICAL_GAPS"
        echo '```'
        echo ""
        echo "### 📋 Coverage Table"
        echo ""
        echo "$EXPR_STEPS_COVERAGE_TABLE_OUTPUTS_COVERAGE_TABLE"
        echo ""
        echo "### 🔧 Function Audit"
        echo '```'
        echo "$EXPR_STEPS_FUNC_AUDIT_OUTPUTS_FUNC_AUDIT"
        echo '```'
        echo ""
        echo "### 📅 Recent Source Changes (last 7 days)"
        echo '```'
        echo "$EXPR_STEPS_RECENT_CHANGES_OUTPUTS_RECENT_FILES"
        echo '```'
        echo ""
        echo "---"
        echo "*Generated by test-coverage-reporter workflow. Trigger: \`$EXPR_GITHUB_EVENT_NAME\`*"
      } > /tmp/gh-aw/agent/coverage-report-template.txt
---

# Test Coverage Reporter

You are a code quality analyst for `${{ github.repository }}`. Your mission is to measure test coverage, identify coverage regressions and gaps in security-critical paths, and post a clear trend report as a GitHub Discussion.

## Repository Context

This is **gh-aw-firewall**, a security-critical network firewall. Test coverage is especially important for:

- **`src/host-iptables.ts`** — generates iptables rules for network isolation
- **`src/squid-config.ts`** — generates domain ACL rules for HTTP/HTTPS filtering
- **`src/docker-manager.ts`** — container lifecycle management (3,900+ lines)
- **`src/domain-patterns.ts`** — domain pattern matching and validation
- **`src/cli.ts`** — main entry point and orchestration

## Pre-computed Coverage Data

The test suite has already run and all coverage metrics and recent source changes were pre-computed. The report template at `/tmp/gh-aw/agent/coverage-report-template.txt` contains the overall coverage, security-critical path status, per-file coverage table, function audit, and source change history for the last 7 days. Use this data — **do not re-run npm test or npm run test:coverage, run git log, or read coverage summary files**.

## Your Task

Run `cat /tmp/gh-aw/agent/coverage-report-template.txt` to read the complete pre-computed report, then run `cat /tmp/gh-aw/agent/coverage-gaps-brief.txt` to obtain the top coverage gaps (pre-identified). Use both files to write a complete coverage discussion that follows this structure:

- `## 📊 Test Coverage Report — YYYY-MM-DD`
- `### Overall Coverage`
- `### 🛡️ Security-Critical Path Status`
- `### 📋 Coverage Table`
- `### 🔧 Function Audit`
- `### 📅 Recent Source Changes (last 7 days)`
- `### 🔎 Notable Findings` (2–4 bullets)
- `### 🎯 Recommendations` (3 prioritized High/Medium/Low items)

Preserve the data sections from the pre-computed report template, add your findings and recommendations using that data and the coverage-gaps brief, and call `create_discussion` with the full final body.

## Guidelines

- **Data-driven**: Base all claims on the pre-computed coverage data — don't speculate
- **Security focus**: Always call out gaps in `host-iptables.ts`, `squid-config.ts`, `domain-patterns.ts`
- **Actionable**: Recommendations should be specific enough for a developer to act on
- **Concise**: The discussion body should be scannable, not a wall of text
- **No code changes**: This is a reporting workflow only — do not modify source files or tests
- **No duplicate discussions**: If coverage is already >= 80% across all files and no security-critical gaps exist, note this in the log and skip creating a discussion