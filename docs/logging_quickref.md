# Logging Quick Reference

## Using the AWF CLI

The firewall includes a built-in `awf logs` command for viewing and analyzing Squid proxy logs:

### Native Unified Agent Session Evidence

At teardown, AWF writes `awf-session-<unique-run-id>.jsonl` alongside the Squid
logs: directly in `--proxy-logs-dir`, or in the preserved `squid-logs-<run>`
directory when no log directory is configured (in the work directory when
containers are kept). This also applies to the Cloud Hypervisor backend. The
exact path is logged and exported as `AWF_SESSION_ARTIFACT` through `GITHUB_ENV`
when available, only after the preserved file is verified. AWF clears that variable on invocation; collectors must use
this run's path, never a fixed filename or a glob over an old log directory.
The output is published atomically without overwriting existing files.
If `GITHUB_ENV` is inaccessible or is not a single-link regular file, AWF
cannot safely clear workflow-level discovery; disregard any inherited value
and use legacy logs. AWF does not follow symlinks to write that file.

AWF snapshots existing input before sidecars start and collects only new
append-only records; replaced or truncated logs and incomplete baselines cause
publication to be withheld. If the collection lock cannot be acquired, AWF
stops before starting sidecars, rather than mixing logs from concurrent runs.
If startup never reaches collection setup, no fragment is published. A stale
collection lock after an interrupted run also prevents publication until the
directory is safely cleaned or a fresh log directory is used.
Private enclave request-level logs are never included in the session fragment.
The API proxy also persists owner-only `proxy-events.jsonl` metadata in its
token-log directory so console-only events survive container removal. Its
existing stdout logging is unchanged.

