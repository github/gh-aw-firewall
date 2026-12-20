#!/bin/bash
set -e

AGENT_DIR="$(cd -- "$(dirname -- "$0")/../containers/agent" && pwd)"
ENTRYPOINT="${AGENT_DIR}/entrypoint.sh"
ENTRYPOINT_SOURCES=("${ENTRYPOINT}" "${AGENT_DIR}"/lib/*.sh)

if [ ! -f "${ENTRYPOINT}" ]; then
  echo "❌ Cannot find entrypoint.sh at ${ENTRYPOINT}"
  exit 1
fi

PASS=0
FAIL=0

pass() { echo "✓ $1"; PASS=$((PASS + 1)); }
fail() { echo "❌ FAIL: $1"; FAIL=$((FAIL + 1)); }

write_entrypoint_fixture() {
  local fixture_entrypoint="$1"
  # Concatenate definitions only: translated fixtures need neither imports nor main.
  {
    printf 'set -e\n'
    cat "${AGENT_DIR}"/lib/*.sh
  } | sed 's#/host#${AWF_TEST_HOST_ROOT}#g; s#/opt/awf/trust#${AWF_TEST_TRUST_POLICY}#g' > "${fixture_entrypoint}"
}

required_functions=(
  configure_output_routing
  run_command_with_stdout
  print_banner
  setup_user_identity
  configure_dns
  configure_ssl_certs
  wait_for_iptables
  check_service_health
  copy_claude_key_helper
  configure_claude_api_key
  configure_jvm_proxy
  warn_codex_auto_model
  log_environment_details
  determine_capabilities_to_drop
  unset_sensitive_tokens
  run_agent_with_token_protection
  log_execution_context
  mount_host_procfs
  mount_host_cgroupfs
  copy_preload_libs
  copy_browser_libs
  copy_agent_helper_scripts
  copy_dind_runner_binary
  resolve_chroot_binary_path
  prepare_usr_local_bin_overlay
  populate_usr_local_bin_farm
  cleanup_usr_local_bin_overlay
  ensure_usr_local_bin_shims
  copy_awf_ca_cert
  copy_system_ca_bundle
  check_chroot_prereqs
  setup_chroot_etc
  build_path_script
  check_runtime_ipc_paths
  check_host_runtime_ipc
  prepare_chroot_filesystem
  run_chroot_command
  run_non_chroot_command
  relax_gh_aw_shared_permissions
  relax_gh_aw_handoff_dir
  main
)

for fn in "${required_functions[@]}"; do
  if bash -c 'source "$1"; declare -F "$2" >/dev/null' _ "${ENTRYPOINT}" "${fn}"; then
    pass "${fn}() is defined"
  else
    fail "${fn}() is not defined"
  fi
done

for source_file in "${ENTRYPOINT_SOURCES[@]}"; do
  if bash -n "${source_file}"; then
    pass "${source_file##*/} passes bash syntax check"
  else
    fail "${source_file##*/} failed bash syntax check"
  fi
done

MAIN_BLOCK="$(awk '
  /^main\(\) \{/ { in_main=1; next }
  in_main && /^}/ { in_main=0; exit }
  in_main { print }
' "${ENTRYPOINT}")"

required_calls=(
  'configure_output_routing'
  'print_banner'
  'setup_user_identity'
  'configure_dns'
  'configure_ssl_certs'
  'wait_for_iptables'
  'check_service_health'
  'copy_claude_key_helper'
  'configure_claude_api_key'
  'configure_jvm_proxy'
  'warn_codex_auto_model'
  'log_environment_details'
  'determine_capabilities_to_drop'
  'log_execution_context "$@"'
)

last_line=0
for call in "${required_calls[@]}"; do
  line_number="$(printf '%s\n' "${MAIN_BLOCK}" | grep -n -F "${call}" | cut -d: -f1 | head -1)"
  if [ -z "${line_number}" ]; then
    fail "main() does not call ${call}"
    continue
  fi
  if [ "${line_number}" -le "${last_line}" ]; then
    fail "main() calls ${call} out of order"
    continue
  fi
  last_line="${line_number}"
  pass "main() calls ${call} in order"
done

if printf '%s\n' "${MAIN_BLOCK}" | grep -Fq 'run_chroot_command "$@"' && \
   printf '%s\n' "${MAIN_BLOCK}" | grep -Fq 'run_non_chroot_command "$@"'; then
  pass "main() dispatches to chroot and non-chroot execution helpers"
else
  fail "main() is missing chroot/non-chroot dispatch"
fi

execution_block() {
  awk -v name="$1" '
    $1 == name "()" && $2 == "{" { in_fn=1; next }
    in_fn && /^}[[:space:]]*$/ { exit }
    in_fn { print }
  ' "${AGENT_DIR}/lib/execution.sh"
}

CHROOT_BLOCK="$(execution_block run_chroot_command)"

COPY_SYSTEM_CA_BUNDLE_BLOCK="$(awk '
  /^[[:space:]]*copy_system_ca_bundle\(\)[[:space:]]*\{[[:space:]]*$/ { in_fn=1; next }
  in_fn && /^}[[:space:]]*$/ { in_fn=0; exit }
  in_fn { print }
' "${AGENT_DIR}/lib/chroot-staging.sh")"

check_helper_order() {
  local caller="$1" block="$2" helper helper_line last_helper_line=0
  shift 2
  for helper in "$@"; do
    helper_line="$(printf '%s\n' "${block}" | grep -n -E "^[[:space:]]*${helper}([[:space:]]|$)" | cut -d: -f1 | head -1)"
    if [ -z "${helper_line}" ]; then
      fail "${caller}() does not call ${helper}"
      continue
    fi
    if [ "${helper_line}" -le "${last_helper_line}" ]; then
      fail "${caller}() calls ${helper} out of order"
      continue
    fi
    last_helper_line="${helper_line}"
    pass "${caller}() calls ${helper} in order"
  done
}

chroot_filesystem_helpers=(
  'mount_host_procfs'
  'mount_host_cgroupfs'
  'check_chroot_prereqs'
  'copy_preload_libs'
  'copy_browser_libs'
  'copy_agent_helper_scripts'
  'copy_dind_runner_binary'
  'ensure_usr_local_bin_shims'
  'copy_awf_ca_cert'
)
check_helper_order prepare_chroot_filesystem "$(execution_block prepare_chroot_filesystem)" "${chroot_filesystem_helpers[@]}"

chroot_helpers=(
  'prepare_chroot_filesystem'
  'copy_system_ca_bundle'
  'setup_chroot_etc'
  'build_path_script'
  'check_host_runtime_ipc'
  'run_command_with_stdout'
)
check_helper_order run_chroot_command "${CHROOT_BLOCK}" "${chroot_helpers[@]}"

