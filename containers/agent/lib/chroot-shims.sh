#!/bin/bash
# Chroot binary resolution and /usr/local/bin overlays sourced by entrypoint.sh.

resolve_chroot_binary_path() {
  # Resolve a binary name to a chroot-absolute path by searching the same
  # directories the chroot PATH will contain: $GITHUB_PATH entries (written by
  # setup-* actions, including tool-cache activations), AWF_HOST_PATH, the
  # AWF-staged binary directories, and the standard system directories.
  # Prints the chroot path on success; returns 1 when the binary is not found.
  local name="$1"
  local search_path=""
  local entry=""

  if [ -n "${GITHUB_PATH:-}" ] && [ -f "/host${GITHUB_PATH}" ]; then
    while IFS= read -r entry; do
      entry="${entry%$'\r'}"  # strip trailing CR (Windows-style CRLF files)
      [ -z "${entry}" ] && continue
      search_path="${search_path}${entry}:"
    done < "/host${GITHUB_PATH}"
  fi
  if [ -n "${AWF_HOST_PATH:-}" ]; then
    search_path="${search_path}${AWF_HOST_PATH}:"
  fi
  search_path="${search_path}/tmp/awf-runner-bin:/run/awf-lib:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

  local dir=""
  local IFS=':'
  for dir in ${search_path}; do
    case "${dir}" in
      /*) ;;
      *) continue ;;
    esac
    if [ -f "/host${dir}/${name}" ] && [ -x "/host${dir}/${name}" ]; then
      printf '%s\n' "${dir}/${name}"
      return 0
    fi
  done
  return 1
}

prepare_usr_local_bin_overlay() {
  # Stage a writable replacement for the chroot's /usr/local/bin.
  #
  # The host /usr tree is bind-mounted read-only at /host/usr, so a missing
  # /usr/local/bin/<tool> entry cannot simply be created. Instead we bind-mount
  # the original directory to a second location that stays reachable inside the
  # chroot (a unique /tmp/awf-usr-local-bin-orig-XXXXXX directory, read-only) and
  # build a symlink farm in /tmp/awf-usr-local-bin-XXXXXX that mirrors every
  # existing entry. The farm is later bind-mounted over /host/usr/local/bin so
  # both the original binaries and the AWF-created shims resolve.
  #
  # Sets USR_LOCAL_BIN_OVERLAY_DIR, USR_LOCAL_BIN_ORIG_DIR and
  # USR_LOCAL_BIN_OVERLAY_READY=1 on success. No host filesystem content is
  # modified.
  if [ "${USR_LOCAL_BIN_OVERLAY_READY}" = "1" ]; then
    return 0
  fi
  if [ ! -d /host/usr/local/bin ]; then
    return 1
  fi
  # Unique staging directories per container run: a fixed name could be reused
  # by a concurrent AWF container or left stale by a previous run on the same
  # host /tmp, which would shadow /usr/local/bin with outdated symlinks.
  local overlay_host_dir="" orig_host_dir=""
  overlay_host_dir="$(mktemp -d /host/tmp/awf-usr-local-bin-XXXXXX 2>/dev/null || true)"
  orig_host_dir="$(mktemp -d /host/tmp/awf-usr-local-bin-orig-XXXXXX 2>/dev/null || true)"
  if [ -z "${overlay_host_dir}" ] || [ -z "${orig_host_dir}" ]; then
    rmdir "${overlay_host_dir:-/nonexistent}" "${orig_host_dir:-/nonexistent}" 2>/dev/null || true
    return 1
  fi
  USR_LOCAL_BIN_OVERLAY_DIR="${overlay_host_dir#/host}"
  USR_LOCAL_BIN_ORIG_DIR="${orig_host_dir#/host}"
  if ! mount --bind /host/usr/local/bin "/host${USR_LOCAL_BIN_ORIG_DIR}" 2>/dev/null; then
    rmdir "${overlay_host_dir}" "${orig_host_dir}" 2>/dev/null || true
    USR_LOCAL_BIN_OVERLAY_DIR=""
    USR_LOCAL_BIN_ORIG_DIR=""
    return 1
  fi
  # Install the teardown here — from this point on there is a bind mount and two
  # staging directories that must be removed however the container exits.
  trap cleanup_usr_local_bin_overlay EXIT
  USR_LOCAL_BIN_OVERLAY_READY=1
  mount -o remount,ro,bind "/host${USR_LOCAL_BIN_ORIG_DIR}" 2>/dev/null || \
    echo "[entrypoint][WARN] Could not remount ${USR_LOCAL_BIN_ORIG_DIR} read-only"

  populate_usr_local_bin_farm
  chown 0:0 "/host${USR_LOCAL_BIN_OVERLAY_DIR}" 2>/dev/null || true
  chmod 0755 "/host${USR_LOCAL_BIN_OVERLAY_DIR}" 2>/dev/null || true
  return 0
}

populate_usr_local_bin_farm() {
  # Mirror every entry of the real /usr/local/bin into the staging farm as a
  # symlink. Uses USR_LOCAL_BIN_OVERLAY_DIR / USR_LOCAL_BIN_ORIG_DIR.
  local entry="" base="" real="" target=""
  # Iterate the original directory (the overlay is not mounted yet) so relative
  # symlinks resolve against their real location rather than the staging path.
  # The dotfile globs are required as well: * skips hidden entries, which would
  # otherwise disappear from /usr/local/bin once the overlay is activated.
  for entry in /host/usr/local/bin/* /host/usr/local/bin/.[!.]* /host/usr/local/bin/..?*; do
    [ -e "${entry}" ] || continue
    base="$(basename "${entry}")"
    real="$(readlink -f "${entry}" 2>/dev/null || true)"
    [ -z "${real}" ] && continue
    case "${real}" in
      /host/usr/local/bin/*)
        # Regular file living directly in /usr/local/bin — point at the
        # read-only copy of the original directory.
        target="${USR_LOCAL_BIN_ORIG_DIR}/${real#/host/usr/local/bin/}"
        ;;
      /host/*)
        # Symlink into another host location — use the resolved chroot path so
        # relative symlinks do not break when re-rooted.
        target="${real#/host}"
        ;;
      *) continue ;;
    esac
    ln -sfn "${target}" "/host${USR_LOCAL_BIN_OVERLAY_DIR}/${base}" 2>/dev/null || true
  done
}

cleanup_usr_local_bin_overlay() {
  # Tear down the /usr/local/bin overlay. Installed as an EXIT trap in the
  # container's root shell: the chroot shell exec's capsh, so its own EXIT trap
  # never fires, and the unmounts need CAP_SYS_ADMIN, which is dropped before the
  # user command runs.
  #
  # Order matters: the farm has to be unmounted from /usr/local/bin before its
  # symlinks are deleted, and the mirrored original directory has to be unmounted
  # before its (now empty) mountpoint can be removed. Only symlinks are deleted —
  # the mirrored directory is a read-only bind mount of the real /usr/local/bin
  # and must never have its contents removed.
  [ "${USR_LOCAL_BIN_OVERLAY_READY:-0}" = "1" ] || return 0
  if [ "${USR_LOCAL_BIN_OVERLAY_MOUNTED:-0}" = "1" ]; then
    umount /host/usr/local/bin 2>/dev/null || \
      echo "[entrypoint][WARN] Could not unmount the /usr/local/bin overlay"
    USR_LOCAL_BIN_OVERLAY_MOUNTED=0
  fi
  find "/host${USR_LOCAL_BIN_OVERLAY_DIR}" -maxdepth 1 -type l -delete 2>/dev/null || true
  umount "/host${USR_LOCAL_BIN_ORIG_DIR}" 2>/dev/null || \
    echo "[entrypoint][WARN] Could not unmount ${USR_LOCAL_BIN_ORIG_DIR}"
  rmdir "/host${USR_LOCAL_BIN_OVERLAY_DIR}" "/host${USR_LOCAL_BIN_ORIG_DIR}" 2>/dev/null || true
  USR_LOCAL_BIN_OVERLAY_READY=0
}

ensure_usr_local_bin_shims() {
  # Some agentic harnesses spawn their CLI through a hardcoded absolute path
  # (e.g. gh-aw's Copilot engine uses /usr/local/bin/copilot) instead of a PATH
  # lookup. Their installers can skip creating that file — a Copilot CLI
  # tool-cache hit only exports the cache directory to PATH/GITHUB_PATH — which
  # makes the harness fail immediately with `spawn /usr/local/bin/copilot ENOENT`.
  #
  # AWF_ENSURE_USR_LOCAL_BIN holds a comma-separated list of binary names that
  # must be reachable at /usr/local/bin/<name> inside the chroot. For each
  # missing name we resolve the real binary via PATH/GITHUB_PATH and create the
  # expected symlink, so AWF no longer depends on upstream tool-cache behavior.
  # The staging directories live in /tmp and are root-owned (0755), so the
  # unprivileged chroot user cannot inject binaries into them. They are unmounted
  # and removed by cleanup_usr_local_bin_overlay() on container exit.
  USR_LOCAL_BIN_OVERLAY_DIR=""
  USR_LOCAL_BIN_ORIG_DIR=""
  USR_LOCAL_BIN_OVERLAY_READY=0
  USR_LOCAL_BIN_OVERLAY_MOUNTED=0

  [ -z "${AWF_ENSURE_USR_LOCAL_BIN:-}" ] && return 0

  local name="" resolved="" created=0
  local names=()
  IFS=',' read -r -a names <<< "${AWF_ENSURE_USR_LOCAL_BIN}"
  for name in "${names[@]}"; do
    [ -z "${name}" ] && continue
    if [[ ! "${name}" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]]; then
      echo "[entrypoint][WARN] Ignoring invalid AWF_ENSURE_USR_LOCAL_BIN entry: ${name}"
      continue
    fi
    if [ -e "/host/usr/local/bin/${name}" ]; then
      continue
    fi
    resolved="$(resolve_chroot_binary_path "${name}" || true)"
    if [ -z "${resolved}" ]; then
      echo "[entrypoint][WARN] /usr/local/bin/${name} is missing and '${name}' could not be resolved from PATH/GITHUB_PATH"
      continue
    fi
    echo "[entrypoint] /usr/local/bin/${name} is missing; resolved '${name}' at ${resolved}"
    if ln -sfn "${resolved}" "/host/usr/local/bin/${name}" 2>/dev/null; then
      echo "[entrypoint] Created /usr/local/bin/${name} -> ${resolved}"
    elif prepare_usr_local_bin_overlay && \
         ln -sfn "${resolved}" "/host${USR_LOCAL_BIN_OVERLAY_DIR}/${name}" 2>/dev/null; then
      created=1
      echo "[entrypoint] Staged /usr/local/bin/${name} -> ${resolved} (read-only /usr overlay)"
    else
      echo "[entrypoint][WARN] Could not create /usr/local/bin/${name}; harnesses using that hardcoded path may fail"
    fi
  done

  if [ "${created}" = "1" ]; then
    if mount --bind "/host${USR_LOCAL_BIN_OVERLAY_DIR}" /host/usr/local/bin 2>/dev/null; then
      USR_LOCAL_BIN_OVERLAY_MOUNTED=1
      mount -o remount,ro,bind /host/usr/local/bin 2>/dev/null || \
        echo "[entrypoint][WARN] Could not remount /host/usr/local/bin read-only"
      echo "[entrypoint] Activated /usr/local/bin overlay with AWF-created shims"
    else
      echo "[entrypoint][WARN] Could not activate /usr/local/bin overlay; hardcoded-path spawns may fail"
    fi
  fi
}
