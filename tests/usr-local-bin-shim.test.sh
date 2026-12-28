#!/bin/bash
# Unit test for the /usr/local/bin shim helpers in containers/agent/entrypoint.sh
#
# Harnesses such as gh-aw's Copilot engine spawn their CLI through the hardcoded
# path /usr/local/bin/copilot. When the Copilot CLI tool-cache is warm, the
# upstream installer only exports the cache directory to PATH/GITHUB_PATH and
# never installs that wrapper, so the spawn fails with ENOENT.
#
# These tests exercise resolve_chroot_binary_path() and ensure_usr_local_bin_shims()
# against a writable fixture root with simulated read-only and bind mounts.

set -e

if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null && sudo -n true 2>/dev/null; then
    exec sudo -n bash "$0" "$@"
  fi
  echo "SKIP: chroot shim tests require root or passwordless sudo"
  exit 0
fi

ENTRYPOINT="$(dirname "$0")/../containers/agent/entrypoint.sh"

if [ ! -f "${ENTRYPOINT}" ]; then
  echo "❌ Cannot find entrypoint.sh at ${ENTRYPOINT}"
  exit 1
fi

PASS=0
FAIL=0

pass() { echo "✓ $1"; PASS=$((PASS + 1)); }
fail() { echo "❌ FAIL: $1"; FAIL=$((FAIL + 1)); }

# Build sourceable module definitions where every /host prefix points at a
# writable fixture root (same technique as tests/entrypoint-phase-functions.test.sh).
TMPDIR_TEST="$(mktemp -d)"
trap 'rm -rf "${TMPDIR_TEST}"' EXIT
chmod 755 "${TMPDIR_TEST}"

HOST_ROOT="${TMPDIR_TEST}/host-root"
FIXTURE_ENTRYPOINT="${TMPDIR_TEST}/entrypoint-fixture.sh"
mkdir -p "${HOST_ROOT}/bin" "${HOST_ROOT}/usr/sbin" "${HOST_ROOT}/dev"
touch "${HOST_ROOT}/dev/null"
chmod 666 "${HOST_ROOT}/dev/null"
cp /bin/bash "${HOST_ROOT}/bin/bash"
cp /usr/sbin/capsh "${HOST_ROOT}/usr/sbin/capsh"
while read -r lib; do
  [ -f "${lib}" ] || continue
  mkdir -p "${HOST_ROOT}$(dirname "${lib}")"
  cp -L "${lib}" "${HOST_ROOT}${lib}"
