---
description: Smoke test workflow that validates the feature by testing host binary access and comparing versions
on:
  roles: all
  workflow_dispatch:
  label_command:
    name: ready-for-aw
    events: [pull_request]
    remove_label: false
  reaction: "rocket"
permissions:
  copilot-requests: write
  contents: read
  issues: read
  pull-requests: read

name: Smoke Chroot
engine:
  id: copilot
  version: 1.0.101
  checksums-sha256: 018625eac68670d66ede904b9b82cdcd6ab8f87ba20e6e1fbdf0b62c8295d5be
sandbox:
  agent:
    id: awf
strict: false
network:
  allowed:
    - defaults
    - github
tools:
  github:
    mode: gh-proxy
    toolsets: [repos, pull_requests]
  bash:
    - "*"
safe-outputs:
    threat-detection:
      enabled: false
    add-comment:
      hide-older-comments: true
    add-labels:
      allowed: [smoke-chroot]
    messages:
      footer: "> Tested by [{workflow_name}]({run_url})"
      run-started: "**Testing chroot feature** [{workflow_name}]({run_url}) is validating functionality..."
      run-success: "**Chroot tests passed!** [{workflow_name}]({run_url}) - All security and functionality tests succeeded."
      run-failure: "**Chroot tests failed** [{workflow_name}]({run_url}) {status} - See logs for details."