run_mount_host_cgroupfs_fixture() {
  # mode: ro-ok | ro-fail-umount-ok | ro-fail-umount-fail
  local mode="$1" tmp_dir result=0
  tmp_dir="$(mktemp -d)"
  local host_root="${tmp_dir}/host-root"
  local fixture_entrypoint="${tmp_dir}/entrypoint-fixture.sh"
  mkdir -p "${host_root}"
  write_entrypoint_fixture "${fixture_entrypoint}"

  (
    set -e
    # shellcheck disable=SC1090
    . "${fixture_entrypoint}"
    AWF_TEST_HOST_ROOT="${host_root}"
    # Record every mount/umount call; fail the operations the mode says must fail.
    mount() {
      printf 'mount %s\n' "$*" >> "${tmp_dir}/calls"
      case "$*" in
        *remount,ro,bind*) [ "${mode}" = "ro-ok" ] ;;
        *) return 0 ;;
      esac
    }
    umount() {
      printf 'umount %s\n' "$*" >> "${tmp_dir}/calls"
      [ "${mode}" != "ro-fail-umount-fail" ]
    }
    mount_host_cgroupfs
  ) > "${tmp_dir}/output" 2>&1 || result=$?

  local assertion_result=0
  (
    case "${mode}" in
      ro-ok)
        [ "${result}" -eq 0 ] || return 1
        grep -qx "mount -o remount,ro,bind ${host_root}/sys/fs/cgroup" "${tmp_dir}/calls" || return 1
        ! grep -q '^umount ' "${tmp_dir}/calls" || return 1
        grep -q 'Bind-mounted container cgroup subtree' "${tmp_dir}/output" || return 1
        ;;
      ro-fail-umount-ok)
        [ "${result}" -eq 0 ] || return 1
        grep -qx "umount ${host_root}/sys/fs/cgroup" "${tmp_dir}/calls" || return 1
        grep -q 'will not be visible inside the sandbox' "${tmp_dir}/output" || return 1
        ;;
      ro-fail-umount-fail)
        # Must refuse to continue: a writable cgroup mount may not be left in place.
        [ "${result}" -eq 1 ] || return 1
        grep -q 'refusing to start sandbox command' "${tmp_dir}/output" || return 1
        ;;
    esac
  ) || assertion_result=$?
  rm -rf "${tmp_dir}"
  return "${assertion_result}"
}

for mode in ro-ok ro-fail-umount-ok ro-fail-umount-fail; do
  if run_mount_host_cgroupfs_fixture "${mode}"; then
    pass "mount_host_cgroupfs() handles read-only remount outcome (${mode})"
  else
    fail "mount_host_cgroupfs() mishandles read-only remount outcome (${mode})"
  fi
done

if printf '%s\n' "${COPY_SYSTEM_CA_BUNDLE_BLOCK}" | grep -Fq 'sh /opt/awf/trust/filter-ca-store.sh'; then
  pass "copy_system_ca_bundle() filters host trust before exposing it"
else
  fail "copy_system_ca_bundle() does not filter host trust"
fi

if printf '%s\n' "${COPY_SYSTEM_CA_BUNDLE_BLOCK}" | grep -Fq 'inputs+=(' && \
   printf '%s\n' "${COPY_SYSTEM_CA_BUNDLE_BLOCK}" | grep -Fq '"/host${AWF_CA_CHROOT}"'; then
  pass "copy_system_ca_bundle() preserves staged AWF trust through the shared filter"
else
  fail "copy_system_ca_bundle() does not preserve staged AWF trust"
fi

if printf '%s\n' "${COPY_SYSTEM_CA_BUNDLE_BLOCK}" | grep -Fq '/host/etc/pki/ca-trust/extracted/pem' && \
   printf '%s\n' "${COPY_SYSTEM_CA_BUNDLE_BLOCK}" | grep -Fq 'mount -o remount,ro,bind'; then
  pass "copy_system_ca_bundle() overlays RHEL and hashed CA directories read-only"
else
  fail "copy_system_ca_bundle() does not protect mounted trust directories"
fi

run_copy_system_ca_bundle_fixture() {
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  local host_root="${tmp_dir}/host-root"
  local fixture_entrypoint="${tmp_dir}/entrypoint-fixture.sh"
  local vendor java_store java_link
  mkdir -p "${host_root}/etc/pki/tls/certs" "${host_root}/etc/ssl/certs" \
    "${host_root}/etc/pki/ca-trust/extracted/pem"
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=private-fixture \
    -keyout "${tmp_dir}/fixture.key" -out "${host_root}/etc/pki/tls/certs/ca-bundle.crt" >/dev/null 2>&1
  cp "${host_root}/etc/pki/tls/certs/ca-bundle.crt" "${tmp_dir}/original.crt"
  ln -s ../../pki/tls/certs/ca-bundle.crt "${host_root}/etc/ssl/certs/ca-certificates.crt"
  for vendor in "$@"; do
    java_store="${host_root}/etc/ssl/certs/${vendor}/cacerts"
    java_link="${host_root}/usr/lib/jvm/${vendor}/lib/security/cacerts"
    mkdir -p "$(dirname "${java_store}")" "$(dirname "${java_link}")"
    printf 'fixture-%s-keystore' "${vendor}" > "${java_store}"
    ln -s "/etc/ssl/certs/${vendor}/cacerts" "${java_link}"
  done
  cp "${host_root}/etc/pki/tls/certs/ca-bundle.crt" \
    "${host_root}/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem"
  printf 'email-only-anchor\n' > "${host_root}/etc/pki/ca-trust/extracted/pem/email-ca-bundle.pem"
  printf 'code-signing-only-anchor\n' > "${host_root}/etc/pki/ca-trust/extracted/pem/objsign-ca-bundle.pem"

  write_entrypoint_fixture "${fixture_entrypoint}"

  local result
  (
    set -e
    # shellcheck disable=SC1090
    . "${fixture_entrypoint}"

    AWF_SSL_BUMP_ENABLED="false"
    AWF_CA_CHROOT=""
    AWF_TEST_HOST_ROOT="${host_root}"
    AWF_TEST_TRUST_POLICY="$(cd "$(dirname "${ENTRYPOINT}")/../trust" && pwd)"
    # macOS cannot perform Linux bind mounts. Record mount intent while the
    # real shared filter processes the fixture store.
    mount() { printf '%s\n' "$*" >> "${tmp_dir}/mounts"; }

    unset SSL_CERT_FILE NODE_EXTRA_CA_CERTS REQUESTS_CA_BUNDLE CURL_CA_BUNDLE GIT_SSL_CAINFO SYSTEM_CA_CHROOT
    copy_system_ca_bundle
    [ "${SSL_CERT_FILE}" = "/run/awf-lib/trust/ca-certificates.crt" ] || exit 1
    [ -r "${AWF_TEST_HOST_ROOT}${SSL_CERT_FILE}" ] || exit 1
    [ "${NODE_EXTRA_CA_CERTS}" = "${SSL_CERT_FILE}" ] || exit 1
    for vendor in "$@"; do
      java_store="${host_root}/etc/ssl/certs/${vendor}/cacerts"
      java_link="${host_root}/usr/lib/jvm/${vendor}/lib/security/cacerts"
      [ "$(readlink "${java_link}")" = "/etc/ssl/certs/${vendor}/cacerts" ] || exit 1
      cmp "${java_store}" "${host_root}/run/awf-lib/trust/certs/${vendor}/cacerts" || exit 1
      [ "$(cat "${java_store}")" = "fixture-${vendor}-keystore" ] || exit 1
    done
    ! grep -q 'email-only-anchor\|code-signing-only-anchor' \
      "${host_root}/run/awf-lib/trust/ca-certificates.crt" || exit 1

    cmp "${host_root}/etc/pki/tls/certs/ca-bundle.crt" "${tmp_dir}/original.crt" || exit 1
    grep -q 'remount,ro,bind' "${tmp_dir}/mounts" || exit 1
    grep -q '/etc/pki/tls/certs' "${tmp_dir}/mounts" || exit 1
    grep -q '/etc/pki/ca-trust/extracted/pem' "${tmp_dir}/mounts" || exit 1
    [ "${SSL_CERT_DIR}" = "/run/awf-lib/trust/certs" ] || exit 1
    case "${NODE_OPTIONS}" in *--require=/run/awf-lib/trust/node-trust.cjs*) ;; *) exit 1 ;; esac
  )
  result=$?
  chmod -R u+w "${tmp_dir}"
  rm -rf "${tmp_dir}"
  return "${result}"
}

