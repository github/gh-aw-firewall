#!/bin/bash
# Output routing, capability/token protection, and execution sourced by entrypoint.sh.

configure_output_routing() {
if [ "${AWF_CAPTURE_COMMAND_OUTPUT:-}" = "1" ]; then
  # Preserve the container streams for command bytes and keep AWF setup
  # diagnostics out of both captured streams.
  exec 3>&1 4>&2
  exec >/dev/null 2>&1
  return
fi
if [ "${AWF_COMMAND_STDOUT_ONLY:-}" != "1" ]; then
  return
fi
# Keep entrypoint diagnostics off the command's stdout. File descriptor 3
# preserves the original stdout exclusively for the user command.
exec 3>&1
exec 1>&2
}

run_command_with_stdout() {
if [ "${AWF_CAPTURE_COMMAND_OUTPUT:-}" = "1" ]; then
  "$@" >&3 2>&4 3>&- 4>&-
elif [ "${AWF_COMMAND_STDOUT_ONLY:-}" = "1" ]; then
  "$@" >&3 3>&-
else
  "$@"
fi
}

determine_capabilities_to_drop() {
# Determine which capabilities to drop
# - CAP_NET_ADMIN is NOT present (never granted to agent container - iptables setup
#   is handled by the separate awf-iptables-init container)
# - CAP_SYS_CHROOT is dropped when chroot mode is enabled (prevents user code from using chroot)
# - CAP_SYS_ADMIN is dropped when chroot mode is enabled (was needed for mounting procfs)
if [ "${AWF_CHROOT_ENABLED}" = "true" ]; then
  CAPS_TO_DROP="cap_sys_chroot,cap_sys_admin"
  echo "[entrypoint] Chroot mode enabled - dropping CAP_SYS_CHROOT and CAP_SYS_ADMIN"
else
  # In non-chroot mode, no capabilities need to be dropped
  # NET_ADMIN is never granted (init container handles iptables)
  # SYS_CHROOT and SYS_ADMIN are only needed/dropped in chroot mode
  CAPS_TO_DROP=""
  echo "[entrypoint] No capabilities to drop (NET_ADMIN never granted to agent)"
fi
}

# Function to unset sensitive tokens from the entrypoint's environment
# This prevents tokens from being accessible via /proc/1/environ after the agent has started
unset_sensitive_tokens() {
  # List of sensitive token environment variables (matches one-shot-token library defaults)
  local SENSITIVE_TOKENS=(
    # GitHub tokens
    "COPILOT_GITHUB_TOKEN"
    "GITHUB_TOKEN"
    "GH_TOKEN"
    "GITHUB_API_TOKEN"
    "GITHUB_PAT"
    "GH_ACCESS_TOKEN"
    "GITHUB_PERSONAL_ACCESS_TOKEN"
    # OpenAI tokens
    "OPENAI_API_KEY"
    "OPENAI_KEY"
    # Anthropic/Claude tokens
    "ANTHROPIC_API_KEY"
    "ANTHROPIC_AUTH_TOKEN"
    "CLAUDE_API_KEY"
    "CLAUDE_CODE_OAUTH_TOKEN"
    # Codex tokens
    "CODEX_API_KEY"
    # Copilot BYOK provider tokens
    "COPILOT_PROVIDER_API_KEY"
  )

  echo "[entrypoint] Unsetting sensitive tokens from parent shell environment..." >&2
  for token in "${SENSITIVE_TOKENS[@]}"; do
    if [ -n "${!token}" ]; then
      unset "$token"
      echo "[entrypoint] Unset $token from /proc/1/environ" >&2
    fi
  done
}

# Space-separated list of gh-aw handoff subdirectory names; names must not
# contain spaces because relax_gh_aw_shared_permissions iterates by word.
GH_AW_HOST_HANDOFF_DIRS="memory-validation"