timeout-minutes: 20
steps:
  - name: Setup Go
    uses: actions/setup-go@d8cbb8045d7f43706b9177cceb36c1f91a6644d5  # v7.1.0
    with:
      go-version: '1.22'
  - name: Capture host versions for verification
    run: |
      echo "=== Capturing host versions for post-verification ==="
      mkdir -p /tmp/gh-aw/chroot-test
      {
        echo "HOST_PYTHON_VERSION='$(python3 --version 2>&1 | head -1)'"
        echo "HOST_NODE_VERSION='$(node --version 2>&1 | head -1)'"
        echo "HOST_GO_VERSION='$(go version 2>&1 | head -1)'"
      } > /tmp/gh-aw/chroot-test/host-versions.env
      cat /tmp/gh-aw/chroot-test/host-versions.env
  - name: Install awf dependencies
    run: |
      max_attempts=3
      for attempt in $(seq 1 "$max_attempts"); do
        if npm ci; then
          break
        fi
        if [ "$attempt" -eq "$max_attempts" ]; then
          echo "npm ci failed after $max_attempts attempts"
          exit 1
        fi
        delay=$((attempt * 10))
        echo "npm ci failed (attempt $attempt/$max_attempts); retrying in ${delay}s"
        sleep "$delay"
      done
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
  - name: Set up Docker Buildx
    id: chroot-builder
    uses: docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069 # v4.4.1
  - name: Build local containers
    # Use the action's cache runtime without exporting its token to later PR steps.
    uses: actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3 # v9.0.0
    env:
      # Only manual main runs refresh package layers and write caches; PRs only read.
      EXPORT_BUILD_CACHE: ${{ github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' }}
    with:
      script: |
        for (const image of ['squid', 'agent']) {
          const cache = `type=gha,version=2,scope=smoke-chroot-${image}`;
          const args = ['buildx', 'build', '--load', '--progress=plain', '--cache-from', cache];
          if (process.env.EXPORT_BUILD_CACHE === 'true') {
            args.push('--no-cache', '--cache-to', `${cache},mode=max,ignore-error=true`);
          }
          if (image === 'agent') {
            args.push('--build-arg', `USER_UID=${process.getuid()}`, '--build-arg', `USER_GID=${process.getgid()}`);
          }
          const started = Date.now();
          try {
            await exec.exec('docker', [...args, '-t', `ghcr.io/github/gh-aw-firewall/${image}:latest`, `containers/${image}/`]);
          } finally {
            await core.summary.addRaw(`- ${image} build: ${Math.round((Date.now() - started) / 1000)}s`, true).write();
          }
        }
  - name: Run chroot version tests
    env:
      BUILDX_BUILDER: ${{ steps.chroot-builder.outputs.name }}
    run: |
      echo "=== Running chroot version tests ==="

      # Capture GOROOT for chroot tests
      export GOROOT=$(go env GOROOT)

      # Keep raw awf output so FAILED results can be diagnosed from the step log.
      RAW_DIR=/tmp/gh-aw/chroot-test
      show_raw_on_failure() {
        if [ "$2" = "FAILED" ]; then
          echo "::group::Raw $1 chroot output (last 200 lines)"
          tail -n 200 "$RAW_DIR/$1-raw.log" || true
          echo "::endgroup::"
        fi
      }

      # Test Python version in chroot
      echo "Testing Python..."
      CHROOT_PYTHON=$(awf --build-local --allow-domains localhost -- sh -c 'printf "AWF_PYTHON_VERSION="; python3 --version' > "$RAW_DIR/python-raw.log" 2>&1 && sed -nE 's/^AWF_PYTHON_VERSION=(Python [0-9]+\.[0-9]+\.[0-9]+)$/\1/p' "$RAW_DIR/python-raw.log" | grep .) || CHROOT_PYTHON="FAILED"
      show_raw_on_failure python "$CHROOT_PYTHON"

      # Test Node version in chroot
      echo "Testing Node..."
      CHROOT_NODE=$(awf --build-local --allow-domains localhost -- sh -c 'printf "AWF_NODE_VERSION="; node --version' > "$RAW_DIR/node-raw.log" 2>&1 && sed -nE 's/^AWF_NODE_VERSION=(v[0-9]+\.[0-9]+\.[0-9]+)$/\1/p' "$RAW_DIR/node-raw.log" | grep .) || CHROOT_NODE="FAILED"
      show_raw_on_failure node "$CHROOT_NODE"

      # Test Go version in chroot ("go version" prints "go version goX.Y.Z os/arch")
      echo "Testing Go..."
      CHROOT_GO=$(awf --build-local --allow-domains localhost -- sh -c 'printf "AWF_GO_VERSION="; go version' > "$RAW_DIR/go-raw.log" 2>&1 && sed -nE 's/^AWF_GO_VERSION=go version (go[0-9]+\.[0-9]+(\.[0-9]+)?)( .*)?$/\1/p' "$RAW_DIR/go-raw.log" | grep .) || CHROOT_GO="FAILED"
      show_raw_on_failure go "$CHROOT_GO"

      # Save chroot versions
      {
        echo "CHROOT_PYTHON_VERSION=$CHROOT_PYTHON"
        echo "CHROOT_NODE_VERSION=$CHROOT_NODE"
        echo "CHROOT_GO_VERSION=$CHROOT_GO"
      } > /tmp/gh-aw/chroot-test/chroot-versions.env

      cat /tmp/gh-aw/chroot-test/chroot-versions.env

      # Compare versions and create results
      source /tmp/gh-aw/chroot-test/host-versions.env

      PYTHON_MATCH="NO"
      NODE_MATCH="NO"
      GO_MATCH="NO"

      # Compare Python (extract version number - chroot already extracted as "Python X.Y.Z")
      HOST_PY_NUM=$(echo "$HOST_PYTHON_VERSION" | sed -nE 's/.*(Python [0-9]+\.[0-9]+\.[0-9]+).*/\1/p')
      CHROOT_PY_NUM="$CHROOT_PYTHON"
      [ "$HOST_PY_NUM" = "$CHROOT_PY_NUM" ] && [ -n "$HOST_PY_NUM" ] && PYTHON_MATCH="YES"

      # Compare Node (extract version number - already extracted as v\d+.\d+.\d+)
      HOST_NODE_NUM=$(echo "$HOST_NODE_VERSION" | sed -nE 's/.*(v[0-9]+\.[0-9]+\.[0-9]+).*/\1/p')
      CHROOT_NODE_NUM="$CHROOT_NODE"
      [ "$HOST_NODE_NUM" = "$CHROOT_NODE_NUM" ] && [ -n "$HOST_NODE_NUM" ] && NODE_MATCH="YES"

      # Compare Go (extract version number - chroot already extracted as "goX.Y.Z")
      HOST_GO_NUM=$(echo "$HOST_GO_VERSION" | sed -nE 's/.*(go[0-9]+\.[0-9]+(\.[0-9]+)?).*/\1/p')
      CHROOT_GO_NUM="$CHROOT_GO"
      [ "$HOST_GO_NUM" = "$CHROOT_GO_NUM" ] && [ -n "$HOST_GO_NUM" ] && GO_MATCH="YES"

      # Create results summary
      {
        echo "PYTHON_MATCH=$PYTHON_MATCH"
        echo "NODE_MATCH=$NODE_MATCH"
        echo "GO_MATCH=$GO_MATCH"
        echo "HOST_PY_NUM=$HOST_PY_NUM"
        echo "CHROOT_PY_NUM=$CHROOT_PY_NUM"
        echo "HOST_NODE_NUM=$HOST_NODE_NUM"
        echo "CHROOT_NODE_NUM=$CHROOT_NODE_NUM"
        echo "HOST_GO_NUM=$HOST_GO_NUM"
        echo "CHROOT_GO_NUM=$CHROOT_GO_NUM"
      } > /tmp/gh-aw/chroot-test/results.env

      cat /tmp/gh-aw/chroot-test/results.env

      # Determine overall result
      if [ "$PYTHON_MATCH" = "YES" ] && [ "$NODE_MATCH" = "YES" ] && [ "$GO_MATCH" = "YES" ]; then
        echo "ALL_TESTS_PASSED=true" >> /tmp/gh-aw/chroot-test/results.env
        echo "=== ALL CHROOT TESTS PASSED ==="
      else
        echo "ALL_TESTS_PASSED=false" >> /tmp/gh-aw/chroot-test/results.env
        echo "=== SOME CHROOT TESTS FAILED ==="
      fi
  - name: Cleanup test containers
    if: always()
    run: |
      docker rm -f awf-squid awf-agent awf-iptables-init awf-api-proxy awf-cli-proxy awf-cli-proxy-mcpg || true
      docker network rm awf-net || true
  - name: Ensure .copilot directory permissions
    run: |
      mkdir -p /home/runner/.copilot
      sudo chown -R runner:runner /home/runner/.copilot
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

# Analyze Chroot Test Results

The chroot version comparison tests have already been executed in the setup steps. Your job is to analyze the results and report them.

## Step 1: Read Test Results

Read the test results from the files created during setup:

```bash
cat /tmp/gh-aw/chroot-test/host-versions.env
cat /tmp/gh-aw/chroot-test/chroot-versions.env
cat /tmp/gh-aw/chroot-test/results.env
```

## Step 2: Create Summary Comment

Based on the results, add a comment to the PR with a comparison table:

| Runtime | Host Version | Chroot Version | Match? |
|---------|--------------|----------------|--------|
| Python  | (from HOST_PY_NUM) | (from CHROOT_PY_NUM) | (PYTHON_MATCH) |
| Node.js | (from HOST_NODE_NUM) | (from CHROOT_NODE_NUM) | (NODE_MATCH) |
| Go      | (from HOST_GO_NUM) | (from CHROOT_GO_NUM) | (GO_MATCH) |

## Step 3: Add Label if Passed

If ALL_TESTS_PASSED is true, add the `smoke-chroot` label to the PR.

Keep your comment brief and focused on the results.