if run_copy_system_ca_bundle_fixture; then
  pass "copy_system_ca_bundle() stages filtered RHEL/symlink trust without changing host inputs"
else
  fail "copy_system_ca_bundle() does not safely stage RHEL bundle fixtures"
fi

for vendors in java adoptium "java adoptium"; do
  read -r -a java_vendors <<< "${vendors}"
  if run_copy_system_ca_bundle_fixture "${java_vendors[@]}"; then
    pass "copy_system_ca_bundle() preserves Java stores (${vendors}) without changing host inputs"
  else
    fail "copy_system_ca_bundle() does not preserve Java stores (${vendors})"
  fi
done

run_extra_ca_fixture() {
  local mode="$1" tmp_dir result=0 status=0 extra extra_file="" workdir="/" awf_ca="" ssl_bump="false"
  tmp_dir="$(mktemp -d)"
  local host_root="${tmp_dir}/host-root"
  local trust_policy
  trust_policy="$(cd "$(dirname "${ENTRYPOINT}")/../trust" && pwd)"
  mkdir -p "${host_root}/etc/ssl/certs"
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=system-fixture \
    -keyout "${tmp_dir}/system.key" -out "${tmp_dir}/system.pem" >/dev/null 2>&1
  cp "${tmp_dir}/system.pem" "${host_root}/etc/ssl/certs/ca-certificates.crt"
  extra="${tmp_dir}/runner-only.pem"
  case "${mode}" in
    raw-only) printf '%s\n' '-----BEGIN CERTIFICATE-----' > "${extra}" ;;
    visible|awf-visible)
      extra="/extra.pem"
      extra_file="${host_root}${extra}"
      openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=extra-fixture \
        -keyout "${tmp_dir}/extra.key" -out "${extra_file}" >/dev/null 2>&1
      if [ "${mode}" = awf-visible ]; then
        awf_ca="${extra}"
        ssl_bump="true"
      fi
      ;;
    relative|relative-parent|relative-fallback)
      workdir="/workspace/project with spaces"
      mkdir -p "${host_root}${workdir}"
      case "${mode}" in
        relative) extra="./extra.pem"; extra_file="${host_root}${workdir}/extra.pem" ;;
        relative-parent) extra="../extra.pem"; extra_file="${host_root}/workspace/extra.pem" ;;
        relative-fallback) extra="./extra.pem"; extra_file="${host_root}/extra.pem"; workdir="/missing" ;;
      esac
      openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=extra-fixture \
        -keyout "${tmp_dir}/extra.key" -out "${extra_file}" >/dev/null 2>&1
      ;;
    relative-escape)
      extra="../runner-only.pem"
      printf '%s\n' '-----BEGIN CERTIFICATE-----' > "${tmp_dir}/runner-only.pem"
      ;;
    awf-missing) awf_ca="/missing-awf-ca.pem" ;;
    awf-unstaged) ssl_bump="true" ;;
    no-store) rm -rf "${host_root}/etc/ssl/certs" ;;
  esac
  write_entrypoint_fixture "${tmp_dir}/entrypoint.sh"
  # A fresh shell preserves the production fail-fast behavior even inside an if.
  AWF_TEST_HOST_ROOT="${host_root}" AWF_TEST_TRUST_POLICY="${trust_policy}" \
    NODE_EXTRA_CA_CERTS="${extra}" SSL_CERT_FILE="${extra}" AWF_CA_CHROOT="${awf_ca}" CHROOT_WORKDIR="${workdir}" \
    AWF_SSL_BUMP_ENABLED="${ssl_bump}" \
    bash -ec '
      . "$1"
      mount() { :; }
      copy_system_ca_bundle
      [ "$NODE_EXTRA_CA_CERTS" = "/run/awf-lib/trust/ca-certificates.crt" ]
      [ "$SSL_CERT_FILE" = "$NODE_EXTRA_CA_CERTS" ]
    ' sh "${tmp_dir}/entrypoint.sh" > "${tmp_dir}/stdout" 2> "${tmp_dir}/stderr" || status=$?
  case "${mode}" in
    awf-missing)
      [ "${status}" -eq 1 ] && grep -Fq "missing CA input: ${host_root}${awf_ca}" "${tmp_dir}/stderr" || result=1 ;;
    awf-unstaged)
      [ "${status}" -eq 1 ] && grep -Fq 'refusing to start ssl-bump without AWF trust' "${tmp_dir}/stderr" || result=1 ;;
    no-store)
      [ "${status}" -eq 1 ] && grep -Fq 'No CA store available' "${tmp_dir}/stderr" || result=1 ;;
    *)
      [ "${status}" -eq 0 ] || result=1
      openssl verify -CAfile "${host_root}/run/awf-lib/trust/ca-certificates.crt" \
        "${tmp_dir}/system.pem" >/dev/null 2>&1 || result=1
      if [ -n "${extra_file}" ]; then
        openssl verify -CAfile "${host_root}/run/awf-lib/trust/ca-certificates.crt" \
          "${extra_file}" >/dev/null 2>&1 || result=1
        ! grep -Fq '[entrypoint][WARN]' "${tmp_dir}/stderr" || result=1
      else
        grep -Fq "[entrypoint][WARN] NODE_EXTRA_CA_CERTS=${extra}" "${tmp_dir}/stderr" || result=1
      fi
      ;;
  esac
  [ "${result}" -eq 0 ] || cat "${tmp_dir}/stderr" >&2
  chmod -R u+w "${tmp_dir}"
  rm -rf "${tmp_dir}"
  return "${result}"
}

for mode in missing raw-only visible relative relative-parent relative-fallback relative-escape awf-visible awf-missing awf-unstaged no-store; do
  if run_extra_ca_fixture "${mode}"; then
    pass "copy_system_ca_bundle() resolves optional and mandatory extra CA inputs (${mode})"
  else
    fail "copy_system_ca_bundle() mishandles extra CA inputs (${mode})"
  fi
done

if grep -Eq '\[ -n "\$\{SYSTEM_CA_CHROOT\}" \]' "${ENTRYPOINT_SOURCES[@]}"; then
  pass "run_chroot_command() cleans up copied system CA bundles"
else
  fail "run_chroot_command() does not clean up copied system CA bundles"
fi

