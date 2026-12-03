---
description: Smoke test that validates --allow-host-service-ports by connecting to Redis and PostgreSQL GitHub Actions services from inside the AWF sandbox
on:
  roles: all
  schedule: every 12h
  workflow_dispatch:
  label_command:
    name: ready-for-aw
    events: [pull_request]
    remove_label: false
  reaction: "rocket"
permissions:
  copilot-requests: write
  contents: read
  pull-requests: read
  issues: read
  actions: read
name: Smoke Services
engine:
  id: copilot
  version: 1.0.101
  checksums-sha256: 018625eac68670d66ede904b9b82cdcd6ab8f87ba20e6e1fbdf0b62c8295d5be
services:
  redis:
    image: redis:7-alpine
    ports:
      - 6379:6379
    options: >-
      --health-cmd "redis-cli ping"
      --health-interval 10s
      --health-timeout 5s
      --health-retries 5
  postgres:
    image: postgres:15-alpine
    env:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: testpass
      POSTGRES_DB: smoketest
    ports:
      - 5432:5432
    options: >-
      --health-cmd pg_isready
      --health-interval 10s
      --health-timeout 5s
      --health-retries 5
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
      hide-older-comments: true
    add-labels:
      allowed: [smoke-services]
    messages:
      footer: "> 🔌 *Service connectivity validated by [{workflow_name}]({run_url})*"
      run-started: "🔌 [{workflow_name}]({run_url}) is testing service connectivity for this {event_type}..."
      run-success: "🔌 [{workflow_name}]({run_url}) — All services reachable! ✅"
      run-failure: "🔌 [{workflow_name}]({run_url}) — Service connectivity {status} ⚠️"
timeout-minutes: 10
sandbox:
  agent:
    id: awf
    runtime: docker-sudo-iptables
strict: true
steps:
  - name: Build local AWF smoke images
    timeout-minutes: 35
    run: bash "${RUNNER_TEMP}/awf-smoke/build-smoke-images.sh"
  - name: Pre-install service client tools
    run: |
      sudo apt-get update -qq && sudo apt-get install -y -qq redis-tools postgresql-client
      echo "redis-cli: $(redis-cli --version)"
      echo "psql: $(psql --version)"
  - name: Require sandbox service connectivity
    timeout-minutes: 3
    run: |
      evidence_file="${SMOKE_SERVICES_EVIDENCE_FILE:-/tmp/gh-aw/smoke-services/connectivity.txt}"
      mkdir -p "$(dirname "$evidence_file")"
      rm -f "$evidence_file"
      probe_output=$(sudo /usr/local/bin/awf \
        --image-registry awf-smoke --image-tag "${AWF_SMOKE_IMAGE_TAG:?}" --skip-pull \
        --allow-domains github.com --allow-host-service-ports 5432,6379 \
        --legacy-security -- /bin/bash -ceu '
          redis_reply=$(timeout 10 redis-cli -h host.docker.internal -p 6379 PING)
          test "$redis_reply" = PONG
          echo "REDIS=$redis_reply"
          pg_isready -h host.docker.internal -p 5432 -U postgres -t 10
          echo "PG_READY=accepting connections"
          pg_reply=$(PGPASSWORD=testpass PGCONNECT_TIMEOUT=10 psql -h host.docker.internal -p 5432 -U postgres -d smoketest -v ON_ERROR_STOP=1 -t -A -c "SELECT 1")
          test "$pg_reply" = 1
          echo "PG_QUERY=$pg_reply"
        ')
      printf '%s\n' "$probe_output"
      for line in REDIS=PONG "PG_READY=accepting connections" PG_QUERY=1; do
        grep -Fxq "$line" <<<"$probe_output"
      done
      printf '%s\n' REDIS=PONG "PG_READY=accepting connections" PG_QUERY=1 STATUS=PASS > "$evidence_file"
post-steps:
  - name: Validate safe outputs were invoked
    env:
      OUTPUTS_FILE: ${{ steps.set-runtime-paths.outputs.GH_AW_SAFE_OUTPUTS }}
    run: |
      if [ ! -s "$OUTPUTS_FILE" ]; then
        echo "::error::No safe outputs were invoked. Smoke tests require the agent to call safe output tools."
        exit 1
      fi
      echo "Safe output entries found: $(wc -l < "$OUTPUTS_FILE")"
      if [ "$GITHUB_EVENT_NAME" = "pull_request" ]; then
        if ! grep -q '"add_comment"' "$OUTPUTS_FILE"; then
          echo "::error::Agent did not call add_comment on a pull_request trigger."
          exit 1
        fi
        echo "add_comment verified for PR trigger"
      fi
      echo "Safe output validation passed"
---

# Smoke Test: GitHub Actions Services Connectivity

**IMPORTANT: Keep all outputs extremely short and concise. Use single-line responses where possible. No verbose explanations.**

## Test Requirements

Report whether the AWF sandbox reached GitHub Actions service containers running on the host via `host.docker.internal`. A deterministic pre-agent step already ran Redis `PING`, PostgreSQL `pg_isready`, and PostgreSQL `SELECT 1` inside AWF and persisted only non-secret results. Do NOT rerun these checks, connect to any service, or install packages.

Read the evidence with one command:

```bash
cat /tmp/gh-aw/smoke-services/connectivity.txt
```

Interpret results (each line must match exactly):
- Redis: ✅ if the file contains `REDIS=PONG`
- PostgreSQL pg_isready: ✅ if the file contains `PG_READY=accepting connections`
- PostgreSQL SELECT 1: ✅ if the file contains `PG_QUERY=1`

Overall PASS only if all three lines and `STATUS=PASS` are present. If the file is missing or unreadable, mark every check ❌; otherwise mark each missing line ❌. Any ❌ means overall FAIL.

## Output

Use the `item_number` from the triggering event: `${{ github.event.pull_request.number || inputs.item_number }}` (the PR number or the optional manual dispatch input); never guess a target from schedule or workflow metadata.

- If a target is present, call `add_comment` exactly once with a brief comment (max 5-10 lines) summarizing which checks succeeded (✅) and which failed (❌), plus overall PASS or FAIL. If every check succeeded, call `add_labels` after `add_comment` to apply the `smoke-services` label. Do not call `noop` after these outputs.
- If no target is present (scheduled runs or manual dispatches without `item_number`), call `noop` exactly once with a brief check summary and overall PASS or FAIL. Do not call `add_comment` or `add_labels`.