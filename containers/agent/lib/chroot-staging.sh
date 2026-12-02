#!/bin/bash
# Chroot library, helper, and CA staging sourced by entrypoint.sh.

copy_preload_libs() {
  # Copy one-shot-token library to host filesystem for LD_PRELOAD in chroot
  # This prevents tokens from being read multiple times by malicious code
  # Staged under /run/awf-lib, which lives on the container's own writable
  # rootfs. /tmp cannot be used: it is bind-mounted from the host and
  # filesystem.allowWrite may narrow it to read-only, which would silently
  # disable this protection.
  # Sets ONE_SHOT_TOKEN_LIB (empty string if unavailable or incompatible)
  ONE_SHOT_TOKEN_LIB=""
  if [ -f /usr/local/lib/one-shot-token.so ]; then
    # Create the library directory on the container rootfs (always writable)
    if mkdir -p /host/run/awf-lib 2>/dev/null; then
      # Copy the library and verify it exists after copying
      if cp /usr/local/lib/one-shot-token.so /host/run/awf-lib/one-shot-token.so 2>/dev/null && \
         [ -f /host/run/awf-lib/one-shot-token.so ]; then
        # Probe compatibility with the host's dynamic linker before committing to LD_PRELOAD.
        # Run the probe inside chroot /host so the ELF interpreter and all library paths
        # (e.g. /lib/ld-musl-*.so.1 on Alpine) resolve against the host filesystem, not
        # the container's.  This avoids false negatives where the container's glibc
        # interpreter would accept the .so even though the host loader cannot.
        if chroot /host /bin/sh -c 'LD_PRELOAD=/run/awf-lib/one-shot-token.so /bin/true' 2>/dev/null; then
          ONE_SHOT_TOKEN_LIB="/run/awf-lib/one-shot-token.so"
          echo "[entrypoint] One-shot token library copied to chroot at ${ONE_SHOT_TOKEN_LIB}"
        else
          echo "[entrypoint][WARN] one-shot-token.so failed to load on host dynamic linker (host libc incompatibility, e.g. musl/Alpine)"
          echo "[entrypoint][WARN] Token protection will be disabled (tokens may be readable multiple times)"
          rm -f /host/run/awf-lib/one-shot-token.so 2>/dev/null || true
        fi
      else
        # The library exists but could not be staged. Continuing would silently
        # drop a security control, so fail closed instead.
        echo "[entrypoint][ERROR] Could not copy one-shot-token library to /run/awf-lib" >&2
        echo "[entrypoint][ERROR] Refusing to start without one-shot token protection" >&2
        exit 1
      fi
    else
      echo "[entrypoint][ERROR] Could not create /run/awf-lib directory" >&2
      echo "[entrypoint][ERROR] Refusing to start without one-shot token protection" >&2
      exit 1
    fi
  fi
}