AWF claims the **P (parser/normalizer) conformance class** for its emitted
`firewall.http_access`, `firewall.token_usage`, `firewall.model_routing`,
`firewall.upstream_error`, `firewall.steering`, `firewall.event`,
`firewall.adaptive_routing`, `model_routing.outcome`, and `model.inventory` source observations under the
[Unified Agent Session specification v2.20.2](https://github.github.com/gh-aw/specs/unified-agent-session-specification/).
Records use compact JSONL with source component, execution phase (from
`GH_AW_AWF_EXECUTION_COMPONENT`, or `agent` by default), relative source
path, and a zero-based **normalized event index**, not a raw line number.
Paths use the logical AWF log layout.
Observed timestamps are retained; missing timestamps are not invented.
Only allowlisted identifiers and accounting metadata are exported, not request
or response bodies, prompts, arbitrary diagnostics, credentials, or URL queries.

This is a **source fragment**, not a collector-owned unified session:
it intentionally omits `session.format` (T-UAS-064). A collector assembling a
file-format version 1 session must write its own single header and merge the
source records. An empty run produces an empty source fragment. Inputs are
limited to 32 MiB per source file and 1 MiB per JSONL record. AWF withholds the
entire fragment when a source or line exceeds its limit, when the proxy signals
`proxy-events.overflow` or `proxy_events_incomplete`, or when enabled proxy
metadata is unavailable or token-log initialization or writes fail.

The existing `access.log`, `audit.jsonl`, `token-usage.jsonl`, proxy logs, and
routing/model snapshots remain unchanged for compatibility throughout the
deprecation window. `awf logs stats` and `awf logs summary` continue reading the
existing Squid logs. AWF falls back from `audit.jsonl` to `access.log` when
the audit produces no normalized events. Collectors should prefer this run's
native evidence when available and otherwise fall back to their legacy parsers;
they must not
ingest both representations of the same observations.

#### Native Anthropic Classifier Rejection Diagnostics

When a native Anthropic (`provider: "anthropic"`, `/v1/messages`) routing
classifier attempt returns HTTP 2xx and the classifier validator rejects the
response, `model-routing.jsonl` keeps `degraded_reason: "invalid_classifier_output"`
and the proxy emits one protected `warn` event to `proxy-events.jsonl` (mode
`0600`) that projects unchanged into `awf-session-<unique-run-id>.jsonl` as a
`firewall.event` record.

Each event uses a fixed name of the form
`routing_classifier_anthropic_<reason>_stop_<stop_category>` tied to the
proxy's `request_id` (projected as `requestId` in `firewall.event`) and HTTP
`status`. Join `requestId` against `firewall.token_usage` / `token-usage.jsonl`
(`purpose: "routing_classification"`) for input, output, and cache token counts,
latency (`duration_ms`), model, and AI credits, and against OpenTelemetry spans
(`awf.request_id`) for timing and `awf.reasoning` (the reasoning token count
string when reported by the provider, defaulting to `"0"` when unavailable, so
`"0"` does not distinguish an unavailable reasoning count from measured zero
reasoning). `token-usage.jsonl` persists `reasoning_tokens` only for Decisions
endpoints, not `/v1/messages`; attempted classifier models and reasoning efforts
are recorded in `model-routing.jsonl` (`stage: "classification"`).
`proxy-events.jsonl` also retains `provider` and the canonical `model`, while
`firewall.event` projects only `event`, `level`, `status`, and `requestId`.

| `<reason>` | Meaning |
|---|---|
| `missing_text` | No `type: "text"` block in `content` (such as a thinking-only reply), a single empty or whitespace-only text block, or a non-object JSON envelope. |
| `ambiguous_text` | More than one `type: "text"` block in `content`. |
| `malformed_json` | Unparseable JSON response body, truncated JSON, or a text block that does not parse as plain JSON or a supported fenced JSON block. |
| `schema_rejected` | Parsed JSON failed the classifier output schema (`labels` or `mode`). |

| `<stop_category>` | Meaning |
|---|---|
| `max_tokens` | Provider explicitly reported `stop_reason: "max_tokens"` (provider-confirmed output limit). |
| `other` | Provider explicitly reported another recognized Anthropic stop reason (`end_turn`, `stop_sequence`, `tool_use`, `pause_turn`, `refusal`, or `model_context_window_exceeded`). |
| `unknown` | `stop_reason` was absent, `null`, unrecognized, or the response envelope was not parseable JSON. |

**Limits and privacy:**

- Only native Anthropic Messages classification rejections emit these events. Valid responses (including a complete, valid classification whose `stop_reason` is `"max_tokens"`), non-2xx/availability/timeout failures, and other providers (including Copilot Claude Messages) are unchanged and emit no rejection event.
- Output limits are never inferred from output or reasoning token counts; missing or unrecognized `stop_reason` values always report `unknown`.
- Prompts, response bodies, reasoning content, arbitrary provider strings, and parser error messages are never logged. The diagnostic does not retain which schema field failed.
- Emission is best-effort: missing request IDs or log write failures never affect validation, retry count, metering, or degraded selection.

### View Logs in Real-Time

```bash
# Follow logs in real-time (like tail -f)
awf logs -f

# Follow with PID tracking to identify which process made each request
awf logs -f --with-pid

# Follow with JSON output
awf logs -f --format json
```

### View Historical Logs

```bash
# View logs from last run (pretty format, default)
awf logs

# View logs from specific directory
awf logs --source /tmp/squid-logs-1234567890

# Raw format (no colorization)
awf logs --format raw

# JSON format for scripting
awf logs --format json
```

If startup failed before Squid wrote `access.log`, `awf logs` identifies the
startup diagnostic instead of streaming an older run. Use `awf logs summary`
to read it, or pass the same `--source` directory to both commands.

### List Available Log Sources

```bash
# Find all preserved log directories
awf logs --list
```

### Generate Statistics

```bash
# Show aggregated stats (pretty terminal output)
awf logs stats

# JSON format for scripting
awf logs stats --format json

# Markdown format
awf logs stats --format markdown
```

### Generate Summary for GitHub Actions

```bash
# Add summary to GitHub Actions step summary
awf logs summary >> $GITHUB_STEP_SUMMARY

# Also available in JSON and pretty formats
awf logs summary --format json
```

### Audit Policy Rule Matching

```bash
# Show which policy rule caused each allow/deny decision
awf logs audit

# Filter to denied requests only
awf logs audit --decision denied

# Filter by domain
awf logs audit --domain github.com
```

> Requires `policy-manifest.json` — run awf with `--audit-dir <path>` to generate audit artifacts.

**CLI Options:**
| Flag | Description |
|------|-------------|
| `-f, --follow` | Follow log output in real-time (like `tail -f`) |
| `--format <format>` | Output format: `raw`, `pretty`, `json` |
| `--source <path>` | Path to log directory or `"running"` for live container |
| `--list` | List available log sources |
| `--with-pid` | Enrich logs with PID/process info (requires `-f`) |

**Statistics Commands:**
| Command | Description |
|---------|-------------|
| `awf logs stats` | Show aggregated statistics (total requests, allowed/denied counts, per-domain breakdown) |
| `awf logs summary` | Generate markdown summary (optimized for GitHub Actions) |
| `awf logs audit` | Enrich logs with policy rule matching (requires `policy-manifest.json` from `--audit-dir`) |

## Manual Docker Commands

For advanced use cases or when the CLI is not available, you can access logs directly via Docker:

### HTTP/HTTPS Traffic (Squid)
```bash
# View all logs
docker exec awf-squid cat /var/log/squid/access.log

# Follow in real-time
docker exec awf-squid tail -f /var/log/squid/access.log

# Show only blocked requests
docker exec awf-squid grep "TCP_DENIED" /var/log/squid/access.log

# Show only allowed requests
docker exec awf-squid grep "TCP_TUNNEL\|TCP_MISS" /var/log/squid/access.log
```

### Non-HTTP Traffic (iptables)

These logs are generated by host-level iptables rules in the DOCKER-USER chain and appear in the **host** kernel log, not inside the container:

```bash
# From host (requires sudo)
sudo dmesg | grep FW_BLOCKED

# Using journalctl (systemd)
sudo journalctl -k | grep FW_BLOCKED
```

## Log Format

### Squid Log Entry
```
timestamp client_ip:port domain dest_ip:port proto method status decision url user_agent
```

**Example (blocked):**
```
1760987995.318 172.20.98.20:55960 example.com:443 -:- 1.1 CONNECT 403 TCP_DENIED:HIER_NONE example.com:443 "curl/7.81.0"
```

**Example (allowed):**
```
1760987995.312 172.20.98.20:55952 github.com:443 140.82.116.3:443 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT github.com:443 "curl/7.81.0"
```

### iptables Log Entry
```
[kernel_time] [PREFIX] IN= OUT=interface SRC=source_ip DST=dest_ip PROTO=protocol SPT=src_port DPT=dst_port UID=uid
```

**Example (blocked UDP):**
```
[1234567.890] [FW_BLOCKED_UDP] IN= OUT=eth0 SRC=172.20.98.20 DST=1.1.1.1 PROTO=UDP SPT=12345 DPT=443
```

## Common Queries

### Find Blocked Domains
```bash
docker exec awf-squid grep "TCP_DENIED" /var/log/squid/access.log | awk '{print $3}' | sort -u
```

### Count Blocked Attempts by Domain
```bash
docker exec awf-squid grep "TCP_DENIED" /var/log/squid/access.log | awk '{print $3}' | sort | uniq -c | sort -rn
```

### Find All Unique Accessed Domains
```bash
docker exec awf-squid awk '{print $3}' /var/log/squid/access.log | sort -u
```

### Show Last 20 Blocked Requests
```bash
docker exec awf-squid grep "TCP_DENIED" /var/log/squid/access.log | tail -20
```

### Find QUIC/HTTP3 Block Attempts
```bash
sudo dmesg | grep "FW_BLOCKED_UDP" | grep "DPT=443"
```

### Convert Timestamps to Human-Readable
```bash
docker exec awf-squid cat /var/log/squid/access.log | \
  while IFS= read -r line; do
    ts=$(echo "$line" | awk '{print $1}')
    rest=$(echo "$line" | cut -d' ' -f2-)
    echo "$(date -d @${ts} '+%Y-%m-%d %H:%M:%S') $rest"
  done
```

### Export Blocked Domains to File
```bash
docker exec awf-squid grep "TCP_DENIED" /var/log/squid/access.log | \
  awk '{print $3}' | sort -u > blocked_domains.txt
```

## PID/Process Tracking

The `awf logs` command supports real-time PID tracking using the `--with-pid` flag (see "Using the AWF CLI" section above for examples).

When enabled, logs include:
| Field | Description |
|-------|-------------|
| `pid` | Process ID that made the request |
| `cmdline` | Full command line of the process |
| `comm` | Short command name (from `/proc/[pid]/comm`) |
| `inode` | Socket inode for advanced correlation |

### Limitations

- **Real-time only**: PID tracking requires `-f` (follow mode)
- **Linux only**: Requires `/proc` filesystem access
- **Ephemeral**: Process must still be running; historical logs cannot be enriched

### Use Cases

- Identify which MCP server or tool made a specific request
- Trace data exfiltration attempts to specific commands
- Audit agent network behavior for compliance

## Decision Codes

| Code | Meaning | Action |
|------|---------|--------|
| `TCP_DENIED:HIER_NONE` | **Blocked** | Domain not in allowlist |
| `TCP_TUNNEL:HIER_DIRECT` | **Allowed** | HTTPS tunneled successfully |
| `TCP_MISS:HIER_DIRECT` | **Allowed** | HTTP request forwarded |

## Status Codes

| Code | Meaning |
|------|---------|
| `200` | Request allowed and successful |
| `403` | Request blocked (domain not in allowlist) |
| `502` | Bad Gateway (destination unreachable) |
| `503` | Service Unavailable (DNS resolution failed) |

## Real-Time Monitoring

### Watch Blocked Attempts
```bash
watch -n 1 'docker exec awf-squid grep TCP_DENIED /var/log/squid/access.log | tail -20'
```

### Count by Domain (Updates Every 5 Seconds)
```bash
watch -n 5 'docker exec awf-squid grep TCP_DENIED /var/log/squid/access.log | awk "{print \$3}" | sort | uniq -c | sort -rn | head -10'
```

### Follow New Entries
```bash
docker exec awf-squid tail -f /var/log/squid/access.log | \
  grep --line-buffered "TCP_DENIED" | \
  while read -r line; do
    echo "[BLOCKED] $line"
  done
```

## Filtering by Field

### By Client IP
```bash
docker exec awf-squid awk '$2 ~ /^172\.20\.98\.20:/' /var/log/squid/access.log
```

### By Domain Pattern
```bash
docker exec awf-squid grep "github\.com" /var/log/squid/access.log
```

### By Status Code
```bash
docker exec awf-squid awk '$7 == 403' /var/log/squid/access.log
```

### By Time Range (Last Hour)
```bash
NOW=$(date +%s)
HOUR_AGO=$((NOW - 3600))
docker exec awf-squid awk -v start=$HOUR_AGO '$1 >= start' /var/log/squid/access.log
```

### By User Agent
```bash
docker exec awf-squid grep "curl" /var/log/squid/access.log
```

## Statistics

### Manual Statistics Queries

#### Total Requests
```bash
docker exec awf-squid wc -l /var/log/squid/access.log
```

#### Blocked vs Allowed Count
```bash
echo "Blocked: $(docker exec awf-squid grep -c TCP_DENIED /var/log/squid/access.log)"
echo "Allowed: $(docker exec awf-squid grep -cE 'TCP_TUNNEL|TCP_MISS' /var/log/squid/access.log)"
```

#### Top 10 Accessed Domains
```bash
docker exec awf-squid awk '{print $3}' /var/log/squid/access.log | \
  sort | uniq -c | sort -rn | head -10
```

#### Unique Client IPs
```bash
docker exec awf-squid awk '{split($2,a,":"); print a[1]}' /var/log/squid/access.log | sort -u
```

## Integration Examples

### Export to CSV
```bash
docker exec awf-squid cat /var/log/squid/access.log | \
  awk 'BEGIN{OFS=","} {print $1,$2,$3,$4,$5,$6,$7,$8,$9,$10}' > access.csv
```

### Send to Syslog
```bash
docker exec awf-squid tail -f /var/log/squid/access.log | \
  logger -t awf -n syslog.example.com -P 514
```

### Alert on Blocked Attempt
```bash
docker exec awf-squid tail -f /var/log/squid/access.log | \
  grep --line-buffered "TCP_DENIED" | \
  while read -r line; do
    # Send alert (email, Slack, etc.)
    echo "ALERT: Blocked access detected: $line" | mail -s "Firewall Alert" admin@example.com
  done
```

## Troubleshooting

### No Logs Appearing
```bash
# Check container is running
docker ps | grep awf-squid

# Check volume mount
docker inspect awf-squid | grep -A5 Mounts

# Check Squid is logging
docker exec awf-squid grep access_log /etc/squid/squid.conf
```

### Log File Too Large
```bash
# Check size
docker exec awf-squid ls -lh /var/log/squid/access.log

# Rotate manually
docker exec awf-squid squid -k rotate

# Clear logs (use with caution)
docker exec awf-squid sh -c "> /var/log/squid/access.log"
```

### Parse Errors
```bash
# Validate log format
docker exec awf-squid grep logformat /etc/squid/squid.conf

# Check for corrupted lines
docker exec awf-squid awk 'NF != 10' /var/log/squid/access.log
```

## See Also

- [Squid Log Filtering](squid_log_filtering.md) - Filtering Squid access logs
- [Troubleshooting](troubleshooting.md) - Common issues and fixes
- [README.md](../README.md) - Main project documentation

## Log Directory Layout

### Default (no `--proxy-logs-dir`)

All logs are written under the temporary work directory (`/tmp/awf-<timestamp>/`):

```
/tmp/awf-<timestamp>/
├── squid-logs/          # Squid access.log (owned by UID 13:13)
├── agent-logs/          # Copilot CLI logs (owned by host UID:GID)
├── agent-session-state/ # Session events.jsonl (owned by host UID:GID)
├── api-proxy-logs/      # API proxy sidecar logs (mode 0777)
├── cli-proxy-logs/      # CLI proxy logs (mode 0777)
└── router-logs/         # Model router logs, saved by AWF at teardown (mode 0700)
```

After cleanup, non-empty dirs are preserved to `/tmp/squid-logs-<ts>`, `/tmp/awf-agent-logs-<ts>`, etc.

### With `--proxy-logs-dir <path>`

When `--proxy-logs-dir` is specified (e.g., in GitHub Actions for artifact upload):

```
<proxy-logs-dir>/
├── access.log           # Squid writes DIRECTLY here (no subdirectory)
├── api-proxy-logs/      # API proxy logs in subdirectory
├── cli-proxy-logs/      # CLI proxy logs in subdirectory
└── router-logs/         # Model router logs in subdirectory (model routing only)
```

- `api-proxy-logs/agent-runtime/host-outcome.json`: Host-owned termination outcome record written by AWF before teardown for agent-isolated runtimes and log destinations (Docker/gVisor, Cloud Hypervisor, and NVX under AWF-masked firewall directories or non-agent-exposed log paths; omitted on `sbx` and agent-writable `--proxy-logs-dir` destinations). AWF clears `AWF_AGENT_RUNTIME_INVOCATION_ID` in `GITHUB_ENV` at startup, clears any prior outcome file after acquiring the exclusive log-directory lock, and writes a fresh JSON record (`schemaVersion`, `invocationId`, `outcome` of `exited`, `timed_out`, or `cancelled`, `exitCode`, optional `agentTimeoutMinutes`, and `recordedAt`) using component-by-component no-symlink traversal and read-only (`0444`) file publication inside the owner-writable `agent-runtime/` directory, exporting `AWF_AGENT_RUNTIME_INVOCATION_ID` in `GITHUB_ENV` on success. Only genuine expiry of AWF's configured agent timeout records `timed_out`; external `SIGTERM`/`SIGINT` cancellation records `cancelled`, and backends without authoritative timeout tracking never infer `timed_out` from exit code `124`.

**Note:** Squid logs write directly to `<proxy-logs-dir>` (not a `squid-logs/` subdirectory) for historical compatibility with GitHub Actions workflows that glob `<proxy-logs-dir>/access.log`. The api-proxy, cli-proxy and router logs use subdirectories to avoid filename collisions.

`router-logs/router.jsonl` holds the model router's JSON log records. The router writes them
only to stderr, so AWF stops the router first during teardown and copies its Docker log stream
there; the directory and file are readable only by the user who ran AWF. See
[Router Logs](awf-config-spec.md#router-logs).

### MCP Gateway Logs

MCP gateway logs are written to a fixed host path:

```
/tmp/gh-aw/mcp-logs/     # Host-visible, not inside workDir
```

This directory is pruned of subdirectories older than 24 hours on each AWF invocation.

### Ownership & Permissions (ARC/DinD)

On ARC/DinD runners with split filesystems, the Docker daemon may auto-create
bind-mount source directories as `root:root`, overriding host-side ownership.
AWF uses a triple-layer defense to ensure correct permissions:

1. **Host-side prep** (`workdir-setup.ts`): best-effort `chown` to service UID during workdir setup (runs even if the directory already exists)
2. **Container preflight** (`squid-service.ts`): `chown`/`chmod` inside the container before the service starts
3. **In-container repair** (`container-stop.ts`, `fixSquidLogPermissions()`): `chown` to the runner UID/GID plus `chmod -R a+rX` while the container is still running. Runs both before reading `access.log` for post-run diagnostics and before `docker compose down`

Each layer compensates for the others' failure modes across different topologies.
