#!/bin/bash
# Chroot identity files and generated command environment sourced by entrypoint.sh.

setup_chroot_etc() {
  # Configure the chroot's /etc files and synthesize user identity.
  # Sets: RESOLV_MODIFIED, RESOLV_CREATED, RESOLV_BACKUP, HOSTS_MODIFIED,
  #       HOST_USER, HOST_USER_UID, HOST_USER_GID,
  #       CAPSH_IDENTITY_ARGS, CHROOT_HOME_OVERRIDE, CHROOT_USER_OVERRIDE.

  # Backup and copy container's resolv.conf to host (preserves AWF DNS configuration)
  # This ensures DNS queries inside the chroot use the configured DNS servers
  # NOTE: We backup the host's original resolv.conf and set up a trap to restore it
  RESOLV_BACKUP="/host/etc/resolv.conf.awf-backup-$$"
  RESOLV_MODIFIED=false
  RESOLV_CREATED=false
  if [ -f /host/etc/resolv.conf ]; then
    # File exists: backup original and replace with AWF DNS configuration
    if cp /host/etc/resolv.conf "$RESOLV_BACKUP" 2>/dev/null; then
      if cp /etc/resolv.conf /host/etc/resolv.conf.awf 2>/dev/null; then
        mv /host/etc/resolv.conf.awf /host/etc/resolv.conf 2>/dev/null && RESOLV_MODIFIED=true
        echo "[entrypoint] DNS configuration copied to chroot (backup at $RESOLV_BACKUP)"
      else
        echo "[entrypoint][WARN] Could not copy DNS configuration to chroot"
      fi
    else
      echo "[entrypoint][WARN] Could not backup host resolv.conf, skipping DNS override"
    fi
  else
    # File doesn't exist: selective /etc mounts don't include resolv.conf
    # Create it from the container's resolv.conf (which has AWF DNS config)
    if cp /etc/resolv.conf /host/etc/resolv.conf 2>/dev/null; then
      RESOLV_CREATED=true
      echo "[entrypoint] DNS configuration created in chroot (/host/etc/resolv.conf)"
    else
      echo "[entrypoint][WARN] Could not create DNS configuration in chroot"
    fi
  fi

  # Inject host.docker.internal into chroot's /etc/hosts when host access is enabled
  # Docker adds this to the container's /etc/hosts via extra_hosts, but the chroot
  # uses a separate hosts file that doesn't have it. The container's /etc/hosts has
  # the correct mapping, so we copy it to the chroot's /etc/hosts.
  HOSTS_MODIFIED=false
  if [ "${AWF_ENABLE_HOST_ACCESS}" = "1" ]; then
    HOST_DOCKER_ENTRY=$(grep "host.docker.internal" /etc/hosts 2>/dev/null | head -1 || true)
    if [ -n "$HOST_DOCKER_ENTRY" ] && ! grep -q "host.docker.internal" /host/etc/hosts 2>/dev/null; then
      if echo "$HOST_DOCKER_ENTRY" >> /host/etc/hosts 2>/dev/null; then
        HOSTS_MODIFIED=true
        echo "[entrypoint] Added host.docker.internal to chroot /etc/hosts"
      else
        echo "[entrypoint][WARN] Could not add host.docker.internal to chroot /etc/hosts"
      fi
    fi
  fi

  # Find the user name on the host system by UID
  # This allows us to run as the same user inside the chroot
  HOST_USER_UID="${AWF_CHROOT_IDENTITY_UID:-${AWF_USER_UID:-1000}}"
  HOST_USER_GID="${AWF_CHROOT_IDENTITY_GID:-${AWF_USER_GID:-${HOST_USER_UID}}}"
  HOST_USER=$(chroot /host getent passwd "${HOST_USER_UID}" 2>/dev/null | cut -d: -f1 || echo "")
  CAPSH_IDENTITY_ARGS=()
  CHROOT_HOME_OVERRIDE="${AWF_CHROOT_IDENTITY_HOME:-}"
  CHROOT_USER_OVERRIDE="${AWF_CHROOT_IDENTITY_USER:-}"
  if [ -z "${HOST_USER}" ]; then
    # User not found in chroot's /etc/passwd (common on ARC-DinD Alpine daemons).
    # Synthesize minimal identity files so the agent can resolve its own UID/GID.
    HOST_USER="runner"
    if [ -f /host/etc/passwd ] && grep -q "^${HOST_USER}:" /host/etc/passwd 2>/dev/null; then
      HOST_USER="runner-${HOST_USER_UID}"
      local_user_suffix=1
      while grep -q "^${HOST_USER}:" /host/etc/passwd 2>/dev/null; do
        HOST_USER="runner-${HOST_USER_UID}-${local_user_suffix}"
        local_user_suffix=$((local_user_suffix + 1))
      done
    fi
    echo "[entrypoint] User with UID ${HOST_USER_UID} not found in chroot — synthesizing identity files"

    # Determine the user's home directory (default to /home/runner)
    SYNTH_HOME="${AWF_HOST_HOME:-/home/${HOST_USER}}"
    SYNTH_GROUP_NAME="${HOST_USER}"
    if [ -f /host/etc/group ] && grep -q "^${SYNTH_GROUP_NAME}:" /host/etc/group 2>/dev/null; then
      SYNTH_GROUP_NAME="runner-${HOST_USER_GID}"
      local_group_suffix=1
      while grep -q "^${SYNTH_GROUP_NAME}:" /host/etc/group 2>/dev/null; do
        SYNTH_GROUP_NAME="runner-${HOST_USER_GID}-${local_group_suffix}"
        local_group_suffix=$((local_group_suffix + 1))
      done
    fi

    # Synthesize /etc/passwd entry if missing
    if ! grep -q "^[^:]*:[^:]*:${HOST_USER_UID}:" /host/etc/passwd 2>/dev/null; then
      PASSWD_ENTRY="${HOST_USER}:x:${HOST_USER_UID}:${HOST_USER_GID}:GitHub Actions Runner:${SYNTH_HOME}:/bin/bash"
      # Append to existing file or create new one
      if [ -f /host/etc/passwd ]; then
        if echo "${PASSWD_ENTRY}" >> /host/etc/passwd 2>/dev/null; then
          echo "[entrypoint] Appended ${HOST_USER} (UID ${HOST_USER_UID}) to /host/etc/passwd"
        else
          # /host/etc is read-only (e.g. ARC/DinD with tmpfs-backed daemon root).
          # Copy the existing file to a writable tmpfs location, append the new entry,
          # then bind-mount the copy over the read-only original.  SYS_ADMIN is still
          # available at this point (it is dropped by capsh before user code runs).
          SYNTH_ETC_DIR="/tmp/awf-etc"
          if mkdir -p "${SYNTH_ETC_DIR}" 2>/dev/null \
            && cp /host/etc/passwd "${SYNTH_ETC_DIR}/passwd" 2>/dev/null \
            && echo "${PASSWD_ENTRY}" >> "${SYNTH_ETC_DIR}/passwd" 2>/dev/null \
            && chmod 644 "${SYNTH_ETC_DIR}/passwd" 2>/dev/null \
            && mount --bind "${SYNTH_ETC_DIR}/passwd" /host/etc/passwd 2>/dev/null; then
            echo "[entrypoint] Bind-mounted synthesized /host/etc/passwd over read-only original"
          else
            echo "[entrypoint][WARN] Could not write or bind-mount /host/etc/passwd — identity resolution may fail"
          fi
        fi
      else
        # Create minimal passwd with root and the runner user
        if printf '%s\n' "root:x:0:0:root:/root:/bin/bash" "nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin" "${PASSWD_ENTRY}" > /host/etc/passwd 2>/dev/null; then
          chmod 644 /host/etc/passwd 2>/dev/null
          echo "[entrypoint] Created /host/etc/passwd with ${HOST_USER} (UID ${HOST_USER_UID})"
        else
          echo "[entrypoint][WARN] Could not create /host/etc/passwd — identity resolution may fail"
        fi
      fi
    fi

    # Synthesize /etc/group entry if missing
    if ! grep -q "^[^:]*:[^:]*:${HOST_USER_GID}:" /host/etc/group 2>/dev/null; then
      GROUP_ENTRY="${SYNTH_GROUP_NAME}:x:${HOST_USER_GID}:"
      if [ -f /host/etc/group ]; then
        if echo "${GROUP_ENTRY}" >> /host/etc/group 2>/dev/null; then
          echo "[entrypoint] Appended group ${SYNTH_GROUP_NAME} (GID ${HOST_USER_GID}) to /host/etc/group"
        else
          # /host/etc is read-only — same bind-mount fallback as for passwd above.
          SYNTH_ETC_DIR="/tmp/awf-etc"
          if mkdir -p "${SYNTH_ETC_DIR}" 2>/dev/null \
            && cp /host/etc/group "${SYNTH_ETC_DIR}/group" 2>/dev/null \
            && echo "${GROUP_ENTRY}" >> "${SYNTH_ETC_DIR}/group" 2>/dev/null \
            && chmod 644 "${SYNTH_ETC_DIR}/group" 2>/dev/null \
            && mount --bind "${SYNTH_ETC_DIR}/group" /host/etc/group 2>/dev/null; then
            echo "[entrypoint] Bind-mounted synthesized /host/etc/group over read-only original"
          else
            echo "[entrypoint][WARN] Could not write or bind-mount /host/etc/group — identity resolution may fail"
          fi
        fi
      else
        if printf '%s\n' "root:x:0:" "nobody:x:65534:" "${GROUP_ENTRY}" > /host/etc/group 2>/dev/null; then
          chmod 644 /host/etc/group 2>/dev/null
          echo "[entrypoint] Created /host/etc/group with group ${SYNTH_GROUP_NAME} (GID ${HOST_USER_GID})"
        else
          echo "[entrypoint][WARN] Could not create /host/etc/group"
        fi
      fi
    fi

    # Synthesize /etc/hosts if it doesn't exist (DinD Alpine daemon may not have one)
    if [ ! -f /host/etc/hosts ]; then
      if printf '%s\n' "127.0.0.1 localhost" "::1 localhost ip6-localhost ip6-loopback" > /host/etc/hosts 2>/dev/null; then
        chmod 644 /host/etc/hosts 2>/dev/null
        echo "[entrypoint] Created minimal /host/etc/hosts"
      fi
    fi

    HOST_USER=$(chroot /host getent passwd "${HOST_USER_UID}" 2>/dev/null | cut -d: -f1 || echo "")
    if [ -n "${HOST_USER}" ]; then
      CAPSH_IDENTITY_ARGS=("--user=${HOST_USER}")
      echo "[entrypoint] Running as synthesized host user: ${HOST_USER} (UID: ${HOST_USER_UID})"
    else
      CAPSH_IDENTITY_ARGS=("--gid=${HOST_USER_GID}" "--uid=${HOST_USER_UID}" "--groups=${HOST_USER_GID}")
      if [ -z "${CHROOT_HOME_OVERRIDE}" ]; then
        CHROOT_HOME_OVERRIDE="${SYNTH_HOME}"
      fi
      echo "[entrypoint][WARN] Proceeding with numeric UID/GID fallback (${HOST_USER_UID}:${HOST_USER_GID})"
    fi
  else
    if [ -n "${AWF_CHROOT_IDENTITY_GID:-}" ]; then
      CAPSH_IDENTITY_ARGS=("--gid=${HOST_USER_GID}" "--uid=${HOST_USER_UID}" "--groups=${HOST_USER_GID}")
      echo "[entrypoint] Running as host user: ${HOST_USER} (UID: ${HOST_USER_UID}, GID: ${HOST_USER_GID})"
    else
      CAPSH_IDENTITY_ARGS=("--user=${HOST_USER}")
      echo "[entrypoint] Running as host user: ${HOST_USER} (UID: ${HOST_USER_UID})"
    fi
  fi

  if [ -z "${CHROOT_USER_OVERRIDE}" ] && [ -n "${HOST_USER}" ]; then
    CHROOT_USER_OVERRIDE="${HOST_USER}"
  fi
}