copy_browser_libs() {
  # Stage the Ubuntu 22.04 Chromium/Playwright runtime payload baked into the image
  # (containers/agent/Dockerfile: browser-libs stage) so it is visible inside the
  # chroot. Installing the packages into the image's /usr is not sufficient on
  # its own: AWF_CHROOT_ENABLED=true chroots to /host, and buildSystemMounts()
  # bind-mounts the runner's own /usr, /lib, etc. over the image's, shadowing
  # anything installed in this layer.
  #
  # The Dockerfile records the manifest of .so files owned by those packages
  # (including their transitive dependencies, e.g. fontconfig/freetype/harfbuzz)
  # at /usr/local/share/awf/browser-libs.manifest. We copy each one, preserving
  # its original directory structure, under /run/awf-lib/browser-libs -- which
  # lives on the container's own writable rootfs (not bind-mounted) -- and point
  # LD_LIBRARY_PATH at the resulting directories. Keep the runner's existing
  # libraries: overriding them with older GLib, etc. can break newer host tools.
  #
  # Sets BROWSER_LD_LIBRARY_PATH (empty string if unavailable or nothing to stage).
  BROWSER_LD_LIBRARY_PATH=""
  MANIFEST="/usr/local/share/awf/browser-libs.manifest"
  SOURCE_ROOT="/usr/local/share/awf/browser-libs"
  if [ -s "$MANIFEST" ]; then
    STAGE_ROOT="/host/run/awf-lib/browser-libs"
    if mkdir -p "$STAGE_ROOT" 2>/dev/null; then
      CHECK_MANIFEST="${STAGE_ROOT}/.manifest"
      if ! cp "$MANIFEST" "$CHECK_MANIFEST" 2>/dev/null; then
        echo "[entrypoint][WARN] Could not prepare browser runtime library lookup; Chromium/Playwright browsers may fail to launch" >&2
        return
      fi
      if ! RUNNER_LIBS="$(chroot /host /bin/sh -c '
        while IFS= read -r lib; do
          if [ -e "$lib" ] || [ -L "$lib" ]; then
            printf "path:%s\n" "$lib"
          fi
        done < "$1"
        /sbin/ldconfig -p 2>/dev/null | while IFS= read -r line; do
          set -f
          set -- $line
          if [ "$3" = "=>" ] && [ -f "$4" ] && [ -r "$4" ]; then
            printf "name:%s\n" "$1"
          fi
        done
      ' sh "/run/awf-lib/browser-libs/.manifest" 2>/dev/null)"; then
        rm -f "$CHECK_MANIFEST"
        echo "[entrypoint][WARN] Could not inspect runner browser libraries; Chromium/Playwright browsers may fail to launch" >&2
        return
      fi
      rm -f "$CHECK_MANIFEST"
      RUNNER_LIBS="
${RUNNER_LIBS}
"
      LIB_DIRS=""
      while IFS= read -r lib; do
        [ -z "$lib" ] && continue
        [ -f "${SOURCE_ROOT}${lib}" ] || continue
        # Keep exact-path libraries (including plugins and masks), and avoid
        # overriding a runner library resolved by soname from another directory.
        case "$RUNNER_LIBS" in
          *"
path:$lib
"*|*"
name:${lib##*/}
"*) continue ;;
        esac
        dest="${STAGE_ROOT}${lib}"
        dest_dir="$(dirname "$dest")"
        if mkdir -p "$dest_dir" 2>/dev/null && cp -L "${SOURCE_ROOT}${lib}" "$dest" 2>/dev/null; then
          rel_dir="$(dirname "$lib")"
          case " $LIB_DIRS " in
            *" $rel_dir "*) ;;
            *) LIB_DIRS="$LIB_DIRS $rel_dir" ;;
          esac
        else
          echo "[entrypoint][WARN] Could not stage browser runtime library $lib" >&2
        fi
      done < "$MANIFEST"
      if [ -n "$LIB_DIRS" ]; then
        for rel_dir in $LIB_DIRS; do
          BROWSER_LD_LIBRARY_PATH="${BROWSER_LD_LIBRARY_PATH:+$BROWSER_LD_LIBRARY_PATH:}/run/awf-lib/browser-libs${rel_dir}"
        done
        echo "[entrypoint] Chromium/Playwright runtime libraries staged for chroot at ${STAGE_ROOT}"
      fi
    else
      echo "[entrypoint][WARN] Could not create ${STAGE_ROOT}; Chromium/Playwright browsers may fail to launch" >&2
    fi
  fi
}

