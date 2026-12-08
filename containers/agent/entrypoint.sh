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
if [ "${AWF_CHROOT_ENABLED}" = "true" ]; then
  copy_claude_key_helper
fi
configure_claude_api_key
configure_jvm_proxy
warn_codex_auto_model
log_environment_details
determine_capabilities_to_drop
log_execution_context "$@"
if [ "${AWF_CHROOT_ENABLED}" = "true" ]; then
  run_chroot_command "$@"
else
  run_non_chroot_command "$@"
fi
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
main "$@"
fi
