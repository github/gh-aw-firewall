export const CONTROL_DIR = '/run/awf-private-host-sockets';

// Reject caller loader/hooks before the first process. The entrypoint's AWF-owned
// one-shot-token preload is trusted startup code and intentionally survives the
// command gate. Like the entrypoint, it must never spoof release or launch user code.
export const BOOTSTRAP_ENV = [
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'GCONV_PATH', 'GLIBC_TUNABLES',
  'BASH_ENV', 'ENV', 'NODE_OPTIONS', 'SHELLOPTS', 'BASHOPTS', 'PS4',
];