# copy_browser_libs() must stage the Chromium/Playwright runtime libraries
# recorded in the Dockerfile's manifest (containers/agent/Dockerfile:
# /usr/local/share/awf/browser-libs.manifest) under /run/awf-lib/browser-libs
# -- on the container's own writable rootfs, not the /host bind mount -- and
# export their directories via BROWSER_LD_LIBRARY_PATH. This directly
# exercises the staging mechanism that makes the packages installed by
# BROWSER_PKGS visible inside the chroot, where buildSystemMounts() otherwise
# shadows the image's /usr, /lib, etc. with the runner's own.
run_copy_browser_libs_fixture() {
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  local host_root="${tmp_dir}/host-root"
  local fixture_entrypoint="${tmp_dir}/entrypoint-fixture.sh"
  local fake_lib_dir="${tmp_dir}/image-rootfs/usr/lib/x86_64-linux-gnu"
  local fake_lib="${fake_lib_dir}/libnspr4.so.0"
  local manifest="${tmp_dir}/browser-libs.manifest"
  local payload="${tmp_dir}/browser-libs"

  mkdir -p "${host_root}" "${fake_lib_dir}" "${payload}${fake_lib_dir}"
  printf 'incompatible-image-library' > "${fake_lib}"
  printf 'real-libnspr4-bytes' > "${payload}${fake_lib}"
  printf '%s\n' "${fake_lib}" > "${manifest}"

  write_entrypoint_fixture "${fixture_entrypoint}"
  sed -i "s#/usr/local/share/awf/browser-libs.manifest#\${AWF_TEST_MANIFEST}#g" "${fixture_entrypoint}"
  sed -i 's#SOURCE_ROOT="/usr/local/share/awf/browser-libs"#SOURCE_ROOT="${AWF_TEST_PAYLOAD}"#' "${fixture_entrypoint}"

  local result
  (
    set -e
    # shellcheck disable=SC1090
    . "${fixture_entrypoint}"

    AWF_TEST_HOST_ROOT="${host_root}"
    AWF_TEST_MANIFEST="${manifest}"
    AWF_TEST_PAYLOAD="${payload}"
    AWF_TEST_CHROOT_CALLS="${tmp_dir}/chroot-calls"

    chroot() {
      [ "$1" = "${AWF_TEST_HOST_ROOT}" ] && [ "$2" = "/bin/sh" ] || exit 1
      printf 'called\n' >> "${AWF_TEST_CHROOT_CALLS}"
      printf '%s\n' "${AWF_TEST_RUNNER_LIBS}"
    }

    unset BROWSER_LD_LIBRARY_PATH
    AWF_TEST_RUNNER_LIBS=""
    copy_browser_libs

    staged_lib="${host_root}/run/awf-lib/browser-libs${fake_lib}"
    [ -f "${staged_lib}" ] || exit 1
    [ "$(cat "${staged_lib}")" = "real-libnspr4-bytes" ] || exit 1

    [ "${BROWSER_LD_LIBRARY_PATH}" = "/run/awf-lib/browser-libs${fake_lib_dir}" ] || exit 1
    [ "$(wc -l < "${AWF_TEST_CHROOT_CALLS}")" -eq 1 ] || exit 1

    # Simulate buildSystemMounts() shadowing the image's own /usr/lib with the
    # runner's: overwrite the original library path with different content
    # (as if the host's own libnspr4.so.0 had been bind-mounted over it).
    printf 'shadowed-by-host-bind-mount' > "${fake_lib}"

    # The staged copy under /run/awf-lib must be unaffected by the shadowing,
    # proving Chromium resolves the image-provided library via
    # LD_LIBRARY_PATH rather than being silently broken by the chroot bind mount.
    [ "$(cat "${staged_lib}")" = "real-libnspr4-bytes" ] || exit 1

    # An exact-path runner library must not be overridden by the fallback.
    rm -rf "${host_root}/run/awf-lib/browser-libs"
    mkdir -p "${host_root}${fake_lib_dir}"
    printf 'newer-runner-library' > "${host_root}${fake_lib}"
    AWF_TEST_RUNNER_LIBS="path:${fake_lib}"
    copy_browser_libs
    [ -z "${BROWSER_LD_LIBRARY_PATH}" ] || exit 1
    [ ! -e "${staged_lib}" ] || exit 1
    [ "$(cat "${host_root}${fake_lib}")" = "newer-runner-library" ] || exit 1

    # A same-soname runner library under /usr/lib64 must also prevent staging.
    rm -rf "${host_root}/run/awf-lib/browser-libs"
    mkdir -p "${host_root}/usr/lib64"
    printf 'runner-libnspr4-bytes' > "${host_root}/usr/lib64/libnspr4.so.0"
    AWF_TEST_RUNNER_LIBS="name:libnspr4.so.0"
    : > "${AWF_TEST_CHROOT_CALLS}"
    copy_browser_libs
    [ -z "${BROWSER_LD_LIBRARY_PATH}" ] || exit 1
    [ ! -e "${staged_lib}" ] || exit 1
    [ "$(cat "${host_root}/usr/lib64/libnspr4.so.0")" = "runner-libnspr4-bytes" ] || exit 1
    [ "$(wc -l < "${AWF_TEST_CHROOT_CALLS}")" -eq 1 ] || exit 1
  )
  result=$?
  rm -rf "${tmp_dir}"
  return "${result}"
}

if run_copy_browser_libs_fixture; then
  pass "copy_browser_libs() stages manifest libraries under /run/awf-lib and survives /usr shadowing"
else
  fail "copy_browser_libs() does not stage Chromium/Playwright runtime libraries correctly"
fi

if grep -Eq '\[ -n "\$\{BROWSER_LD_LIBRARY_PATH\}" \]' "${ENTRYPOINT_SOURCES[@]}"; then
  pass "run_chroot_command() cleans up staged browser runtime libraries"
else
  fail "run_chroot_command() does not clean up staged browser runtime libraries"
fi

if grep -Fq 'LD_LIBRARY_PATH_CMD' "${ENTRYPOINT_SOURCES[@]}" && \
   grep -Fq 'export LD_LIBRARY_PATH=${BROWSER_LD_LIBRARY_PATH}' "${ENTRYPOINT_SOURCES[@]}"; then
  pass "run_chroot_command() exports LD_LIBRARY_PATH from BROWSER_LD_LIBRARY_PATH before exec"
else
  fail "run_chroot_command() does not export LD_LIBRARY_PATH from BROWSER_LD_LIBRARY_PATH"
fi