# Relax permissions on host-shared gh-aw scratch handoff directories after the
# agent command has finished.
#
# AWF remaps the agent's UID/GID to match the host user (see
# setup_user_identity), so new files the agent creates under /tmp/gh-aw
# ordinarily belong to that same host user. However this function runs as a
# defense-in-depth measure for cases where the effective UID/GID still ends
# up mismatched from whatever identity a later host-side step runs as (for
# example gh-aw's post-agent validateMemoryStep, which writes a validation
# marker under /tmp/gh-aw/memory-validation after the container has exited).
# Without this, that step can fail with EACCES even though the directory
# tree looks otherwise fine.
#
# We only add the group-write bit (not world-writable), and only to the shared
# handoff root plus known host-side handoff subdirectories, to avoid materially
# widening access on multi-user self-hosted runners or payload-bearing audit
# files elsewhere in the gh-aw tree. Combined with the ownership transfer
# already performed before the command ran, this covers the common case where
# the host step shares the same primary group as the mapped agent user.
#
# This must run here (as root, still in the container's own filesystem view)
# rather than after the `chroot ... capsh` invocation in run_chroot_command,
# because that invocation ends with `exec capsh`, which replaces the chroot
# shell's process image entirely — any code placed after it in
# run_chroot_command would never execute.
relax_gh_aw_shared_permissions() {
  local gh_aw_dir=""
  if [ -e /host/tmp/gh-aw ] || [ -L /host/tmp/gh-aw ]; then
    gh_aw_dir="/host/tmp/gh-aw"
  elif [ -e /tmp/gh-aw ] || [ -L /tmp/gh-aw ]; then
    gh_aw_dir="/tmp/gh-aw"
  else
    return 0
  fi

  if ! relax_gh_aw_handoff_dir "${gh_aw_dir}"; then
    return 0
  fi

  local handoff_subdir
  for handoff_subdir in ${GH_AW_HOST_HANDOFF_DIRS}; do
    relax_gh_aw_handoff_dir "${gh_aw_dir}/${handoff_subdir}"
  done
  return 0
}

relax_gh_aw_handoff_dir() {
  local handoff_dir="$1"
  if [ ! -e "${handoff_dir}" ]; then
    return 0
  fi
  if [ ! -d "${handoff_dir}" ] || [ -L "${handoff_dir}" ]; then
    echo "[entrypoint][WARN] Skipping unsafe gh-aw handoff path ${handoff_dir}" >&2
    return 1
  fi
  if chmod g+rwx "${handoff_dir}" 2>/dev/null; then
    echo "[entrypoint] Relaxed ${handoff_dir} group permissions for host-side post-processing" >&2
    return 0
  else
    echo "[entrypoint][WARN] Failed to relax ${handoff_dir} group permissions" >&2
    return 1
  fi
}

# Run a command with signal handling, one-shot token protection, and clean exit.
# Usage: run_agent_with_token_protection <command> [args...]
# The command is launched in the background so that sensitive tokens can be unset
# from the parent shell's environment once the agent has had time to cache them.
run_agent_with_token_protection() {
  # Setup signal handler to forward signals to agent process and perform cleanup
  cleanup_and_exit() {
    SIGNAL="$1"
    EXIT_CODE=143
    if [ "$SIGNAL" = "INT" ]; then
      EXIT_CODE=130  # Standard exit code for SIGINT
    fi

    trap - TERM INT

    if [ -n "$AGENT_PID" ]; then
      kill "-$SIGNAL" "$AGENT_PID" 2>/dev/null || true
      wait "$AGENT_PID" 2>/dev/null || true
    fi

    relax_gh_aw_shared_permissions
    exit "$EXIT_CODE"
  }
  trap 'cleanup_and_exit TERM' TERM
  trap 'cleanup_and_exit INT' INT

  # SECURITY: Run agent command in background, then unset tokens from parent shell
  # This prevents tokens from being accessible via /proc/1/environ after agent starts
  # The one-shot-token library caches tokens in the agent process, so agent can still read them
  "$@" &
  AGENT_PID=$!

  # Wait for agent to initialize and cache tokens (up to 1 second)
  # The one-shot-token LD_PRELOAD library caches tokens in ~100ms during process init.
  # Poll every 100ms so fast commands (e.g. 'echo ok') don't pay the full wait.
  for _i in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$AGENT_PID" 2>/dev/null || break
    sleep 0.1
  done

  # Unset all sensitive tokens from parent shell environment
  unset_sensitive_tokens

  # Wait for agent command to complete and capture its exit code
  EXIT_CODE=0
  wait "$AGENT_PID" || EXIT_CODE=$?
  trap - TERM INT
  relax_gh_aw_shared_permissions
  exit $EXIT_CODE
}