build_path_script() {
  # Generate the shell script executed inside the chroot that sets up PATH and
  # toolchain environment variables before running the user command.
  # Uses SCRIPT_FILE (must be set in the calling scope); writes to /host${SCRIPT_FILE}.
  # CHROOT_HOME_OVERRIDE and CHROOT_USER_OVERRIDE must be set before calling.
  # Arguments: "$@" — the command to run inside the chroot.

  # Use host's actual PATH if provided, otherwise construct a default
  # This ensures we use the same Python/Node/Go versions as the host
  if [ -n "${AWF_HOST_PATH}" ]; then
    echo "[entrypoint] Using host PATH for chroot"
    cat > "/host${SCRIPT_FILE}" << AWFEOF
#!/bin/bash
# Use the host's actual PATH (passed via AWF_HOST_PATH)
export PATH="${AWF_HOST_PATH}"
AWFEOF
    # Add CARGO_HOME/bin to PATH if provided (for Rust/Cargo on GitHub Actions)
    if [ -n "${AWF_CARGO_HOME}" ]; then
      echo "[entrypoint] Adding CARGO_HOME/bin to PATH: ${AWF_CARGO_HOME}/bin"
      echo "export PATH=\"${AWF_CARGO_HOME}/bin:\$PATH\"" >> "/host${SCRIPT_FILE}"
      echo "export CARGO_HOME=\"${AWF_CARGO_HOME}\"" >> "/host${SCRIPT_FILE}"
      # Also set RUSTUP_HOME if provided (needed for rustc to find toolchain)
      if [ -n "${AWF_RUSTUP_HOME}" ]; then
        echo "[entrypoint] Setting RUSTUP_HOME: ${AWF_RUSTUP_HOME}"
        echo "export RUSTUP_HOME=\"${AWF_RUSTUP_HOME}\"" >> "/host${SCRIPT_FILE}"
      fi
    else
      # Fallback: detect Cargo from default location if CARGO_HOME not provided
      # This ensures Rust binaries work even when CARGO_HOME env var is not set
      echo "# Add Cargo bin for Rust if it exists (fallback when CARGO_HOME not provided)" >> "/host${SCRIPT_FILE}"
      echo "[ -d \"\$HOME/.cargo/bin\" ] && export PATH=\"\$HOME/.cargo/bin:\$PATH\"" >> "/host${SCRIPT_FILE}"
    fi
    # Add JAVA_HOME/bin to PATH if provided (for Java on GitHub Actions)
    # Also set LD_LIBRARY_PATH to include Java's lib directory for libjli.so
    if [ -n "${AWF_JAVA_HOME}" ]; then
      echo "[entrypoint] Adding JAVA_HOME/bin to PATH: ${AWF_JAVA_HOME}/bin"
      echo "export PATH=\"${AWF_JAVA_HOME}/bin:\$PATH\"" >> "/host${SCRIPT_FILE}"
      echo "export JAVA_HOME=\"${AWF_JAVA_HOME}\"" >> "/host${SCRIPT_FILE}"
      # Java needs LD_LIBRARY_PATH to find libjli.so and other shared libs
      echo "export LD_LIBRARY_PATH=\"${AWF_JAVA_HOME}/lib:${AWF_JAVA_HOME}/lib/server:\$LD_LIBRARY_PATH\"" >> "/host${SCRIPT_FILE}"
    fi
    # Add DOTNET_ROOT to PATH if provided (for .NET on GitHub Actions)
    if [ -n "${AWF_DOTNET_ROOT}" ]; then
      echo "[entrypoint] Adding DOTNET_ROOT to PATH: ${AWF_DOTNET_ROOT}"
      echo "export PATH=\"${AWF_DOTNET_ROOT}:\$PATH\"" >> "/host${SCRIPT_FILE}"
      echo "export DOTNET_ROOT=\"${AWF_DOTNET_ROOT}\"" >> "/host${SCRIPT_FILE}"
    fi
    # Add GOROOT/bin to PATH if provided (required for Go on GitHub Actions with trimmed binaries)
    # This ensures the correct Go version is found even if AWF_HOST_PATH has wrong ordering
    if [ -n "${AWF_GOROOT}" ]; then
      echo "[entrypoint] Adding GOROOT/bin to PATH: ${AWF_GOROOT}/bin"
      echo "export PATH=\"${AWF_GOROOT}/bin:\$PATH\"" >> "/host${SCRIPT_FILE}"
      echo "export GOROOT=\"${AWF_GOROOT}\"" >> "/host${SCRIPT_FILE}"
    fi
    # Add BUN_INSTALL/bin to PATH if provided (for Bun on GitHub Actions)
    # Bun must be pre-installed on the host because it crashes inside chroot (restricted /proc)
    if [ -n "${AWF_BUN_INSTALL}" ]; then
      echo "[entrypoint] Adding BUN_INSTALL/bin to PATH: ${AWF_BUN_INSTALL}/bin"
      echo "export PATH=\"${AWF_BUN_INSTALL}/bin:\$PATH\"" >> "/host${SCRIPT_FILE}"
      echo "export BUN_INSTALL=\"${AWF_BUN_INSTALL}\"" >> "/host${SCRIPT_FILE}"
    fi
  else
    echo "[entrypoint] Constructing default PATH for chroot"
    cat > "/host${SCRIPT_FILE}" << 'AWFEOF'
#!/bin/bash
# Set comprehensive PATH for host binaries
# Include standard paths plus tool cache locations (GitHub Actions)
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
# Prepend entries from $GITHUB_PATH file (written by setup-* actions) so they
# take priority over the hostedtoolcache scan below.  This replicates what the
# Actions runner normally does with GITHUB_PATH, preserving the version chosen
# by setup-ruby / setup-python / setup-node / etc.
if [ -n "${GITHUB_PATH}" ] && [ -f "${GITHUB_PATH}" ]; then
  _github_path_prefix=""
  while IFS= read -r _gp_entry; do
    _gp_entry="${_gp_entry%$'\r'}"  # strip trailing CR (Windows-style CRLF files)
    [ -z "${_gp_entry}" ] && continue
    _github_path_prefix="${_github_path_prefix}${_gp_entry}:"
  done < "${GITHUB_PATH}"
  [ -n "${_github_path_prefix}" ] && export PATH="${_github_path_prefix}${PATH}"
fi
# Dynamically scan toolcache roots for all installed tool bin directories.
# This covers tools installed by setup-* actions on both hosted runners
# (/opt/hostedtoolcache) and self-hosted runners ($HOME/work/_tool).
# Append (not prepend) so that $GITHUB_PATH entries and standard paths above
# retain priority; discovered toolcache dirs serve as fallbacks only.
append_toolcache_bins() {
  local toolcache_root="$1"
  if [ ! -d "${toolcache_root}" ]; then
    return
  fi
  for tool_dir in "${toolcache_root}"/*/; do
    for version_dir in "$tool_dir"*/; do
      for arch_dir in "$version_dir"*/; do
        if [ -d "${arch_dir}bin" ]; then
          case ":${PATH}:" in
            *":${arch_dir}bin:"*) ;;
            *) export PATH="${PATH}:${arch_dir}bin" ;;
          esac
        fi
      done
    done
  done
}
append_toolcache_bins "/opt/hostedtoolcache"
append_toolcache_bins "${HOME}/work/_tool"
# Add user's local bin if it exists
[ -d "$HOME/.local/bin" ] && export PATH="$HOME/.local/bin:$PATH"
# Add Cargo bin for Rust (common in development)
[ -d "$HOME/.cargo/bin" ] && export PATH="$HOME/.cargo/bin:$PATH"
AWFEOF
    # Add GOROOT/bin to PATH if provided (required for Go on GitHub Actions with trimmed binaries)
    # This ensures the correct Go version is found even if PATH has wrong ordering
    if [ -n "${AWF_GOROOT}" ]; then
      echo "[entrypoint] Adding GOROOT/bin to PATH: ${AWF_GOROOT}/bin"
      echo "export PATH=\"${AWF_GOROOT}/bin:\$PATH\"" >> "/host${SCRIPT_FILE}"
      echo "export GOROOT=\"${AWF_GOROOT}\"" >> "/host${SCRIPT_FILE}"
    fi
  fi
  # Configure npm global prefix to a writable directory (since /usr is read-only)
  # Preserve user-provided NPM_CONFIG_PREFIX if already set
  echo 'if [ -z "${NPM_CONFIG_PREFIX:-}" ]; then' >> "/host${SCRIPT_FILE}"
  echo '  export NPM_CONFIG_PREFIX="$HOME/.npm-global"' >> "/host${SCRIPT_FILE}"
  echo 'fi' >> "/host${SCRIPT_FILE}"
  echo 'mkdir -p "$NPM_CONFIG_PREFIX/bin" 2>/dev/null' >> "/host${SCRIPT_FILE}"
  echo 'export PATH="$NPM_CONFIG_PREFIX/bin:$PATH"' >> "/host${SCRIPT_FILE}"
  if [ "${AWF_REQUIRE_NODE:-}" = "1" ]; then
    cat >> "/host${SCRIPT_FILE}" << 'AWFEOF'