run_claude_config_fixture() {
  local mode="$1" chroot_enabled="$2" tmp_dir result=0
  tmp_dir="$(mktemp -d)"
  local home="${tmp_dir}/agent home" host_root="${tmp_dir}/host-root"
  if [ "${chroot_enabled}" = "true" ]; then
    home="/home/agent home"
  fi
  local fake_home="${home}"
  if [ "${chroot_enabled}" = "true" ]; then
    fake_home="${host_root}${home}"
  fi
  mkdir -p "${fake_home}"
  if [ "${mode}" != "fresh" ]; then
    mkdir "${fake_home}/.claude"
    chmod 777 "${fake_home}/.claude"
    case "${mode}" in
      match) printf '%s\n' '{"apiKeyHelper":"helper","other":true}' ;;
      stale|fallback) printf '%s\n' '{"apiKeyHelper":"old","other":true}' ;;
      missing) printf '%s\n' '{"other":true}' ;;
    esac > "${fake_home}/.claude.json"
    cp "${fake_home}/.claude.json" "${fake_home}/.claude/settings.json"
    chmod 666 "${fake_home}/.claude.json" "${fake_home}/.claude/settings.json"
  fi
  write_entrypoint_fixture "${tmp_dir}/entrypoint.sh"
  : > "${tmp_dir}/chown-calls"
  HOME="${home}" AWF_CHROOT_ENABLED="${chroot_enabled}" AWF_TEST_HOST_ROOT="${host_root}" \
    AWF_USER_UID=1111 AWF_USER_GID=2222 AWF_CHROOT_IDENTITY_UID=3333 AWF_CHROOT_IDENTITY_GID=4444 \
    AWF_TEST_CHOWN_CALLS="${tmp_dir}/chown-calls" CLAUDE_CODE_API_KEY_HELPER=helper \
    bash -ec '
      . "$1"
      id() { case "$1" in -u) echo 5555 ;; -g) echo 6666 ;; esac; }
      chown() { printf "%s\n" "$*" >> "${AWF_TEST_CHOWN_CALLS}"; }
      if [ "$3" = fallback ]; then node() { return 1; }; fi
      umask 000
      configure_claude_api_key > /dev/null
      expected_owner=5555:6666
      [ "$4" != true ] || expected_owner=3333:4444
      [ "$(stat -c %a "$2/.claude")" = 700 ]
      grep -Fxq "$expected_owner $2/.claude" "${AWF_TEST_CHOWN_CALLS}"
      for file in "$2/.claude.json" "$2/.claude/settings.json"; do
        [ "$(stat -c %a "$file")" = 600 ]
        grep -Fxq "$expected_owner $file" "${AWF_TEST_CHOWN_CALLS}"
        grep -q "\"apiKeyHelper\":\"helper\"" "$file"
        if [ "$3" != fresh ] && [ "$3" != fallback ]; then
          grep -q "\"other\":true" "$file"
        fi
      done
    ' _ "${tmp_dir}/entrypoint.sh" "${fake_home}" "${mode}" "${chroot_enabled}" || result=$?
  rm -rf "${tmp_dir}"
  return "${result}"
}

for chroot_enabled in false true; do
  for claude_mode in fresh match stale missing fallback; do
    if run_claude_config_fixture "${claude_mode}" "${chroot_enabled}"; then
      pass "configure_claude_api_key() secures ${claude_mode} config (chroot=${chroot_enabled})"
    else
      fail "configure_claude_api_key() failed to secure ${claude_mode} config (chroot=${chroot_enabled})"
    fi
  done
done

run_claude_chroot_helper_fixture() {
  local mode="$1" tmp_dir result=0
  tmp_dir="$(mktemp -d)"
  local host_root="${tmp_dir}/host-root" home="/home/ec2-user"
  local fake_home="${host_root}${home}" helper="${tmp_dir}/get-claude-key.sh"
  mkdir -p "${fake_home}" "${host_root}/run"
  printf '#!/bin/sh\nprintf "fixture-key\\n"\n' > "${helper}"
  chmod 755 "${helper}"
  if [ "${mode}" = "existing" ]; then
    mkdir "${fake_home}/.claude"
    printf '%s\n' '{"apiKeyHelper":"/usr/local/bin/get-claude-key.sh","other":true}' > "${fake_home}/.claude.json"
    cp "${fake_home}/.claude.json" "${fake_home}/.claude/settings.json"
  elif [ "${mode}" = "missing" ]; then
    rm "${helper}"
  elif [ "${mode}" = "unwritable" ]; then
    touch "${host_root}/run/awf-lib"
  fi
  write_entrypoint_fixture "${tmp_dir}/entrypoint.sh"
  HOME="${home}" AWF_CHROOT_ENABLED=true AWF_TEST_HOST_ROOT="${host_root}" \
    AWF_USER_UID=1000 AWF_USER_GID=1000 AWF_CLI_PROXY_URL="" \
    CLAUDE_CODE_API_KEY_HELPER="${helper}" bash -ec '
      . "$1"
      chown() { :; }
      copy_claude_key_helper
      configure_claude_api_key
      copy_agent_helper_scripts
      if [ "$3" = missing ] || [ "$3" = unwritable ]; then
        [ -z "$CHROOT_KEY_HELPER" ]
        [ "$CLAUDE_CODE_API_KEY_HELPER" = "$4" ]
      else
        [ "$CHROOT_KEY_HELPER" = /run/awf-lib/get-claude-key.sh ]
        [ "$CLAUDE_CODE_API_KEY_HELPER" = "$CHROOT_KEY_HELPER" ]
        [ "$("$2/run/awf-lib/get-claude-key.sh")" = fixture-key ]
      fi
      for file in "$2$HOME/.claude.json" "$2$HOME/.claude/settings.json"; do
        AWF_FILE="$file" AWF_EXPECTED="$CLAUDE_CODE_API_KEY_HELPER" AWF_MODE="$3" node -e "
          const c = require(process.env.AWF_FILE);
          if (c.apiKeyHelper !== process.env.AWF_EXPECTED) process.exit(1);
          if (process.env.AWF_MODE === \"existing\" && c.other !== true) process.exit(1);
        "
        [ "$(stat -c %a "$file")" = 600 ]
      done
    ' _ "${tmp_dir}/entrypoint.sh" "${host_root}" "${mode}" "${helper}" > "${tmp_dir}/log" 2>&1 || result=$?
  if [ "${mode}" = "missing" ] || [ "${mode}" = "unwritable" ]; then
    grep -q '\[entrypoint\]\[WARN\] Could not copy Claude Code API key helper' "${tmp_dir}/log" || result=1
  else
    if grep -q '\[entrypoint\]\[WARN\]' "${tmp_dir}/log"; then result=1; fi
  fi
  if [ "${result}" -ne 0 ]; then cat "${tmp_dir}/log"; fi
  rm -rf "${tmp_dir}"
  return "${result}"
}

for claude_helper_mode in fresh existing missing unwritable; do
  if run_claude_chroot_helper_fixture "${claude_helper_mode}"; then
    pass "Claude chroot helper staging and config: ${claude_helper_mode}"
  else
    fail "Claude chroot helper staging and config: ${claude_helper_mode}"
  fi
done

run_configure_jvm_proxy_gradle_fixture() {
  local mode="$1" chroot_enabled="$2" tmp_dir result=0
  tmp_dir="$(mktemp -d)"
  local home="${tmp_dir}/agent home" host_root="${tmp_dir}/host-root"
  if [ "${chroot_enabled}" = "true" ]; then
    home="/home/agent home"
  fi
  local fake_home="${home}"
  if [ "${chroot_enabled}" = "true" ]; then
    fake_home="${host_root}${home}"
  fi
  mkdir -p "${fake_home}"
  if [ "${mode}" != "fresh" ]; then
    mkdir "${fake_home}/.gradle"
    chmod 750 "${fake_home}/.gradle"
  fi
  if [ "${mode}" = "existing-config" ]; then
    printf 'org.gradle.jvmargs=-Xmx2g\n' > "${fake_home}/.gradle/gradle.properties"
    chmod 640 "${fake_home}/.gradle/gradle.properties"
  fi
  write_entrypoint_fixture "${tmp_dir}/entrypoint.sh"
  : > "${tmp_dir}/chown-calls"
  HOME="${home}" AWF_CHROOT_ENABLED="${chroot_enabled}" \
    AWF_TEST_HOST_ROOT="${host_root}" AWF_TEST_CHOWN_CALLS="${tmp_dir}/chown-calls" \
    HTTP_PROXY="http://172.30.0.10:3128" SQUID_PROXY_HOST="172.30.0.10" SQUID_PROXY_PORT="3128" \
    bash -ec '
      . "$1"
      chown() { printf "%s\n" "$*" >> "${AWF_TEST_CHOWN_CALLS}"; }
      configure_jvm_proxy > /dev/null
      gradle_dir="$2/.gradle"
      if [ "$3" = "fresh" ]; then
        grep -Fxq "awfuser:awfuser ${gradle_dir}" "${AWF_TEST_CHOWN_CALLS}"
      else
        ! grep -Fxq "awfuser:awfuser ${gradle_dir}" "${AWF_TEST_CHOWN_CALLS}" || exit 1
        [ "$(LC_ALL=C ls -ld "${gradle_dir}" | cut -c1-10)" = "drwxr-x---" ]
      fi
      if [ "$3" = "existing-config" ]; then
        [ "$(cat "${gradle_dir}/gradle.properties")" = "org.gradle.jvmargs=-Xmx2g" ]
        [ "$(LC_ALL=C ls -l "${gradle_dir}/gradle.properties" | cut -c1-10)" = "-rw-r-----" ]
        ! grep -Fq "${gradle_dir}/gradle.properties" "${AWF_TEST_CHOWN_CALLS}" || exit 1
      else
        grep -Fxq "awfuser:awfuser ${gradle_dir}/gradle.properties" "${AWF_TEST_CHOWN_CALLS}"
        [ "$(wc -l < "${gradle_dir}/gradle.properties")" -eq 4 ]
        grep -Fxq "systemProp.http.proxyHost=172.30.0.10" "${gradle_dir}/gradle.properties"
        grep -Fxq "systemProp.https.proxyPort=3128" "${gradle_dir}/gradle.properties"
      fi
    ' _ "${tmp_dir}/entrypoint.sh" "${fake_home}" "${mode}" || result=$?
  rm -rf "${tmp_dir}"
  return "${result}"
}

for chroot_enabled in false true; do
  for gradle_mode in fresh existing-dir existing-config; do
    if run_configure_jvm_proxy_gradle_fixture "${gradle_mode}" "${chroot_enabled}"; then
      pass "configure_jvm_proxy() owns only new Gradle paths (${gradle_mode}, chroot=${chroot_enabled})"
    else
      fail "configure_jvm_proxy() changes the wrong Gradle paths (${gradle_mode}, chroot=${chroot_enabled})"
    fi
  done
done

# configure_jvm_proxy must not abort the entrypoint (set -e) when $HOME is
# read-only, including when .m2/.gradle already exist but cannot be written.
run_configure_jvm_proxy_readonly_home_fixture() {
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  local fake_home="${tmp_dir}/home"
  mkdir -p "${fake_home}/.m2" "${fake_home}/.gradle"
  chmod 555 "${fake_home}/.m2" "${fake_home}/.gradle" "${fake_home}"

  # Run in a separate bash process: `set -e` is ignored inside a subshell that
  # is part of an `if` condition, which would mask the abort this test guards.
  local result
  env -u JAVA_TOOL_OPTIONS \
    HOME="${fake_home}" \
    AWF_CHROOT_ENABLED="false" \
    HTTP_PROXY="http://172.30.0.10:3128" \
    SQUID_PROXY_HOST="172.30.0.10" \
    SQUID_PROXY_PORT="3128" \
    bash -c '
      set -e
      # The BASH_SOURCE guard keeps main() from running when sourced.
      . "$1"
      configure_jvm_proxy > /dev/null
      [ ! -f "${HOME}/.m2/settings.xml" ]
      [ ! -f "${HOME}/.gradle/gradle.properties" ]
      case "${JAVA_TOOL_OPTIONS}" in
        *-Dhttps.proxyHost=172.30.0.10*) ;;
        *) exit 1 ;;
      esac
    ' _ "${ENTRYPOINT}" 2>/dev/null
  result=$?
  chmod -R u+w "${fake_home}" 2>/dev/null || true
  rm -rf "${tmp_dir}"
  return "${result}"
}

