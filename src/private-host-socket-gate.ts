import { BOOTSTRAP_ENV, CONTROL_DIR } from './private-host-socket-gate-constants';

export { BOOTSTRAP_ENV, CONTROL_DIR } from './private-host-socket-gate-constants';

export const BOOTSTRAP_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
export const BOOTSTRAP_TARGETS = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', CONTROL_DIR];
export const ENTRYPOINT_PATH = '/usr/local/bin/entrypoint.sh';
export const CHROOT_GATE_VERSION = 'AWF_PRIVATE_HOST_SOCKET_GATE_V1';
export const ENTRYPOINT = [
  '/bin/bash', '--noprofile', '--norc', '-p', '-c',
  `for ((n=0; n<1200; n++)); do
  if [ -f ${CONTROL_DIR}/allow-setup ]; then
    unset_args=()
    while IFS= read -r -d '' entry; do
      key=\${entry%%=*}
      case "$key" in BASH_FUNC_*%%) unset_args+=(-u "$key");; esac
    done </proc/self/environ || exit 125
    export ${CHROOT_GATE_VERSION}=1
    exec /usr/bin/env "\${unset_args[@]}" ${ENTRYPOINT_PATH} "$@"
  fi
  /bin/sleep 0.1
done
printf '%s\\n' 'Private host socket isolation was not established; agent not started.' >&2
exit 125`,
  'awf-private-host-sockets',
];
export const COMMAND_GATE = [
  '/bin/bash', '--noprofile', '--norc', '-p', '-c',
  `: >${CONTROL_DIR}/probe/ready || exit 125
for ((n=0; n<1200; n++)); do
  if [ -f ${CONTROL_DIR}/allow ]; then exec "$@"; fi
  /bin/sleep 0.1
done
printf '%s\\n' 'Final private host socket isolation was not established; command not started.' >&2
exit 125`,
  'awf-private-host-socket-command',
];

export function wrapPrivateHostSocketCommand(command: string[]): string[] {
  return [...COMMAND_GATE, ...command];
}