copy_agent_helper_scripts() {
  # Copy get-claude-key.sh and gh CLI proxy wrapper to chroot-accessible paths.
  # Both scripts are baked into the Docker image but shadowed by host bind mounts
  # inside chroot. They are copied to /run/awf-lib/ -- on the container's own
  # writable rootfs, not the host-bound /tmp which filesystem.allowWrite may
  # narrow to read-only -- so they remain accessible after the chroot activates.
  # Sets CHROOT_KEY_HELPER; may update AWF_HOST_PATH.

  # Copy get-claude-key.sh to chroot-accessible path
  # The script is baked into the Docker image at /usr/local/bin/, but the chroot
  # bind-mounts the host's /usr (read-only), shadowing the container's copy.
  # We must copy it to /run/awf-lib/ (container rootfs) before the chroot activates.
  CHROOT_KEY_HELPER=""
  if [ -n "$CLAUDE_CODE_API_KEY_HELPER" ] && [ -f "$CLAUDE_CODE_API_KEY_HELPER" ]; then
    if mkdir -p /host/run/awf-lib 2>/dev/null; then
      CHROOT_KEY_HELPER="/run/awf-lib/$(basename "$CLAUDE_CODE_API_KEY_HELPER")"
      if cp "$CLAUDE_CODE_API_KEY_HELPER" "/host${CHROOT_KEY_HELPER}" 2>/dev/null && \
         chmod +x "/host${CHROOT_KEY_HELPER}" 2>/dev/null; then
        echo "[entrypoint] Claude key helper copied to chroot at ${CHROOT_KEY_HELPER}"
        # Update apiKeyHelper in config files to use the chroot-accessible path
        for cfg in "/host$HOME/.claude.json" "/host$HOME/.claude/settings.json"; do
          if [ -f "$cfg" ] && grep -q '"apiKeyHelper"' "$cfg" 2>/dev/null; then
            if AWF_CFG="$cfg" AWF_NEW="$CHROOT_KEY_HELPER" \
               node -e "
                 const fs = require('fs');
                 const f = process.env.AWF_CFG;
                 const obj = JSON.parse(fs.readFileSync(f, 'utf8'));
                 obj.apiKeyHelper = process.env.AWF_NEW;
                 fs.writeFileSync(f, JSON.stringify(obj) + '\n');
               " 2>/dev/null; then
              echo "[entrypoint] ✓ Updated apiKeyHelper path in $cfg"
            fi
          fi
        done
        CLAUDE_CODE_API_KEY_HELPER="$CHROOT_KEY_HELPER"
      else
        echo "[entrypoint][WARN] Could not copy get-claude-key.sh to chroot"
        echo "[entrypoint][WARN] Claude Code API key helper may not work in chroot mode"
        CHROOT_KEY_HELPER=""
      fi
    fi
  fi

  # Activate gh CLI proxy wrapper when CLI proxy sidecar is enabled.
  # The wrapper at /usr/local/bin/gh-cli-proxy-wrapper.sh (baked into the image)
  # is copied to /run/awf-lib/gh so it is accessible inside the chroot at a
  # location that takes precedence over the host's /usr/bin/gh mount.
  if [ -n "$AWF_CLI_PROXY_URL" ] && [ -f /usr/local/bin/gh-cli-proxy-wrapper.sh ]; then
    if mkdir -p /host/run/awf-lib 2>/dev/null && \
       cp /usr/local/bin/gh-cli-proxy-wrapper.sh /host/run/awf-lib/gh 2>/dev/null && \
       chmod +x /host/run/awf-lib/gh 2>/dev/null; then
      # The chroot will see this as /run/awf-lib/gh (the /host prefix is the bind mount)
      echo "[entrypoint] gh CLI proxy wrapper installed at /run/awf-lib/gh (inside chroot)"
      # Prepend /run/awf-lib to PATH so the wrapper takes precedence over host gh
      export AWF_HOST_PATH="/run/awf-lib:${AWF_HOST_PATH:-$PATH}"
    else
      # The CLI proxy is enabled, so an unwrapped gh would bypass credential
      # mediation entirely. Fail closed rather than silently downgrade.
      echo "[entrypoint][ERROR] Could not install gh CLI proxy wrapper at /run/awf-lib/gh" >&2
      echo "[entrypoint][ERROR] Refusing to start with an unmediated gh CLI" >&2
      exit 1
    fi
  fi

}

copy_dind_runner_binary() {
  # In split-filesystem DinD setups with --docker-host-path-prefix pointing at
  # a shared /tmp root, docker-manager stages the invoking CLI binary under
  # /tmp/awf-runner-bin/<name>. Copy it into /run/awf-lib so the chrooted PATH
  # can resolve the expected command name (copilot, claude, etc.) without
  # requiring manual bootstrap copies into the daemon's /usr/local/bin.
  # Sets STAGED_RUNNER_BINARY_CHROOT; may update AWF_HOST_PATH.
  STAGED_RUNNER_BINARY_CHROOT=""
  if [ -n "${AWF_STAGED_RUNNER_BINARY_NAME:-}" ]; then
    if [[ ! "${AWF_STAGED_RUNNER_BINARY_NAME}" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]]; then
      echo "[entrypoint][WARN] Ignoring invalid AWF_STAGED_RUNNER_BINARY_NAME=${AWF_STAGED_RUNNER_BINARY_NAME}"
    elif [ -f "/tmp/awf-runner-bin/${AWF_STAGED_RUNNER_BINARY_NAME}" ]; then
      if mkdir -p /host/run/awf-lib 2>/dev/null; then
        if cp "/tmp/awf-runner-bin/${AWF_STAGED_RUNNER_BINARY_NAME}" "/host/run/awf-lib/${AWF_STAGED_RUNNER_BINARY_NAME}" 2>/dev/null && \
           chmod +x "/host/run/awf-lib/${AWF_STAGED_RUNNER_BINARY_NAME}" 2>/dev/null; then
          STAGED_RUNNER_BINARY_CHROOT="/run/awf-lib/${AWF_STAGED_RUNNER_BINARY_NAME}"
          case ":${AWF_HOST_PATH:-$PATH}:" in
            *":/run/awf-lib:"*) ;;
            *) export AWF_HOST_PATH="/run/awf-lib:${AWF_HOST_PATH:-$PATH}" ;;
          esac
          echo "[entrypoint] Runner binary staged for chroot at ${STAGED_RUNNER_BINARY_CHROOT}"
        else
          echo "[entrypoint][WARN] Could not stage runner binary ${AWF_STAGED_RUNNER_BINARY_NAME} into chroot"
        fi
      fi
    fi
  fi

  # When chroot.binariesSourcePath is configured, the firewall mounts the runner-bin
  # overlay at /host/tmp/awf-runner-bin (inside chroot: /tmp/awf-runner-bin).
  # Prepend it to AWF_HOST_PATH so the chrooted PATH resolves runner-installed binaries
  # (e.g. copilot, claude) even when they are absent from /usr/local/bin in the staged
  # host filesystem. This is the primary mechanism for ARC/DinD runners where the
  # runner-installed binaries live on the runner's /tmp emptyDir, not in /usr.
  if [ -d /host/tmp/awf-runner-bin ]; then
    case ":${AWF_HOST_PATH:-$PATH}:" in
      *":/tmp/awf-runner-bin:"*) ;;
      *) export AWF_HOST_PATH="/tmp/awf-runner-bin:${AWF_HOST_PATH:-$PATH}" ;;
    esac
    echo "[entrypoint] Runner binaries overlay detected at /tmp/awf-runner-bin; prepended to PATH"
  fi
}