if [ "$(id -u)" -eq 0 ]; then
  pass "configure_jvm_proxy() read-only home check skipped (running as root)"
elif run_configure_jvm_proxy_readonly_home_fixture; then
  pass "configure_jvm_proxy() survives an existing but read-only .m2/.gradle"
else
  fail "configure_jvm_proxy() aborts when .m2/.gradle exist on a read-only home"
fi

run_warn_codex_auto_model_fixture() {
  local output
  output="$(
    env \
      AWF_API_PROXY_IP="172.30.0.30" \
      OPENAI_BASE_URL="http://172.30.0.30:10000" \
      GH_AW_AWF_ENGINE_NAME="codex" \
      GH_AW_MODEL_AGENT_CODEX="auto" \
      bash -c '
        . "$1"
        warn_codex_auto_model
      ' _ "${ENTRYPOINT}" 2>&1
  )"
  case "${output}" in
    *"Codex model 'auto' is not supported with AWF api-proxy/API-key routing."*\
*"Set an explicit Codex model in workflow frontmatter"*)
      ;;
    *)
      return 1
      ;;
  esac

  output="$(
    env \
      AWF_API_PROXY_IP="172.30.0.30" \
      GH_AW_AWF_ENGINE_NAME="codex" \
      GH_AW_MODEL_AGENT_CODEX="gpt-5-codex" \
      bash -c '
        . "$1"
        warn_codex_auto_model
      ' _ "${ENTRYPOINT}" 2>&1
  )"
  [ -z "${output}" ]

  output="$(
    env \
      AWF_API_PROXY_IP="172.30.0.30" \
      GH_AW_AWF_ENGINE_NAME="codex" \
      GH_AW_MODEL_AGENT_CODEX="auto" \
      bash -c '
        . "$1"
        warn_codex_auto_model
      ' _ "${ENTRYPOINT}" 2>&1
  )"
  [ -z "${output}" ]
}

if run_warn_codex_auto_model_fixture; then
  pass "warn_codex_auto_model() warns only for codex model auto under api-proxy"
else
  fail "warn_codex_auto_model() did not warn correctly for codex model auto under api-proxy"
fi

# relax_gh_aw_shared_permissions() must add the group-write bit only to the
# host-shared /tmp/gh-aw handoff root and specific post-agent handoff
# directories (found via /host/tmp/gh-aw in chroot mode, or /tmp/gh-aw directly
# otherwise), so a later host-side step running under a
# different-but-same-group identity (e.g. gh-aw's post-agent
# validateMemoryStep) can still write into directories the agent created,
# without making unrelated payload-bearing files/directories or the tree
# world-writable.
run_relax_gh_aw_shared_permissions_fixture() {
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  local host_root="${tmp_dir}/host-root"
  local fixture_entrypoint="${tmp_dir}/entrypoint-fixture.sh"
  mkdir -p "${host_root}/tmp/gh-aw/memory-validation"
  mkdir -p "${host_root}/tmp/gh-aw/token-audit"
  touch "${host_root}/tmp/gh-aw/token-audit/audit.json"
  chmod 700 "${host_root}/tmp/gh-aw" "${host_root}/tmp/gh-aw/memory-validation"
  chmod 700 "${host_root}/tmp/gh-aw/token-audit"
  chmod 600 "${host_root}/tmp/gh-aw/token-audit/audit.json"

  write_entrypoint_fixture "${fixture_entrypoint}"

  local result
  (
    set -e
    # shellcheck disable=SC1090
    . "${fixture_entrypoint}"

    AWF_TEST_HOST_ROOT="${host_root}"
    relax_gh_aw_shared_permissions

    mode="$(stat -c '%a' "${host_root}/tmp/gh-aw")"
    [ "${mode}" = "770" ]
    mode="$(stat -c '%a' "${host_root}/tmp/gh-aw/memory-validation")"
    [ "${mode}" = "770" ]
    mode="$(stat -c '%a' "${host_root}/tmp/gh-aw/token-audit")"
    [ "${mode}" = "700" ]
    mode="$(stat -c '%a' "${host_root}/tmp/gh-aw/token-audit/audit.json")"
    [ "${mode}" = "600" ]
  )
  result=$?
  rm -rf "${tmp_dir}"
  return "${result}"
}