if [ -n "${GH_AW_NODE_BIN:-}" ] && [ -x "${GH_AW_NODE_BIN}" ]; then
  echo "[entrypoint] Node.js available via GH_AW_NODE_BIN: ${GH_AW_NODE_BIN}"
elif command -v node >/dev/null 2>&1; then
  echo "[entrypoint] Node.js available on PATH: $(command -v node)"
else
  echo "[entrypoint][ERROR] Copilot CLI requires Node.js, but 'node' is not available inside AWF chroot." >&2
  echo "[entrypoint][ERROR] Ensure Node.js is installed on the runner and reachable from PATH inside the chroot." >&2
  echo "[entrypoint][ERROR] If using setup-node or nvm, verify the install path is present and bind-mounted into /host." >&2
  echo "[entrypoint][ERROR] Example locations include /opt/hostedtoolcache/..., $HOME/work/_tool/..., and $HOME/.nvm/..." >&2
  echo "[entrypoint][ERROR] GH_AW_NODE_BIN=${GH_AW_NODE_BIN:-<unset>}" >&2
  echo "[entrypoint][ERROR] PATH=$PATH" >&2
  exit 127
fi
AWFEOF
  fi
  # If AWF_PREFLIGHT_BINARY is set, verify the named binary is reachable inside the
  # chroot before exec'ing the user command. This provides a fast, human-readable
  # diagnostic when the runner slot lacks the binary (e.g. codex not installed).
  if [ -n "${AWF_PREFLIGHT_BINARY:-}" ]; then
    # Validate the binary name: must start with an alphanumeric char or underscore,
    # then contain only [a-zA-Z0-9_.-] — prevents option injection (e.g. "-v")
    # and shell meta-characters in the generated chroot startup script.
    if [[ "${AWF_PREFLIGHT_BINARY}" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$ ]]; then
      # Use "command -v -- <binary>" so the name is never parsed as an option.
      printf 'if ! command -v -- %s >/dev/null 2>&1; then\n' "${AWF_PREFLIGHT_BINARY}" >> "/host${SCRIPT_FILE}"
      printf '  echo "[entrypoint][ERROR] Required binary '"'"'%s'"'"' is not available inside AWF chroot." >&2\n' "${AWF_PREFLIGHT_BINARY}" >> "/host${SCRIPT_FILE}"
      printf '  echo "[entrypoint][ERROR] Ensure '"'"'%s'"'"' is installed on the runner and present in a PATH directory bind-mounted into /host." >&2\n' "${AWF_PREFLIGHT_BINARY}" >> "/host${SCRIPT_FILE}"
      printf '  echo "[entrypoint][ERROR] Standard bind-mounted PATH directories: /tmp/awf-runner-bin, /usr/local/bin, /usr/bin, /bin, /opt." >&2\n' >> "/host${SCRIPT_FILE}"
      printf '  exit 127\n' >> "/host${SCRIPT_FILE}"
      printf 'fi\n' >> "/host${SCRIPT_FILE}"
    else
      echo "[entrypoint][WARN] AWF_PREFLIGHT_BINARY='${AWF_PREFLIGHT_BINARY}' contains unsafe characters; skipping preflight check." >&2
    fi
  fi
  # Apply explicit chroot identity overrides inside the script runtime (after
  # capsh user-switch) so capsh does not clobber HOME/USER/LOGNAME.
  if [ -n "${CHROOT_HOME_OVERRIDE}" ]; then
    printf 'export HOME=%q\n' "${CHROOT_HOME_OVERRIDE}" >> "/host${SCRIPT_FILE}"
  fi
  if [ -n "${CHROOT_USER_OVERRIDE}" ]; then
    printf 'export USER=%q\n' "${CHROOT_USER_OVERRIDE}" >> "/host${SCRIPT_FILE}"
    printf 'export LOGNAME=%q\n' "${CHROOT_USER_OVERRIDE}" >> "/host${SCRIPT_FILE}"
  fi
  # Initialize browser state as the mapped user, not root against host binds.
  declare -f configure_chromium_config >> "/host${SCRIPT_FILE}"
  echo 'configure_chromium_config || exit 1' >> "/host${SCRIPT_FILE}"
  # Append the actual command arguments
  # Docker CMD passes commands as ['/bin/bash', '-c', 'command_string'].
  # Instead of writing the full [bash, -c, cmd] via printf '%q' (which creates
  # a nested bash -c layer), extract the command string and write it directly.
  # This eliminates an extra bash process layer that causes /proc/self/exe to
  # resolve as /bin/bash for runtimes like Java and .NET that check their own
  # process identity via /proc/self/exe.
  # Trust assumption: $3 comes from Docker CMD set by docker-manager.ts using
  # the user's own --allow-domains command. No additional sanitization needed.
  # We use $# -eq 3 (not -ge 3) intentionally: extra args beyond the command
  # string indicate a non-standard invocation that should fall back to printf.
  if [ "$1" = "/bin/bash" ] && [ "$2" = "-c" ] && [ $# -eq 3 ] && [ -n "$3" ]; then
    printf '%s\n' "$3" >> "/host${SCRIPT_FILE}"
  else
    printf '%q ' "$@" >> "/host${SCRIPT_FILE}"
    echo "" >> "/host${SCRIPT_FILE}"
  fi
  chmod +x "/host${SCRIPT_FILE}"
}