copy_awf_ca_cert() {
  # Copy AWF CA certificate to chroot-accessible path for ssl-bump TLS trust.
  # NODE_EXTRA_CA_CERTS points to /usr/local/share/ca-certificates/awf-ca.crt which
  # is a Docker volume mount on the container's overlay filesystem. After chroot /host,
  # this path is inaccessible. Copy to /run/awf-lib/ (container rootfs) and update the
  # env var so Node.js (Claude Code), curl, git, Python, etc. trust the Squid CA.
  # Sets AWF_CA_CHROOT; exports NODE_EXTRA_CA_CERTS, SSL_CERT_FILE, REQUESTS_CA_BUNDLE.
  AWF_CA_CHROOT=""
  if [ "${AWF_SSL_BUMP_ENABLED}" = "true" ] && [ -f /usr/local/share/ca-certificates/awf-ca.crt ]; then
    if mkdir -p /host/run/awf-lib 2>/dev/null; then
      if cp /usr/local/share/ca-certificates/awf-ca.crt /host/run/awf-lib/awf-ca.crt 2>/dev/null && \
         [ -f /host/run/awf-lib/awf-ca.crt ]; then
        AWF_CA_CHROOT="/run/awf-lib/awf-ca.crt"
        export NODE_EXTRA_CA_CERTS="$AWF_CA_CHROOT"
        # SSL_CERT_FILE is respected by curl, git, Python requests, Ruby, and most
        # OpenSSL-based tools. This ensures non-Node.js tools also trust the AWF CA.
        export SSL_CERT_FILE="$AWF_CA_CHROOT"
        export REQUESTS_CA_BUNDLE="$AWF_CA_CHROOT"
        echo "[entrypoint] AWF CA certificate copied to chroot at $AWF_CA_CHROOT"
        echo "[entrypoint] NODE_EXTRA_CA_CERTS updated to $AWF_CA_CHROOT"
        echo "[entrypoint] SSL_CERT_FILE updated to $AWF_CA_CHROOT"
      else
        echo "[entrypoint][WARN] Could not copy AWF CA certificate to chroot — ssl-bump TLS may fail"
      fi
    else
      echo "[entrypoint][WARN] Could not create /host/run/awf-lib for CA cert — ssl-bump TLS may fail in chroot"
    fi
  fi
}

