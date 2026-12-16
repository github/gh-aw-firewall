#!/bin/bash
# Agent configuration and environment diagnostics sourced by entrypoint.sh.

configure_chromium_config() {
  # Run after privilege drop, in the command's filesystem view. Chromium's
  # Crashpad uses the default config home even with a temporary user-data-dir.
  local PATH=/usr/bin:/bin
  if [ -z "${CHROME_CONFIG_HOME:-}" ]; then
    # An unwritable /tmp must not prevent non-browser commands from starting.
    local default_home
    default_home="$(mktemp -d /tmp/awf-chromium.XXXXXX 2>/dev/null)" || return 0
    export CHROME_CONFIG_HOME="${default_home}"
    return 0
  fi

  local probe
  if [[ "${CHROME_CONFIG_HOME}" != /* ]] ||
    ! mkdir -p -- "${CHROME_CONFIG_HOME}" ||
    ! probe="$(mktemp -d "${CHROME_CONFIG_HOME}/.awf-write-check.XXXXXX")"; then
    echo "[entrypoint][ERROR] CHROME_CONFIG_HOME must be an absolute writable directory inside the sandbox. Set --env CHROME_CONFIG_HOME=/tmp/browser-config to use private browser state." >&2
    return 1
  fi
  rmdir -- "${probe}"
}


configure_claude_api_key() {
# Configure Claude Code API key helper
# This ensures the apiKeyHelper is properly configured in the config files
# The config files must exist before Claude Code starts for authentication to work
# We write to BOTH paths for compatibility:
#   - ~/.claude.json (legacy path, used by older Claude Code versions)
#   - ~/.claude/settings.json (used by Claude Code v2.1.81+)
# In chroot mode, we write to /host$HOME/... so files are accessible after chroot
if [ -n "$CLAUDE_CODE_API_KEY_HELPER" ]; then
  echo "[entrypoint] Claude Code API key helper configured: $CLAUDE_CODE_API_KEY_HELPER"

  # In chroot mode, write to /host path so files are accessible after chroot transition
  if [ "${AWF_CHROOT_ENABLED}" = "true" ]; then
    LEGACY_CONFIG_FILE="/host$HOME/.claude.json"
    SETTINGS_DIR="/host$HOME/.claude"
    local config_uid="${AWF_CHROOT_IDENTITY_UID:-${AWF_USER_UID:-1000}}"
    local config_gid="${AWF_CHROOT_IDENTITY_GID:-${AWF_USER_GID:-${config_uid}}}"
  else
    LEGACY_CONFIG_FILE="$HOME/.claude.json"
    SETTINGS_DIR="$HOME/.claude"
    local config_uid config_gid
    config_uid="$(id -u awfuser)"
    config_gid="$(id -g awfuser)"
  fi
  SETTINGS_FILE="$SETTINGS_DIR/settings.json"

  secure_claude_config_path() {
    chmod "$2" "$1" || return 1
    chown "${config_uid}:${config_gid}" "$1" 2>/dev/null || true
  }

  # Helper: write or validate apiKeyHelper in a config file
  write_api_key_helper() {
    local config_file="$1"
    local label="$2"

    if [ -f "$config_file" ]; then
      secure_claude_config_path "$config_file" 600
      if grep -q '"apiKeyHelper"' "$config_file"; then
        CONFIGURED_HELPER=$(grep -o '"apiKeyHelper":"[^"]*"' "$config_file" | cut -d'"' -f4)
        if [ "$CONFIGURED_HELPER" != "$CLAUDE_CODE_API_KEY_HELPER" ]; then
          # Overwrite stale path (e.g. a previous run's chroot-adjusted path)
          echo "[entrypoint] Updating apiKeyHelper in $label (was: $CONFIGURED_HELPER)"
          if AWF_CONFIG_FILE="$config_file" AWF_KEY_HELPER="$CLAUDE_CODE_API_KEY_HELPER" \
             node -e "
               const fs = require('fs');
               const f = process.env.AWF_CONFIG_FILE;
               const obj = JSON.parse(fs.readFileSync(f, 'utf8'));
               obj.apiKeyHelper = process.env.AWF_KEY_HELPER;
               fs.writeFileSync(f, JSON.stringify(obj) + '\n');
             " 2>/dev/null; then
            echo "[entrypoint] ✓ Updated apiKeyHelper in $label"
          else
            echo "{\"apiKeyHelper\":\"$CLAUDE_CODE_API_KEY_HELPER\"}" > "$config_file"
            echo "[entrypoint] ✓ Wrote apiKeyHelper to $label (overwrite fallback)"
          fi
        else
          echo "[entrypoint] ✓ $label apiKeyHelper validated"
        fi
      else
        echo "[entrypoint] $label exists but missing apiKeyHelper, merging..."
        # Use node to safely add apiKeyHelper to existing JSON without losing other fields
        # (e.g. hasCompletedOnboarding, session tokens, user preferences)
        if AWF_CONFIG_FILE="$config_file" AWF_KEY_HELPER="$CLAUDE_CODE_API_KEY_HELPER" \
           node -e "
             const fs = require('fs');
             const file = process.env.AWF_CONFIG_FILE;
             const helper = process.env.AWF_KEY_HELPER;
             let obj = {};
             try { obj = JSON.parse(fs.readFileSync(file, 'utf8')); } catch(e) {}
             obj.apiKeyHelper = helper;
             fs.writeFileSync(file, JSON.stringify(obj) + '\n');
           " 2>/dev/null; then
          echo "[entrypoint] ✓ Merged apiKeyHelper into $label"
        else
          # Fallback if node is unavailable or the file is not valid JSON
          echo "{\"apiKeyHelper\":\"$CLAUDE_CODE_API_KEY_HELPER\"}" > "$config_file"
          echo "[entrypoint] ✓ Wrote apiKeyHelper to $label (overwrite fallback)"
        fi
      fi
    else
      echo "[entrypoint] Creating $label with apiKeyHelper..."
      (umask 077; echo "{\"apiKeyHelper\":\"$CLAUDE_CODE_API_KEY_HELPER\"}" > "$config_file")
      secure_claude_config_path "$config_file" 600
      echo "[entrypoint] ✓ Created $label with apiKeyHelper: $CLAUDE_CODE_API_KEY_HELPER"
    fi
  }

  # Write to legacy path (~/.claude.json)
  write_api_key_helper "$LEGACY_CONFIG_FILE" "$LEGACY_CONFIG_FILE"

  # Write to settings path (~/.claude/settings.json) for Claude Code v2.1.81+
  (umask 077; mkdir -p "$SETTINGS_DIR")
  secure_claude_config_path "$SETTINGS_DIR" 700
  write_api_key_helper "$SETTINGS_FILE" "$SETTINGS_FILE"
fi
}

configure_jvm_proxy() {
# Pre-seed JVM build tool proxy configuration
# Java build tools (Maven, Gradle, sbt) do not honor HTTP_PROXY/HTTPS_PROXY env vars
# and need explicit proxy configuration files
if [ -n "$HTTP_PROXY" ]; then
  # Determine proxy host and port for JVM tools.
  # Prefer SQUID_PROXY_HOST/SQUID_PROXY_PORT (set by docker-manager.ts) over parsing HTTP_PROXY,
  # since HTTP_PROXY parsing is brittle (doesn't handle https://, credentials, IPv6, etc.)
  if [ -n "$SQUID_PROXY_HOST" ] && [ -n "$SQUID_PROXY_PORT" ]; then
    PROXY_HOST="$SQUID_PROXY_HOST"
    PROXY_PORT="$SQUID_PROXY_PORT"
  else
    # Fallback: extract from HTTP_PROXY (format: http://HOST:PORT)
    PROXY_HOST="${HTTP_PROXY#http://}"
    PROXY_HOST="${PROXY_HOST#https://}"
    PROXY_HOST="${PROXY_HOST#*@}"       # strip credentials if present
    PROXY_PORT="${PROXY_HOST##*:}"      # extract port after last colon
    PROXY_HOST="${PROXY_HOST%:*}"       # strip port
    PROXY_PORT="${PROXY_PORT:-3128}"    # default port
  fi

  # Determine path prefix for config files (chroot-aware, same pattern as .claude.json)
  if [ "${AWF_CHROOT_ENABLED}" = "true" ]; then
    JVM_HOME_PREFIX="/host${HOME}"
  else
    JVM_HOME_PREFIX="${HOME}"
  fi

  echo "[entrypoint] Pre-seeding JVM build tool proxy configuration (${PROXY_HOST}:${PROXY_PORT})..."

  # Maven proxy config (~/.m2/settings.xml)
  # Only create if the file does not already exist, to avoid clobbering user-provided settings
  if ! mkdir -p "${JVM_HOME_PREFIX}/.m2" 2>/dev/null || [ ! -w "${JVM_HOME_PREFIX}/.m2" ]; then
    echo "[entrypoint] ⚠ Cannot write ${JVM_HOME_PREFIX}/.m2 (read-only home); skipping Maven proxy config"
  elif [ ! -f "${JVM_HOME_PREFIX}/.m2/settings.xml" ]; then
    if cat > "${JVM_HOME_PREFIX}/.m2/settings.xml" << MAVEN_EOF
<settings>
  <proxies>
    <proxy>
      <id>awf-http</id>
      <active>true</active>
      <protocol>http</protocol>
      <host>${PROXY_HOST}</host>
      <port>${PROXY_PORT}</port>
    </proxy>
    <proxy>
      <id>awf-https</id>
      <active>true</active>
      <protocol>https</protocol>
      <host>${PROXY_HOST}</host>
      <port>${PROXY_PORT}</port>
    </proxy>
  </proxies>
</settings>
MAVEN_EOF
    then
      chown awfuser:awfuser "${JVM_HOME_PREFIX}/.m2/settings.xml" 2>/dev/null || true
      echo "[entrypoint] ✓ Created Maven proxy config (${JVM_HOME_PREFIX}/.m2/settings.xml)"
    else
      echo "[entrypoint] ⚠ Failed to write ${JVM_HOME_PREFIX}/.m2/settings.xml; skipping Maven proxy config"
    fi
  else
    echo "[entrypoint] ✓ Maven settings.xml already exists, skipping proxy config creation"
  fi

  # Gradle proxy config (~/.gradle/gradle.properties)
  # Only create if the file does not already exist, to avoid clobbering user-provided settings
  # (e.g., org.gradle.jvmargs, build cache settings, private repo credentials)
  if mkdir "${JVM_HOME_PREFIX}/.gradle" 2>/dev/null; then
    chown awfuser:awfuser "${JVM_HOME_PREFIX}/.gradle" 2>/dev/null || true
  fi
  if ! mkdir -p "${JVM_HOME_PREFIX}/.gradle" 2>/dev/null || [ ! -w "${JVM_HOME_PREFIX}/.gradle" ]; then
    echo "[entrypoint] ⚠ Cannot write ${JVM_HOME_PREFIX}/.gradle (read-only home); skipping Gradle proxy config"
  elif [ ! -f "${JVM_HOME_PREFIX}/.gradle/gradle.properties" ]; then
    if cat > "${JVM_HOME_PREFIX}/.gradle/gradle.properties" << GRADLE_EOF
systemProp.http.proxyHost=${PROXY_HOST}
systemProp.http.proxyPort=${PROXY_PORT}
systemProp.https.proxyHost=${PROXY_HOST}
systemProp.https.proxyPort=${PROXY_PORT}
GRADLE_EOF
    then
      chown awfuser:awfuser "${JVM_HOME_PREFIX}/.gradle/gradle.properties" 2>/dev/null || true
      echo "[entrypoint] ✓ Created Gradle proxy config (${JVM_HOME_PREFIX}/.gradle/gradle.properties)"
    else
      echo "[entrypoint] ⚠ Failed to write ${JVM_HOME_PREFIX}/.gradle/gradle.properties; skipping Gradle proxy config"
    fi
  else
    echo "[entrypoint] ✓ Gradle gradle.properties already exists, skipping proxy config creation"
  fi

  # sbt/JVM proxy config via JAVA_TOOL_OPTIONS
  # This covers sbt and any JVM tool that reads standard system properties
  # Also set nonProxyHosts from NO_PROXY to prevent JVM tools from proxying localhost traffic
  NON_PROXY_RAW="${NO_PROXY:-${no_proxy:-}}"
  JVM_PROXY_FLAGS="-Dhttp.proxyHost=${PROXY_HOST} -Dhttp.proxyPort=${PROXY_PORT} -Dhttps.proxyHost=${PROXY_HOST} -Dhttps.proxyPort=${PROXY_PORT}"
  if [ -n "$NON_PROXY_RAW" ]; then
    # Convert comma-separated NO_PROXY to Java's pipe-separated nonProxyHosts format
    NON_PROXY_HOSTS=$(printf '%s' "$NON_PROXY_RAW" | tr ',' '|' | tr -d ' ')
    JVM_PROXY_FLAGS="${JVM_PROXY_FLAGS} -Dhttp.nonProxyHosts=${NON_PROXY_HOSTS} -Dhttps.nonProxyHosts=${NON_PROXY_HOSTS}"
    echo "[entrypoint] ✓ Set JAVA_TOOL_OPTIONS with proxy and nonProxyHosts flags"
  else
    echo "[entrypoint] ✓ Set JAVA_TOOL_OPTIONS with proxy flags"
  fi
  export JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:-} ${JVM_PROXY_FLAGS}"
fi
}

warn_codex_auto_model() {
if [ -z "${OPENAI_BASE_URL:-}" ]; then
  return
fi

local CODEX_MODEL="${GH_AW_MODEL_AGENT_CODEX:-}"
if [ -z "${CODEX_MODEL}" ]; then
  return
fi

local ENGINE_NAME="${GH_AW_AWF_ENGINE_NAME:-${GH_AW_ENGINE_ID:-}}"
case "${ENGINE_NAME}:${CODEX_MODEL}" in
  [Cc][Oo][Dd][Ee][Xx]:[Aa][Uu][Tt][Oo])
    echo "[entrypoint][WARN] Codex model 'auto' is not supported with AWF api-proxy/API-key routing."
    echo "[entrypoint][WARN] Codex resolves 'auto' through ChatGPT-authenticated remote model metadata; API-key auth cannot access that catalog."
    echo "[entrypoint][WARN] Set an explicit Codex model in workflow frontmatter (for example, model: gpt-5-codex) before running under AWF."
    ;;
esac
}

redact_proxy_url() {
  # Redact URL userinfo to avoid leaking proxy credentials in logs.
  # Example: http://user:pass@proxy:8080 -> http://***@proxy:8080
  local value="$1"
  printf '%s\n' "$value" | sed -E 's#^([A-Za-z][A-Za-z0-9+.-]*://)[^/@]+@#\1***@#'
}

log_environment_details() {
# Print proxy environment
echo "[entrypoint] Proxy configuration:"
echo "[entrypoint]   HTTP_PROXY=$(redact_proxy_url "${HTTP_PROXY:-}")"
echo "[entrypoint]   HTTPS_PROXY=$(redact_proxy_url "${HTTPS_PROXY:-}")"

# Print network information
echo "[entrypoint] Network information:"
echo "[entrypoint]   IP address: $(hostname -I)"
echo "[entrypoint]   Hostname: $(hostname)"

# Configure git safe directories for awfuser
# Use runuser instead of su to avoid PAM session issues
runuser -u awfuser -- git config --global --add safe.directory '*' 2>/dev/null || true

echo "[entrypoint] =================================="
}