if run_relax_gh_aw_shared_permissions_fixture; then
  pass "relax_gh_aw_shared_permissions() only relaxes known /tmp/gh-aw handoff directories"
else
  fail "relax_gh_aw_shared_permissions() does not correctly limit /tmp/gh-aw group permission repair"
fi

run_relax_gh_aw_shared_permissions_symlink_fixture() {
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  local host_root="${tmp_dir}/host-root"
  local sensitive_dir="${tmp_dir}/sensitive"
  local fixture_entrypoint="${tmp_dir}/entrypoint-fixture.sh"
  mkdir -p "${host_root}/tmp/gh-aw" "${sensitive_dir}"
  chmod 700 "${host_root}/tmp/gh-aw" "${sensitive_dir}"
  ln -s "${sensitive_dir}" "${host_root}/tmp/gh-aw/memory-validation"

  write_entrypoint_fixture "${fixture_entrypoint}"

  local result
  (
    set -e
    # shellcheck disable=SC1090
    . "${fixture_entrypoint}"

    AWF_TEST_HOST_ROOT="${host_root}"
    relax_gh_aw_shared_permissions

    mode="$(stat -c '%a' "${host_root}/tmp/gh-aw")"
    [ "${mode}" = "770" ]
    mode="$(stat -c '%a' "${sensitive_dir}")"
    [ "${mode}" = "700" ]
  )
  result=$?
  rm -rf "${tmp_dir}"
  return "${result}"
}

if run_relax_gh_aw_shared_permissions_symlink_fixture; then
  pass "relax_gh_aw_shared_permissions() skips symlinked gh-aw handoff paths"
else
  fail "relax_gh_aw_shared_permissions() follows a symlinked gh-aw handoff path"
fi

run_relax_gh_aw_shared_permissions_root_symlink_fixture() {
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  local host_root="${tmp_dir}/host-root"
  local sensitive_dir="${tmp_dir}/sensitive"
  local fixture_entrypoint="${tmp_dir}/entrypoint-fixture.sh"
  mkdir -p "${host_root}/tmp" "${sensitive_dir}/memory-validation"
  chmod 700 "${sensitive_dir}" "${sensitive_dir}/memory-validation"
  ln -s "${sensitive_dir}" "${host_root}/tmp/gh-aw"

  write_entrypoint_fixture "${fixture_entrypoint}"

  local result
  (
    set -e
    # shellcheck disable=SC1090
    . "${fixture_entrypoint}"

    AWF_TEST_HOST_ROOT="${host_root}"
    relax_gh_aw_shared_permissions

    mode="$(stat -c '%a' "${sensitive_dir}")"
    [ "${mode}" = "700" ]
    mode="$(stat -c '%a' "${sensitive_dir}/memory-validation")"
    [ "${mode}" = "700" ]
  )
  result=$?
  rm -rf "${tmp_dir}"
  return "${result}"
}

if run_relax_gh_aw_shared_permissions_root_symlink_fixture; then
  pass "relax_gh_aw_shared_permissions() skips child repairs when the gh-aw root is a symlink"
else
  fail "relax_gh_aw_shared_permissions() follows a symlinked gh-aw root"
fi

# unset_sensitive_tokens() must remove every documented sensitive token from the
# entrypoint environment, so the agent cannot read them from /proc/1/environ, and
# must leave unrelated variables intact. The expected list mirrors
# docs/authentication-architecture.md ("Token unsetting").
run_unset_sensitive_tokens_fixture() {
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  local fixture_entrypoint="${tmp_dir}/entrypoint-fixture.sh"
  local expected_tokens=(
    COPILOT_GITHUB_TOKEN GITHUB_TOKEN GH_TOKEN GITHUB_API_TOKEN GITHUB_PAT
    GH_ACCESS_TOKEN GITHUB_PERSONAL_ACCESS_TOKEN
    OPENAI_API_KEY OPENAI_KEY
    ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_API_KEY CLAUDE_CODE_OAUTH_TOKEN
    CODEX_API_KEY COPILOT_PROVIDER_API_KEY
  )
  write_entrypoint_fixture "${fixture_entrypoint}"

  (
    set -e
    local token
    for token in "${expected_tokens[@]}"; do
      export "${token}=secret-${token}"
    done
    export AWF_TEST_NON_SENSITIVE=keep-me
    # shellcheck disable=SC1090
    . "${fixture_entrypoint}"

    env > "${tmp_dir}/before.env"
    unset_sensitive_tokens 2>/dev/null
    env > "${tmp_dir}/after.env"
  )

  local result=0
  local token
  for token in "${expected_tokens[@]}"; do
    if ! grep -q "^${token}=" "${tmp_dir}/before.env"; then
      echo "   fixture did not export ${token}; cannot validate unsetting" >&2
      result=1
    elif grep -q "^${token}=" "${tmp_dir}/after.env"; then
      echo "   ${token} remains in the environment after unset_sensitive_tokens" >&2
      result=1
    fi
  done
  if ! grep -qx 'AWF_TEST_NON_SENSITIVE=keep-me' "${tmp_dir}/after.env"; then
    echo "   non-sensitive variable was removed by unset_sensitive_tokens" >&2
    result=1
  fi

  rm -rf "${tmp_dir}"
  return "${result}"
}

if run_unset_sensitive_tokens_fixture; then
  pass "unset_sensitive_tokens() removes every documented sensitive token and keeps other variables"
else
  fail "unset_sensitive_tokens() leaves a sensitive token in the environment or removes unrelated variables"
fi

