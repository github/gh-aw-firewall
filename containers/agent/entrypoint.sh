#!/bin/bash
set -e

# Resolve modules relative to this script, not the caller's working directory.
AWF_ENTRYPOINT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/identity-dns-ssl.sh
source "${AWF_ENTRYPOINT_DIR}/lib/identity-dns-ssl.sh"
# shellcheck source=lib/agent-config.sh
source "${AWF_ENTRYPOINT_DIR}/lib/agent-config.sh"
# shellcheck source=lib/chroot-mounts.sh
source "${AWF_ENTRYPOINT_DIR}/lib/chroot-mounts.sh"
# shellcheck source=lib/chroot-staging.sh
source "${AWF_ENTRYPOINT_DIR}/lib/chroot-staging.sh"
# shellcheck source=lib/chroot-shims.sh
source "${AWF_ENTRYPOINT_DIR}/lib/chroot-shims.sh"
# shellcheck source=lib/chroot-env.sh
source "${AWF_ENTRYPOINT_DIR}/lib/chroot-env.sh"
# Compatibility marker for CLI image checks: AWF_PRIVATE_HOST_SOCKET_GATE_V1.
# shellcheck source=lib/execution.sh
source "${AWF_ENTRYPOINT_DIR}/lib/execution.sh"

main() {
configure_output_routing
print_banner
setup_user_identity
configure_dns
configure_ssl_certs
wait_for_iptables
check_service_health
configure_claude_api_key
configure_jvm_proxy
warn_codex_auto_model
log_environment_details
determine_capabilities_to_drop
log_execution_context "$@"
if [ -n "${AWF_AGENT_RUNTIME_START_FILE:-}" ] && [ ! -f "$AWF_AGENT_RUNTIME_START_FILE" ]; then
  runtime_dir="$(dirname "$AWF_AGENT_RUNTIME_START_FILE")"
  runtime_started_at_ms="$(date +%s%3N)"
  if mkdir -p "$runtime_dir" &&
    [[ "$runtime_started_at_ms" =~ ^[0-9]+$ ]] &&
    printf '%s\n' "$runtime_started_at_ms" > "$AWF_AGENT_RUNTIME_START_FILE" &&
    chmod 0444 "$AWF_AGENT_RUNTIME_START_FILE" &&
    chmod 0555 "$runtime_dir"; then
    echo "[entrypoint] Agent runtime start recorded for timeout steering"
  else
    echo "[entrypoint][WARN] Could not record agent runtime start for timeout steering"
  fi
fi
if [ "${AWF_CHROOT_ENABLED}" = "true" ]; then
  run_chroot_command "$@"
else
  run_non_chroot_command "$@"
fi
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
main "$@"
fi