log_execution_context() {
echo "[entrypoint] Switching to awfuser (UID: $(id -u awfuser), GID: $(id -g awfuser))"
local cmd_name="$1"
local arg_count=0
if [ "$#" -gt 0 ]; then
  arg_count=$(($# - 1))
fi
echo "[entrypoint] Executing command: ${cmd_name:-<none>} (args: $arg_count)"
echo ""
}

check_runtime_ipc_paths() {
  local root found
  for root in "$@"; do
    [ -e "$root" ] || [ -L "$root" ] || continue
    if ! found="$(find -H "$root" \( -name 'clr-debug-pipe-*' -o -name 'dotnet-diagnostic-*' \) -print -quit)"; then
      echo "[entrypoint][ERROR] Cannot inspect shared paths for host runtime IPC; refusing to launch" >&2
      return 1
    fi
    if [ -n "$found" ]; then
      echo "[entrypoint][ERROR] Host CoreCLR debug/diagnostic IPC is visible; refusing to launch" >&2
      return 1
    fi
  done
}

check_host_runtime_ipc() {
  # Inspect the container's actual mount view, not the runner filesystem (which
  # may differ on ARC/DinD). Never unlink host endpoints or trust their modes:
  # the agent can have the same UID as Runner.Worker and Runner.Listener.
  local root
  local roots=(/tmp /host/tmp)
  for root in "${TMPDIR:-}" "${HOME:-}" "${RUNNER_TEMP:-}"; do
    if [[ "$root" = /* ]]; then
      roots+=("$root" "/host$root")
    elif [ -n "$root" ]; then
      echo "[entrypoint][ERROR] IPC check requires absolute temporary/home paths" >&2
      return 1
    fi
  done
  check_runtime_ipc_paths "${roots[@]}"
}

prepare_chroot_filesystem() {
  mount_host_procfs
  mount_host_cgroupfs
  check_chroot_prereqs
  copy_preload_libs
  copy_browser_libs
  copy_agent_helper_scripts
  copy_dind_runner_binary
  copy_awf_ca_cert
}

run_chroot_command() {
  # If chroot mode is enabled, run user command INSIDE the chroot /host
  # This provides transparent host binary access - user command sees host filesystem as /
  echo "[entrypoint] Chroot mode: running command inside host filesystem (/host)"

  prepare_chroot_filesystem

  # Determine working directory inside the chroot
  # AWF_WORKDIR is set by docker-manager.ts (containerWorkDir or HOME)
  # For chroot mode, paths like /home/user stay the same (no /host prefix)
  CONTAINER_WORKDIR="${AWF_WORKDIR:-${HOME:-/}}"
  if [ -n "${CONTAINER_WORKDIR}" ] && [ "${CONTAINER_WORKDIR#/host}" != "${CONTAINER_WORKDIR}" ]; then
    # Strip /host prefix if present (for paths that include it)
    CHROOT_WORKDIR="${CONTAINER_WORKDIR#/host}"
    [ -z "${CHROOT_WORKDIR}" ] && CHROOT_WORKDIR="/"
  else
    # Use the path as-is (normal paths like /home/user, /tmp, etc.)
    CHROOT_WORKDIR="${CONTAINER_WORKDIR}"
  fi
  echo "[entrypoint] Chroot working directory: ${CHROOT_WORKDIR}"

  # Validate working directory exists in chroot
  if [ ! -d "/host${CHROOT_WORKDIR}" ]; then
    echo "[entrypoint][WARN] Working directory ${CHROOT_WORKDIR} does not exist on host, will use /"
  fi

  copy_system_ca_bundle
  setup_chroot_etc
  # Resolve home-relative tools after identity setup, while mounts are still allowed.
  ensure_usr_local_bin_shims

  # Write the command to a temporary script file in the chroot
  # This avoids complex quoting issues with nested shells.
  # It lives under /run rather than /tmp because filesystem.allowWrite can
  # narrow the /tmp bind to read-only, which would make this write fail. /run
  # inside the chroot is the container's own writable rootfs, so it is always
  # writable regardless of the host write policy.
  local script_launch quoted_workdir quoted_identity
  printf -v quoted_workdir '%q' "${CHROOT_WORKDIR}"
  printf -v quoted_identity '%q ' "${CAPSH_IDENTITY_ARGS[@]}"
  if [ "${AWF_PRIVATE_HOST_SOCKET_GATE_V1:-}" = "1" ] && [ -d /host/run/awf-private-host-sockets ]; then
    # The trusted startup wrapper prepends the seven gate arguments to Docker CMD.
    # Run them after capsh switches identities, before running the PATH script.
    SCRIPT_FILE="/run/awf-private-host-sockets/command.sh"
    printf -v script_launch '%q ' "${@:1:7}" /bin/bash --noprofile --norc -p "${SCRIPT_FILE}"
    shift 7
  else
    mkdir -p /host/run 2>/dev/null || true
    SCRIPT_FILE="/run/awf-cmd-$$.sh"
    script_launch="${SCRIPT_FILE}"
  fi
  printf -v script_launch '%q' "exec ${script_launch}"
  build_path_script "$@"

  # Execute inside chroot:
  # 1. chroot /host - filesystem root becomes host's /
  # 2. cd to the working directory
  # 3. Drop capabilities (NET_ADMIN and SYS_CHROOT)
  # 4. Run as the mapped user using capsh --user
  # 5. Clean up the script file and restore resolv.conf
  #
  # Note: We use capsh inside the chroot because it handles the privilege drop
  # and user switch atomically. The host must have capsh installed.

  # Build cleanup command that restores resolv.conf if it was modified
  # The backup path uses the chroot perspective (no /host prefix)
  CLEANUP_CMD="rm -f ${SCRIPT_FILE}"
  if [ "$RESOLV_MODIFIED" = "true" ]; then
    # Convert backup path from container perspective (/host/etc/...) to chroot perspective (/etc/...)
    CHROOT_RESOLV_BACKUP="${RESOLV_BACKUP#/host}"
    CLEANUP_CMD="${CLEANUP_CMD}; mv '${CHROOT_RESOLV_BACKUP}' /etc/resolv.conf 2>/dev/null || true"
    echo "[entrypoint] DNS configuration will be restored on exit"
  elif [ "$RESOLV_CREATED" = "true" ]; then
    # File was created by us; remove it on exit to leave no trace
    CLEANUP_CMD="${CLEANUP_CMD}; rm -f /etc/resolv.conf 2>/dev/null || true"
    echo "[entrypoint] DNS configuration will be removed on exit"
  fi
  if [ "$HOSTS_MODIFIED" = "true" ]; then
    # Remove the specific host.docker.internal line we added (runs inside chroot perspective)
    # Use a precise pattern to avoid accidentally removing unrelated entries
    CLEANUP_CMD="${CLEANUP_CMD}; sed -i '/^[0-9.]\\+[[:space:]]\\+host\\.docker\\.internal\$/d' /etc/hosts 2>/dev/null || true"
    echo "[entrypoint] host.docker.internal will be removed from /etc/hosts on exit"
  fi
  # Clean up /run/awf-lib if anything was copied (one-shot-token, CA cert, key helper, browser libs)
  if [ -n "${ONE_SHOT_TOKEN_LIB}" ] || [ -n "${AWF_CA_CHROOT}" ] || [ -n "${SYSTEM_CA_CHROOT}" ] || [ -n "${CHROOT_KEY_HELPER}" ] || [ -n "${STAGED_RUNNER_BINARY_CHROOT}" ] || [ -n "${BROWSER_LD_LIBRARY_PATH}" ]; then
    CLEANUP_CMD="${CLEANUP_CMD}; rm -rf /run/awf-lib 2>/dev/null || true"
  fi
  # NOTE: the /usr/local/bin overlay is torn down by cleanup_usr_local_bin_overlay(),
  # which is installed as an EXIT trap in the container's root shell — the chroot
  # shell exec's capsh below, so its EXIT trap never fires, and the bind mounts
  # must be unmounted with the capabilities the chroot user no longer has.

  # Transfer ownership of gh-aw config directories to the chroot user.
  # On self-hosted runners these directories are created by the host-side
  # gh-aw tooling as root, so the unprivileged chroot user cannot access them.
  # We use chown (not chmod a+rwX) to avoid making these dirs world-writable,
  # which would be a security risk on multi-user self-hosted runners.
  if [ -d /host/tmp/gh-aw ]; then
    if chown -R "${HOST_UID}:${HOST_GID}" /host/tmp/gh-aw 2>/dev/null; then
      echo "[entrypoint] Transferred /host/tmp/gh-aw ownership to chroot user (${HOST_UID}:${HOST_GID})"
    else
      echo "[entrypoint][WARN] Failed to transfer /host/tmp/gh-aw ownership to chroot user"
    fi
  fi
  # Handle safe-outputs directory (path varies by gh-aw version)
  if [ -n "${GH_AW_SAFE_OUTPUTS:-}" ]; then
    _so_dir="/host$(dirname "$GH_AW_SAFE_OUTPUTS")"
    if [ -d "$_so_dir" ]; then
      if chown -R "${HOST_UID}:${HOST_GID}" "$_so_dir" 2>/dev/null; then
        echo "[entrypoint] Transferred $_so_dir ownership to chroot user (${HOST_UID}:${HOST_GID})"
      else
        echo "[entrypoint][WARN] Failed to transfer $_so_dir ownership to chroot user"
      fi
    fi
  fi

  # Ensure ~/.gemini exists and is owned by the chroot user — only when Gemini is in use.
  # If Docker created this directory as root:root (because it did not exist on the
  # host at container start time), the Gemini CLI cannot write its project registry
  # (atomic rename of projects.json.tmp → projects.json fails with ENOENT).
  # AWF pre-creates this directory host-side in writeConfigs(), but on first run or
  # after a previous failed run the directory may still be root-owned.
  # We fix ownership here (as root, before privilege drop) as a defense-in-depth measure.
  # Skip entirely in non-Gemini runs (e.g. Copilot-only) to avoid spurious log entries.
  if [ -n "${AWF_GEMINI_ENABLED}" ]; then
    GEMINI_DIR="/host${HOME}/.gemini"
    mkdir -p "${GEMINI_DIR}" 2>/dev/null || true
    if chown "${HOST_UID}:${HOST_GID}" "${GEMINI_DIR}" 2>/dev/null; then
      echo "[entrypoint] Ensured ~/.gemini ownership for chroot user (${HOST_UID}:${HOST_GID})"
    else
      echo "[entrypoint][WARN] Could not set ~/.gemini ownership to chroot user (${HOST_UID}:${HOST_GID})"
    fi
  fi

  # Build LD_PRELOAD command for one-shot token protection
  LD_PRELOAD_CMD=""
  if [ -n "${ONE_SHOT_TOKEN_LIB}" ]; then
    LD_PRELOAD_CMD="export LD_PRELOAD=${ONE_SHOT_TOKEN_LIB};"
  fi

  # Build LD_LIBRARY_PATH command so Chromium/Playwright can resolve the
  # staged browser runtime libraries (see copy_browser_libs above).
  LD_LIBRARY_PATH_CMD=""
  if [ -n "${BROWSER_LD_LIBRARY_PATH}" ]; then
    LD_LIBRARY_PATH_CMD="export LD_LIBRARY_PATH=${BROWSER_LD_LIBRARY_PATH}\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH};"
  fi

  check_host_runtime_ipc || exit 1
  run_command_with_stdout run_agent_with_token_protection chroot /host /bin/bash -p -c "
    cd ${quoted_workdir} 2>/dev/null || cd / 2>/dev/null || true
    trap '${CLEANUP_CMD}' EXIT
    ${LD_PRELOAD_CMD}
    ${LD_LIBRARY_PATH_CMD}
    exec capsh --drop=${CAPS_TO_DROP} ${quoted_identity} -- -c ${script_launch}
  "
}

run_non_chroot_command() {
  # Original behavior - run in container filesystem
  # Drop capabilities and privileges, then execute the user command

  # Activate gh CLI proxy wrapper in non-chroot mode.
  # Copy the wrapper to /run/awf-lib/gh so it takes precedence over
  # the system gh at /usr/bin/gh (since /run/awf-lib is prepended to PATH).
  if [ -n "$AWF_CLI_PROXY_URL" ] && [ -f /usr/local/bin/gh-cli-proxy-wrapper.sh ]; then
    mkdir -p /run/awf-lib
    if cp /usr/local/bin/gh-cli-proxy-wrapper.sh /run/awf-lib/gh 2>/dev/null && \
       chmod +x /run/awf-lib/gh 2>/dev/null; then
      export PATH="/run/awf-lib:${PATH}"
      echo "[entrypoint] gh CLI proxy wrapper installed at /run/awf-lib/gh"
    else
      # The CLI proxy is enabled, so an unwrapped gh would bypass credential
      # mediation entirely. Fail closed rather than silently downgrade.
      echo "[entrypoint][ERROR] Could not install gh CLI proxy wrapper at /run/awf-lib/gh" >&2
      echo "[entrypoint][ERROR] Refusing to start with an unmediated gh CLI" >&2
      exit 1
    fi
  fi

  # This prevents malicious code from modifying iptables rules or using chroot
  # Security note: capsh --drop removes capabilities from the bounding set,
  # preventing any process (even if it escalates to root) from acquiring them
  # The order of operations:
  # 1. capsh drops capabilities from the bounding set (cannot be regained)
  # 2. gosu switches to awfuser (drops root privileges)
  # 3. Execute the user command (NOT using exec, so we can unset tokens after)
  #
  # Enable one-shot token protection - tokens are cached in memory and
  # unset from the environment so /proc/self/environ is cleared
  export LD_PRELOAD=/usr/local/lib/one-shot-token.so

  check_host_runtime_ipc || exit 1
  local browser_setup
  browser_setup="$(declare -f configure_chromium_config)"$'\n''configure_chromium_config || exit 1; exec "$@"'
  if [ -n "$CAPS_TO_DROP" ]; then
    run_command_with_stdout run_agent_with_token_protection capsh --drop=$CAPS_TO_DROP -- -c "exec gosu awfuser /bin/bash -c $(printf '%q ' "$browser_setup" -- "$@")"
  else
    # No capabilities to drop - just switch to unprivileged user
    run_command_with_stdout run_agent_with_token_protection gosu awfuser /bin/bash -c "$browser_setup" -- "$@"
  fi
}