run_agent_with_token_protection_cleanup_fixture() {
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  local host_root="${tmp_dir}/host-root"
  local fixture_entrypoint="${tmp_dir}/entrypoint-fixture.sh"
  mkdir -p "${host_root}/tmp/gh-aw/memory-validation"
  chmod 700 "${host_root}/tmp/gh-aw" "${host_root}/tmp/gh-aw/memory-validation"

  write_entrypoint_fixture "${fixture_entrypoint}"

  set +e
  AWF_TEST_HOST_ROOT="${host_root}" bash -c '
    set -e
    # shellcheck disable=SC1090
    . "$1"
    AWF_TEST_HOST_ROOT="$2"
    run_agent_with_token_protection bash -c "exit 42"
  ' _ "${fixture_entrypoint}" "${host_root}" >/dev/null 2>&1
  local failed_exit=$?
  set -e
  local failed_root_mode
  failed_root_mode="$(stat -c '%a' "${host_root}/tmp/gh-aw")"
  local failed_handoff_mode
  failed_handoff_mode="$(stat -c '%a' "${host_root}/tmp/gh-aw/memory-validation")"

  chmod 700 "${host_root}/tmp/gh-aw" "${host_root}/tmp/gh-aw/memory-validation"
  set +e
  AWF_TEST_HOST_ROOT="${host_root}" bash -c '
    set -e
    # shellcheck disable=SC1090
    . "$1"
    AWF_TEST_HOST_ROOT="$2"
    run_agent_with_token_protection bash -c "touch \"\$1/tmp/gh-aw/agent-ready\"; sleep 30" _ "$2"
  ' _ "${fixture_entrypoint}" "${host_root}" >/dev/null 2>&1 &
  local runner_pid=$!
  for _i in 1 2 3 4 5 6 7 8 9 10; do
    [ -e "${host_root}/tmp/gh-aw/agent-ready" ] && break
    sleep 0.1
  done
  if [ ! -e "${host_root}/tmp/gh-aw/agent-ready" ]; then
    kill -TERM "${runner_pid}" 2>/dev/null || true
    wait "${runner_pid}" 2>/dev/null || true
    set -e
    rm -rf "${tmp_dir}"
    return 1
  fi
  kill -TERM "${runner_pid}" 2>/dev/null || true
  wait "${runner_pid}"
  local signaled_exit=$?
  set -e
  local signaled_root_mode
  signaled_root_mode="$(stat -c '%a' "${host_root}/tmp/gh-aw")"
  local signaled_handoff_mode
  signaled_handoff_mode="$(stat -c '%a' "${host_root}/tmp/gh-aw/memory-validation")"

  rm -rf "${tmp_dir}"
  [ "${failed_exit}" -eq 42 ] &&
    [ "${failed_root_mode}" = "770" ] &&
    [ "${failed_handoff_mode}" = "770" ] &&
    [ "${signaled_exit}" -eq 143 ] &&
    [ "${signaled_root_mode}" = "770" ] &&
    [ "${signaled_handoff_mode}" = "770" ]
}

if run_agent_with_token_protection_cleanup_fixture; then
  pass "run_agent_with_token_protection() repairs gh-aw handoff permissions after failures and signals"
else
  fail "run_agent_with_token_protection() does not repair gh-aw handoff permissions after failures and signals"
fi

run_chroot_requested_gid_fixture() {
  local tmp_dir host_root fixture_entrypoint result=0
  tmp_dir="$(mktemp -d)"
  host_root="${tmp_dir}/host-root"
  fixture_entrypoint="${tmp_dir}/entrypoint-fixture.sh"
  mkdir -p "${host_root}/etc"
  printf '%s\n' 'runner:x:3333:1111:Runner:/home/runner:/bin/bash' > "${host_root}/etc/passwd"
  printf '%s\n' 'old-group:x:1111:' 'requested-group:x:4444:' > "${host_root}/etc/group"
  printf '%s\n' '127.0.0.1 localhost' > "${host_root}/etc/hosts"
  printf '%s\n' 'nameserver 127.0.0.1' > "${host_root}/etc/resolv.conf"
  write_entrypoint_fixture "${fixture_entrypoint}"

  AWF_TEST_HOST_ROOT="${host_root}" AWF_CHROOT_IDENTITY_UID=3333 AWF_CHROOT_IDENTITY_GID=4444 \
    bash -ec '
      . "$1"
      chroot() {
        [ "$2" = getent ] && [ "$3" = passwd ] || return 1
        awk -F: -v uid="$4" '"'"'$3 == uid { print; exit }'"'"' "${AWF_TEST_HOST_ROOT}/etc/passwd"
      }
      setup_chroot_etc
      [ "${CAPSH_IDENTITY_ARGS[0]}" = "--gid=4444" ]
      [ "${CAPSH_IDENTITY_ARGS[1]}" = "--uid=3333" ]
      [ "${#CAPSH_IDENTITY_ARGS[@]}" -eq 2 ]
    ' _ "${fixture_entrypoint}" > "${tmp_dir}/log" 2>&1 || result=$?
  if [ "${result}" -ne 0 ]; then cat "${tmp_dir}/log"; fi
  rm -rf "${tmp_dir}"
  return "${result}"
}

if run_chroot_requested_gid_fixture; then
  pass "setup_chroot_etc() honors the requested GID when the UID already exists"
else
  fail "setup_chroot_etc() ignores the requested GID when the UID already exists"
fi

run_chroot_home_path_fixture() (
  local tmp_dir
  tmp_dir="$(mktemp -d)" || return 1
  trap 'rm -rf "${tmp_dir}"' EXIT
  mkdir -p "${tmp_dir}/host" "${tmp_dir}/original/.cargo/bin" "${tmp_dir}/runner home/.cargo/bin" || return 1
  write_entrypoint_fixture "${tmp_dir}/entrypoint.sh" || return 1

  env -i PATH="${PATH}" AWF_TEST_HOST_ROOT="${tmp_dir}/host" bash -ec '
    . "$1/entrypoint.sh"
    configure_chromium_config() { :; }
    SCRIPT_FILE=/command.sh
    CHROOT_HOME_OVERRIDE="$1/runner home"
    CHROOT_USER_OVERRIDE=runner
    command=(/bin/bash -c '"'"'printf "%s\n" "$HOME" "$USER" "$LOGNAME" "$NPM_CONFIG_PREFIX" "$PATH"'"'"')

    AWF_HOST_PATH=/usr/bin:/bin build_path_script "${command[@]}"
    actual="$(HOME="$1/original" NPM_CONFIG_PREFIX= bash "$AWF_TEST_HOST_ROOT$SCRIPT_FILE")"
    expected="$(printf "%s\n" "$CHROOT_HOME_OVERRIDE" runner runner \
      "$CHROOT_HOME_OVERRIDE/.npm-global" "$CHROOT_HOME_OVERRIDE/.npm-global/bin:$CHROOT_HOME_OVERRIDE/.cargo/bin:/usr/bin:/bin")"
    if [ "$actual" != "$expected" ]; then
      printf "Expected:\n%s\nActual:\n%s\n" "$expected" "$actual" >&2
      exit 1
    fi

    AWF_HOST_PATH= build_path_script "${command[@]}"
    actual="$(HOME="$1/original" NPM_CONFIG_PREFIX="$1/custom-npm" bash "$AWF_TEST_HOST_ROOT$SCRIPT_FILE")"
    expected="$(printf "%s\n" "$CHROOT_HOME_OVERRIDE" runner runner "$1/custom-npm")"
    case "$actual" in
      "$expected"$'"'"'\n'"'"'"$1/custom-npm/bin:$CHROOT_HOME_OVERRIDE/.cargo/bin:"*) ;;
      *) printf "Unexpected default PATH context:\n%s\n" "$actual" >&2; exit 1 ;;
    esac
  ' _ "${tmp_dir}"
)

if run_chroot_home_path_fixture; then
  pass "build_path_script() uses the chroot home for tool paths and preserves an explicit npm prefix"
else
  fail "build_path_script() does not initialize tool paths from the chroot home"
fi

echo ""
echo "Results: ${PASS} passed, ${FAIL} failed"

[ "${FAIL}" -eq 0 ]