copy_system_ca_bundle() {
  # Never point TLS clients straight at a host bundle or hashed CA directory.
  # Build a private store before covering mounted trust paths in this namespace.
  local trust="/host/run/awf-lib/trust"
  local inputs=() candidate
  local directories=(
    /host/etc/ssl/certs
    /host/etc/pki/ca-trust/extracted/pem
    /host/etc/pki/tls/certs
  )
  for candidate in /host/etc/ssl/certs /host/etc/pki/tls/certs \
    /host/etc/ssl/cert.pem /host/etc/pki/tls/cert.pem \
    /host/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem; do
    [ ! -e "$candidate" ] || inputs+=("$candidate")
  done
  if [ -n "${AWF_CA_CHROOT:-}" ]; then
    inputs+=("/host${AWF_CA_CHROOT}")
  elif [ "${AWF_SSL_BUMP_ENABLED:-}" = "true" ]; then
    echo "[entrypoint][ERROR] AWF CA certificate was not staged in the agent chroot; refusing to start ssl-bump without AWF trust" >&2
    exit 1
  elif [ -n "${NODE_EXTRA_CA_CERTS:-}" ]; then
    candidate="/host${NODE_EXTRA_CA_CERTS}"
    if [[ "${NODE_EXTRA_CA_CERTS}" != /* ]]; then
      local ca_workdir="${CHROOT_WORKDIR:-/}"
      (cd "/host${ca_workdir}" 2>/dev/null) || ca_workdir="/"
      candidate="$(realpath -e -- "/host${ca_workdir}/${NODE_EXTRA_CA_CERTS}" 2>/dev/null)" || candidate=""
      [[ "$candidate" == /host/* ]] || candidate=""
    fi
    if [ -f "$candidate" ]; then
      inputs+=("$candidate")
    else
      echo "[entrypoint][WARN] NODE_EXTRA_CA_CERTS=${NODE_EXTRA_CA_CERTS} is not visible in the agent chroot; skipping extra CA input. Stage and mount the bundle if private CA trust is required." >&2
    fi
  fi
  if [ "${#inputs[@]}" -eq 0 ]; then
    echo "[entrypoint][ERROR] No CA store available for AWF trust policy" >&2
    exit 1
  fi
  mkdir -p "$trust"
  sh /opt/awf/trust/filter-ca-store.sh "$trust" "${inputs[@]}"
  cp /opt/awf/trust/node-trust.cjs "$trust/node-trust.cjs"
  # Preserve distro/vendor Java stores before the overlay hides their paths.
  # JDK cacerts symlinks may target java/cacerts or adoptium/cacerts.
  local java_store relative_store
  for java_store in /host/etc/ssl/certs/*/cacerts; do
    relative_store="${java_store#/host/etc/ssl/certs/}"
    if [ -L "$java_store" ]; then
      chroot /host /bin/sh -c '[ -f "$1" ]' sh "/etc/ssl/certs/$relative_store" || continue
      mkdir -p "$trust/certs/$(dirname "$relative_store")"
      chroot /host /bin/sh -c 'cp -L "$1" "$2"' sh \
        "/etc/ssl/certs/$relative_store" "${trust#/host}/certs/$relative_store"
    else
      [ -f "$java_store" ] || continue
      mkdir -p "$trust/certs/$(dirname "$relative_store")"
      cp -L "$java_store" "$trust/certs/$relative_store"
    fi
  done
  # The /run staging root is container-local; none of these operations writes
  # through the read-only host /etc bind mounts.
  for candidate in "${directories[@]}"; do
    [ ! -d "$candidate" ] || {
      mount --bind "$trust/certs" "$candidate"
      mount -o remount,ro,bind "$candidate"
    }
  done
  for candidate in /host/etc/ssl/cert.pem /host/etc/pki/tls/cert.pem; do
    [ ! -f "$candidate" ] || {
      mount --bind "$trust/ca-certificates.crt" "$candidate"
      mount -o remount,ro,bind "$candidate"
    }
  done
  # Standard CAfile names must also work independently of environment settings.
  # The overlaid directories no longer contain their original bundle files.
  for candidate in ca-certificates.crt ca-bundle.crt ca-bundle.pem tls-ca-bundle.pem cert.pem; do
    cp "$trust/ca-certificates.crt" "$trust/certs/$candidate"
  done
  chmod -R a-w "$trust"
  SYSTEM_CA_CHROOT="/run/awf-lib/trust/ca-certificates.crt"
  export SSL_CERT_FILE="$SYSTEM_CA_CHROOT"
  export SSL_CERT_DIR="/run/awf-lib/trust/certs"
  export NODE_EXTRA_CA_CERTS="$SYSTEM_CA_CHROOT"
  export REQUESTS_CA_BUNDLE="$SYSTEM_CA_CHROOT"
  export CURL_CA_BUNDLE="$SYSTEM_CA_CHROOT"
  export GIT_SSL_CAINFO="$SYSTEM_CA_CHROOT"
  export NODE_OPTIONS="${NODE_OPTIONS:+${NODE_OPTIONS} }--require=/run/awf-lib/trust/node-trust.cjs"
  echo "[entrypoint] Filtered host CA trust staged at $SYSTEM_CA_CHROOT (host store unchanged)"
}