done < <(ldd /bin/bash /usr/sbin/capsh | awk '/=> \// {print $3} /^[[:space:]]*\// {print $1}')
{
  printf 'set -e\n'
  cat "$(dirname "${ENTRYPOINT}")"/lib/*.sh
  printf '\nCAPSH_IDENTITY_ARGS=()\nCAPS_TO_DROP=cap_sys_chroot,cap_sys_admin\nexport GITHUB_PATH\n'
} > "${FIXTURE_ENTRYPOINT}"
sed -i "s#/host\\([^a-z]\\)#${HOST_ROOT}\\1#g" "${FIXTURE_ENTRYPOINT}"

# Fixture layout: copilot lives only in a tool-cache directory exported through
# GITHUB_PATH, exactly like a warm Copilot CLI cache hit.
CACHE_BIN="/opt/hostedtoolcache/copilot/1.2.3/x64/bin"
mkdir -p "${HOST_ROOT}${CACHE_BIN}" "${HOST_ROOT}/usr/local/bin" "${HOST_ROOT}/tmp"
chmod 1777 "${HOST_ROOT}/tmp"
printf '#!/bin/sh\necho copilot\n' > "${HOST_ROOT}${CACHE_BIN}/copilot"
chmod +x "${HOST_ROOT}${CACHE_BIN}/copilot"

GITHUB_PATH_FILE="/tmp/github-path"
printf '%s\n' "${CACHE_BIN}" > "${HOST_ROOT}${GITHUB_PATH_FILE}"

run_case() {
  (
    set -e
    # shellcheck disable=SC1090
    . "${FIXTURE_ENTRYPOINT}"
    GITHUB_PATH="${GITHUB_PATH_FILE}"
    AWF_HOST_PATH=""
    "$@"
  )
}

# 1. resolve_chroot_binary_path() finds binaries listed in $GITHUB_PATH
if resolved="$(run_case resolve_chroot_binary_path copilot)" && \
   [ "${resolved}" = "${CACHE_BIN}/copilot" ]; then
  pass "resolve_chroot_binary_path() resolves a binary via GITHUB_PATH entries"
else
  fail "resolve_chroot_binary_path() did not resolve copilot via GITHUB_PATH (got '${resolved:-}')"
fi

# 2. Unknown binaries are reported as not found: exactly status 1 with no
#    output. Any other failure (e.g. 127 for an undefined function) must not
#    masquerade as a clean "not found".
missing_out="${TMPDIR_TEST}/missing-output"
run_case resolve_chroot_binary_path definitely-not-installed > "${missing_out}" 2>/dev/null && missing_status=0 || missing_status=$?
if [ "${missing_status}" -eq 1 ] && [ ! -s "${missing_out}" ]; then
  pass "resolve_chroot_binary_path() returns 1 with no output for a missing binary"
else
  fail "resolve_chroot_binary_path() missing binary: status=${missing_status}, output bytes (hex)='$(od -An -v -tx1 < "${missing_out}")'"
fi

# 3. ensure_usr_local_bin_shims() creates the hardcoded path when it is missing
rm -f "${HOST_ROOT}/usr/local/bin/copilot"
(
  set -e
  # shellcheck disable=SC1090
  . "${FIXTURE_ENTRYPOINT}"
  GITHUB_PATH="${GITHUB_PATH_FILE}"
  AWF_HOST_PATH=""
  AWF_ENSURE_USR_LOCAL_BIN="copilot"
  ensure_usr_local_bin_shims
) > /dev/null
if [ -L "${HOST_ROOT}/usr/local/bin/copilot" ] && \
   [ "$(readlink "${HOST_ROOT}/usr/local/bin/copilot")" = "${CACHE_BIN}/copilot" ]; then
  pass "ensure_usr_local_bin_shims() creates /usr/local/bin/copilot pointing at the resolved binary"
else
  fail "ensure_usr_local_bin_shims() did not create the expected /usr/local/bin/copilot symlink"
fi

# Compare the generated command's lookup with a freshly staged shim. Translate
# PATH into fixture paths only for command -v, before the shim exists.
check_command_lookup() (
  # shellcheck disable=SC1090
  . "${FIXTURE_ENTRYPOINT}"
  # shellcheck disable=SC2317
  configure_chromium_config() { :; }
  SCRIPT_FILE=/command.sh
  export CHROOT_HOME_OVERRIDE=/home/chroot-user
  AWF_HOST_PATH="$1"
  export NPM_CONFIG_PREFIX="$2" HOST_ROOT
  AWF_ENSURE_USR_LOCAL_BIN=copilot
  rm -f "${HOST_ROOT}/usr/local/bin/copilot"
  # shellcheck disable=SC2016
  build_path_script /bin/bash -c 'PATH="$HOST_ROOT${PATH//:/:$HOST_ROOT}" command -v copilot' >/dev/null
  # Do not create npm directories outside the fixture.
  local selected
  selected="$(bash -c 'mkdir() { :; }; source "$1"' _ "${HOST_ROOT}${SCRIPT_FILE}")"
  ensure_usr_local_bin_shims >/dev/null
  [ "${selected}" = "${HOST_ROOT}$3/copilot" ] &&
    [ "$(readlink "${HOST_ROOT}/usr/local/bin/copilot")" = "$3/copilot" ]
)

mkdir -p "${HOST_ROOT}/opt/npm/bin" "${HOST_ROOT}/opt/copilot-cache/bin"
cp "${HOST_ROOT}${CACHE_BIN}/copilot" "${HOST_ROOT}/opt/copilot-cache/bin/copilot"
printf '#!/bin/sh\necho npm\n' > "${HOST_ROOT}/opt/npm/bin/copilot"
chmod +x "${HOST_ROOT}/opt/npm/bin/copilot"
if GITHUB_PATH="${GITHUB_PATH_FILE}" check_command_lookup /opt/copilot-cache/bin:/usr/bin:/bin /opt/npm /opt/npm/bin; then
  pass "shim and command prefer npm over host PATH and GitHub entries"
else
  fail "shim and command disagree on npm precedence"
fi
if GITHUB_PATH="" check_command_lookup /usr/bin:/bin /opt/npm /opt/npm/bin; then
  pass "shim and command find a binary available only in the npm prefix"
else
  fail "npm-only binary was not selected"
fi
if GITHUB_PATH="${GITHUB_PATH_FILE}" check_command_lookup /opt/copilot-cache/bin:/usr/bin:/bin "" /opt/copilot-cache/bin; then
  pass "explicit host PATH takes precedence over the GitHub file"
else
  fail "shim or command ignored explicit host PATH"
fi
rm -f "${HOST_ROOT}/usr/local/bin/copilot"
if resolved="$(GITHUB_PATH_FILE="" run_case resolve_chroot_binary_path copilot)" &&
   [ "${resolved}" = "${CACHE_BIN}/copilot" ]; then
  pass "shim discovers fallback toolcache binaries without a GitHub file"
else
  fail "shim did not discover the fallback toolcache binary"
fi
mkdir -p "${HOST_ROOT}/home/chroot-user/.npm-global/bin"
cp "${HOST_ROOT}/opt/npm/bin/copilot" "${HOST_ROOT}/home/chroot-user/.npm-global/bin/copilot"
if GITHUB_PATH="" check_command_lookup /usr/bin:/bin "" /home/chroot-user/.npm-global/bin; then
  pass "default npm prefix uses the resolved chroot home"
else
  fail "default npm prefix did not use the chroot home"
fi
rm -f "${HOST_ROOT}/home/chroot-user/.npm-global/bin/copilot"

check_guest_lookup() (
  # shellcheck disable=SC1090
  . "${FIXTURE_ENTRYPOINT}"
  # shellcheck disable=SC2317
  configure_chromium_config() { :; }
  SCRIPT_FILE=/command.sh
  CHROOT_WORKDIR="$1"
  export NPM_CONFIG_PREFIX="$2"
  AWF_HOST_PATH="$3"
  local expected="$4" selected
  CAPSH_IDENTITY_ARGS=(--gid=65534 --uid=65534)
  AWF_ENSURE_USR_LOCAL_BIN=copilot
  rm -f "${HOST_ROOT}/usr/local/bin/copilot"
  # shellcheck disable=SC2016
  build_path_script /bin/bash -c '
    selected="$(command -v copilot)" || exit 1
    case "$selected" in
      /*) printf "%s\n" "$selected" ;;
      ./*) printf "%s/%s\n" "${PWD%/}" "${selected#./}" ;;
      *) printf "%s/%s\n" "${PWD%/}" "$selected" ;;
    esac
  ' >/dev/null
  selected="$(chroot "${HOST_ROOT}" /bin/bash -p -c '
    cd "$1" 2>/dev/null || cd /
    exec capsh --drop=cap_sys_chroot,cap_sys_admin --gid=65534 --uid=65534 -- -c /command.sh
  ' _ "${CHROOT_WORKDIR}")"
  ensure_usr_local_bin_shims >/dev/null
  [ "${selected}" = "${expected}" ] &&
    [ "$(readlink "${HOST_ROOT}/usr/local/bin/copilot")" = "${expected}" ]
)

mkdir -p "${HOST_ROOT}/opt/npm/lib" "${HOST_ROOT}/workspace/.npm-global/bin" \
  "${HOST_ROOT}/restricted/bin"
cp "${HOST_ROOT}/opt/npm/bin/copilot" "${HOST_ROOT}/opt/npm/lib/copilot"
rm "${HOST_ROOT}/opt/npm/bin/copilot"
ln -s /opt/npm/lib/copilot "${HOST_ROOT}/opt/npm/bin/copilot"
if GITHUB_PATH="" check_guest_lookup / /opt/npm /opt/copilot-cache/bin /opt/npm/bin/copilot; then
  pass "guest lookup follows absolute npm symlinks"
else
  fail "guest lookup missed an absolute npm symlink"
fi

cp "${HOST_ROOT}/opt/npm/lib/copilot" "${HOST_ROOT}/restricted/bin/copilot"
chmod 700 "${HOST_ROOT}/restricted"
if GITHUB_PATH="" check_guest_lookup / /restricted /opt/copilot-cache/bin /opt/copilot-cache/bin/copilot; then
  pass "guest lookup uses the mapped user's permissions"
else
  fail "guest lookup selected a binary inaccessible to the mapped user"
fi

cp "${HOST_ROOT}/opt/npm/lib/copilot" "${HOST_ROOT}/workspace/.npm-global/bin/copilot"
if GITHUB_PATH="" check_guest_lookup /workspace .npm-global /opt/copilot-cache/bin /workspace/.npm-global/bin/copilot; then
  pass "guest lookup resolves a relative npm prefix from the working directory"
else
  fail "guest lookup missed a relative npm prefix"
fi

cp "${HOST_ROOT}/opt/npm/lib/copilot" "${HOST_ROOT}/workspace/copilot"
if GITHUB_PATH="" check_guest_lookup /workspace /missing :/opt/copilot-cache/bin /workspace/copilot; then
  pass "guest lookup resolves an empty PATH entry from the working directory"
else
  fail "guest lookup missed an empty PATH entry"
fi
if GITHUB_PATH="" check_guest_lookup /workspace /missing .npm-global/bin:/opt/copilot-cache/bin /workspace/.npm-global/bin/copilot; then
  pass "guest lookup resolves a relative host PATH entry"
else
  fail "guest lookup missed a relative host PATH entry"
fi
if GITHUB_PATH="" check_guest_lookup /workspace /missing /missing: /workspace/copilot; then
  pass "guest lookup preserves a trailing empty PATH entry"
else
  fail "guest lookup missed a trailing empty PATH entry"
fi
cp "${HOST_ROOT}/opt/npm/lib/copilot" "${HOST_ROOT}/copilot"
if GITHUB_PATH="" check_guest_lookup /not-found /missing :/opt/copilot-cache/bin /copilot; then
  pass "guest lookup uses the root fallback when the working directory is missing"
else
  fail "guest lookup missed the root working-directory fallback"
fi

rm -f "${HOST_ROOT}/usr/local/bin/copilot"
ln -s /opt/npm/lib/copilot "${HOST_ROOT}/usr/local/bin/copilot"
(
  . "${FIXTURE_ENTRYPOINT}"
  AWF_ENSURE_USR_LOCAL_BIN=copilot
  ensure_usr_local_bin_shims >/dev/null
)
if [ "$(readlink "${HOST_ROOT}/usr/local/bin/copilot")" = /opt/npm/lib/copilot ]; then
  pass "valid absolute guest symlinks are preserved"
else
  fail "valid absolute guest symlink was replaced"
fi
rm "${HOST_ROOT}/usr/local/bin/copilot"
ln -s /missing/pruned "${HOST_ROOT}/usr/local/bin/copilot"
(
  . "${FIXTURE_ENTRYPOINT}"
  AWF_HOST_PATH=/opt/copilot-cache/bin
  NPM_CONFIG_PREFIX=/missing
  export NPM_CONFIG_PREFIX
  AWF_ENSURE_USR_LOCAL_BIN=copilot
  ensure_usr_local_bin_shims >/dev/null
)
if [ "$(readlink "${HOST_ROOT}/usr/local/bin/copilot")" = /opt/copilot-cache/bin/copilot ]; then
  pass "dangling guest symlinks are replaced"
else
  fail "dangling guest symlink was not replaced"
fi
if [ ! -e "${HOST_ROOT}/missing/bin" ]; then
  pass "guest lookup does not create npm directories"
else
  fail "guest lookup created an npm directory"
fi
(
  . "${FIXTURE_ENTRYPOINT}"
  # shellcheck disable=SC2317
  chroot_path_exists() { return 1; }
  AWF_ENSURE_USR_LOCAL_BIN=copilot
  ensure_usr_local_bin_shims >/dev/null
)
if [ "$(readlink "${HOST_ROOT}/usr/local/bin/copilot")" = /opt/copilot-cache/bin/copilot ]; then
  pass "failed guest existence checks leave existing entries untouched"
else
  fail "failed guest existence check changed an existing entry"
fi
rm -f "${HOST_ROOT}/copilot" "${HOST_ROOT}/workspace/copilot"

# 4. An existing /usr/local/bin entry is left untouched
rm -f "${HOST_ROOT}/usr/local/bin/copilot"
printf '#!/bin/sh\necho real\n' > "${HOST_ROOT}/usr/local/bin/copilot"
chmod +x "${HOST_ROOT}/usr/local/bin/copilot"
(
  set -e
  # shellcheck disable=SC1090
  . "${FIXTURE_ENTRYPOINT}"
  GITHUB_PATH="${GITHUB_PATH_FILE}"
  AWF_HOST_PATH=""
  AWF_ENSURE_USR_LOCAL_BIN="copilot"
  ensure_usr_local_bin_shims
) > /dev/null
if [ ! -L "${HOST_ROOT}/usr/local/bin/copilot" ] && \
   grep -q "echo real" "${HOST_ROOT}/usr/local/bin/copilot"; then
  pass "ensure_usr_local_bin_shims() leaves an existing /usr/local/bin entry untouched"
else
  fail "ensure_usr_local_bin_shims() overwrote an existing /usr/local/bin entry"
fi

# 5. Unsafe names are rejected by the name validator itself, without creating
#    anything. The names include path separators, which a validator that only
#    checks the first character would accept and let escape /usr/local/bin.
rm -f "${HOST_ROOT}/usr/local/bin/copilot"
unsafe_all_rejected=1
for unsafe_name in "../evil" "copilot/../evil" "sub/evil" "copilot;evil"; do
  tree_before="$(find "${HOST_ROOT}/usr/local" | sort)"
  UNSAFE_OUTPUT="$(
    # shellcheck disable=SC1090
    . "${FIXTURE_ENTRYPOINT}"
    GITHUB_PATH="${GITHUB_PATH_FILE}"
    AWF_HOST_PATH=""
    AWF_ENSURE_USR_LOCAL_BIN="${unsafe_name}"
    ensure_usr_local_bin_shims
  )"
  tree_after="$(find "${HOST_ROOT}/usr/local" | sort)"
  if ! printf '%s' "${UNSAFE_OUTPUT}" | grep -qF "Ignoring invalid AWF_ENSURE_USR_LOCAL_BIN entry: ${unsafe_name}" || \
     [ "${tree_before}" != "${tree_after}" ]; then
    unsafe_all_rejected=0
    fail "ensure_usr_local_bin_shims() did not reject unsafe binary name '${unsafe_name}'"
  fi
done
if [ "${unsafe_all_rejected}" = "1" ]; then
  pass "ensure_usr_local_bin_shims() rejects unsafe binary names, including path separators"
fi

# 6. No-op when AWF_ENSURE_USR_LOCAL_BIN is unset
(
  set -e
  # shellcheck disable=SC1090
  . "${FIXTURE_ENTRYPOINT}"
  GITHUB_PATH="${GITHUB_PATH_FILE}"
  AWF_HOST_PATH=""
  unset AWF_ENSURE_USR_LOCAL_BIN
  ensure_usr_local_bin_shims
) > /dev/null
if [ ! -e "${HOST_ROOT}/usr/local/bin/copilot" ]; then
  pass "ensure_usr_local_bin_shims() is a no-op when AWF_ENSURE_USR_LOCAL_BIN is unset"
else
  fail "ensure_usr_local_bin_shims() created a shim without AWF_ENSURE_USR_LOCAL_BIN"
fi

# 7. The overlay farm mirrors hidden entries as well (a plain * glob would drop
#    them, silently removing them from /usr/local/bin once the overlay mounts)
rm -f "${HOST_ROOT}/usr/local/bin/copilot"
printf '#!/bin/sh\necho plain\n' > "${HOST_ROOT}/usr/local/bin/plain-tool"
printf '#!/bin/sh\necho hidden\n' > "${HOST_ROOT}/usr/local/bin/.hidden-tool"
FARM_DIR="/tmp/awf-usr-local-bin-farm"
ORIG_DIR="/tmp/awf-usr-local-bin-orig"
mkdir -p "${HOST_ROOT}${FARM_DIR}" "${HOST_ROOT}${ORIG_DIR}"
(
  set -e
  # shellcheck disable=SC1090
  . "${FIXTURE_ENTRYPOINT}"
  USR_LOCAL_BIN_OVERLAY_DIR="${FARM_DIR}"
  USR_LOCAL_BIN_ORIG_DIR="${ORIG_DIR}"
  populate_usr_local_bin_farm
) > /dev/null
if [ "$(readlink "${HOST_ROOT}${FARM_DIR}/plain-tool")" = "${ORIG_DIR}/plain-tool" ] && \
   [ "$(readlink "${HOST_ROOT}${FARM_DIR}/.hidden-tool")" = "${ORIG_DIR}/.hidden-tool" ]; then
  pass "populate_usr_local_bin_farm() mirrors hidden and regular /usr/local/bin entries"
else
  fail "populate_usr_local_bin_farm() dropped a hidden /usr/local/bin entry"
fi

# 8. The overlay teardown removes the staged symlinks and both staging dirs
(
  # shellcheck disable=SC1090
  . "${FIXTURE_ENTRYPOINT}"
  USR_LOCAL_BIN_OVERLAY_DIR="${FARM_DIR}"
  USR_LOCAL_BIN_ORIG_DIR="${ORIG_DIR}"
  USR_LOCAL_BIN_OVERLAY_READY=1
  USR_LOCAL_BIN_OVERLAY_MOUNTED=0
  cleanup_usr_local_bin_overlay
) > /dev/null 2>&1
if [ ! -e "${HOST_ROOT}${FARM_DIR}" ] && [ ! -e "${HOST_ROOT}${ORIG_DIR}" ]; then
  pass "cleanup_usr_local_bin_overlay() removes the staged symlinks and staging directories"
else
  fail "cleanup_usr_local_bin_overlay() left staging directories behind"
fi

# 9. The teardown is a no-op when no overlay was staged
mkdir -p "${HOST_ROOT}${FARM_DIR}"
(
  # shellcheck disable=SC1090
  . "${FIXTURE_ENTRYPOINT}"
  USR_LOCAL_BIN_OVERLAY_DIR="${FARM_DIR}"
  USR_LOCAL_BIN_ORIG_DIR="${ORIG_DIR}"
  USR_LOCAL_BIN_OVERLAY_READY=0
  cleanup_usr_local_bin_overlay
) > /dev/null 2>&1
if [ -d "${HOST_ROOT}${FARM_DIR}" ]; then
  pass "cleanup_usr_local_bin_overlay() is a no-op when no overlay was staged"
else
  fail "cleanup_usr_local_bin_overlay() ran without a staged overlay"
fi

# 10. Force the read-only fallback and inspect the activated view, not just
#     the staging directory. Only the direct Copilot install should fail.
BIN="${HOST_ROOT}/usr/local/bin"
mkdir -p "${HOST_ROOT}/usr/bin"
printf 'fixture env\n' > "${HOST_ROOT}/usr/bin/env"
ln -s /usr/bin/env "${BIN}/runner-env"
ln -s "${CACHE_BIN}/copilot" "${BIN}/cache-link"
ln -s plain-tool "${BIN}/relative-tool"
ln -s /missing/pruned "${BIN}/copilot"
(
  # shellcheck disable=SC1090
  . "${FIXTURE_ENTRYPOINT}"
  # The sourced shim helpers call these mocks indirectly.
  # shellcheck disable=SC2317
  ln() {
    [ "${*: -1}" != "${BIN}/copilot" ] || return 1
    command ln "$@"
  }
  # shellcheck disable=SC2317
  mount() {
    [ "$1" = "--bind" ] || return 0
    if [ "$3" = "${BIN}" ]; then
      mv "${BIN}" "${TMPDIR_TEST}/original-bin"
    fi
    cp -a "$2/." "$3"
  }
  # shellcheck disable=SC2317
  umount() { :; }
  GITHUB_PATH="${GITHUB_PATH_FILE}" AWF_HOST_PATH="" AWF_ENSURE_USR_LOCAL_BIN="copilot" ensure_usr_local_bin_shims
) > /dev/null
if [ "$(readlink "${BIN}/runner-env")" = /usr/bin/env ] && \
   grep -qx 'fixture env' "${HOST_ROOT}$(readlink "${BIN}/runner-env")" && \
   [ "$(readlink "${BIN}/cache-link")" = "${CACHE_BIN}/copilot" ] && \
   [ "$(readlink "${BIN}/copilot")" = "${CACHE_BIN}/copilot" ] && \
   [ "$(readlink "${BIN}/relative-tool")" = plain-tool ] && \
   grep -q 'echo plain' "${HOST_ROOT}$(readlink "${BIN}/plain-tool")"; then
  pass "activated overlay preserves absolute and relative links alongside the Copilot shim"
else
  fail "activated overlay lost an existing link or the Copilot shim"
fi

echo ""
echo "Results: ${PASS} passed, ${FAIL} failed"
[ "${FAIL}" -eq 0 ]
