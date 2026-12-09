import * as path from 'path';
import type {
  NvxLaunchConfinementPolicy,
} from './confinement-launch-command';
import type { NvxConfinementPathPolicy } from './confinement-path-policy';

const CALLER_MOUNT_CAPABILITIES = '00000000000000c0';
const NO_CAPABILITIES = '0000000000000000';
type NvxCapabilitySet = typeof CALLER_MOUNT_CAPABILITIES | typeof NO_CAPABILITIES;

const SECCOMP_EXEC_PYTHON = [
  'import ctypes, os, sys',
  // Bubblewrap preserves unused inherited FDs; Python must not make these
  // checked disk handles close-on-exec before handing them to OpenVMM.
  '[(os.fstat(fd), os.set_inheritable(fd, True)) for fd in (6, 7)]',
  'data = open(sys.argv[1], "rb").read()',
  'data and len(data) % 8 == 0 or sys.exit("invalid seccomp filter")',
  'F = type("F", (ctypes.Structure,), {"_fields_": [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte), ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint)]})',
  'filters = (F * (len(data) // 8)).from_buffer_copy(data)',
  'P = type("P", (ctypes.Structure,), {"_fields_": [("len", ctypes.c_ushort), ("filter", ctypes.POINTER(F))]})',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'program = P(len(filters), filters)',
  'result = libc.prctl(22, 2, ctypes.byref(program), 0, 0)',
  'result == 0 or (_ for _ in ()).throw(OSError(ctypes.get_errno(), "PR_SET_SECCOMP"))',
  'os.execv(sys.argv[2], sys.argv[2:])',
].join('; ');

export interface NvxJailArguments {
  readonly jailArguments: readonly string[];
  readonly allowCallerMount: boolean;
  readonly confinementPolicy: NvxLaunchConfinementPolicy;
}

export function buildNvxJailArguments(options: {
  readonly paths: NvxConfinementPathPolicy;
  readonly identity: { readonly uid: number; readonly gid: number };
  readonly setpriv: string;
  readonly openvmmArguments: readonly string[];
}): NvxJailArguments {
  const { nvxRoot, runDirectory, readOnlyPaths, shareRoots } = options.paths;
  const allowCallerMount = shareRoots.length > 0;
  const capabilities: NvxCapabilitySet = allowCallerMount
    ? CALLER_MOUNT_CAPABILITIES
    : NO_CAPABILITIES;
  const jailArguments: string[] = [
    '--die-with-parent',
    '--new-session',
    '--block-fd', '3',
    '--json-status-fd', '4',
    '--unshare-ipc',
    '--unshare-pid',
    '--unshare-uts',
    '--hostname', 'awf-nvx',
    '--dir', '/etc',
    '--dir', '/opt',
    '--dir', '/run',
    '--perms', '0444',
    '--file', '5', '/run/openvmm-seccomp.bpf',
    '--dir', '/mnt',
    '--dir', '/mnt/awf-nvx-shares',
    '--proc', '/proc',
    '--dev', '/dev',
    '--dev-bind', '/dev/kvm', '/dev/kvm',
    '--tmpfs', '/tmp',
  ];
  for (const systemPath of readOnlyPaths) {
    jailArguments.push('--ro-bind', systemPath, systemPath);
  }
  for (const share of shareRoots) {
    jailArguments.push(
      share.mode === 'ro' ? '--ro-bind' : '--bind',
      share.source,
      share.jailPath,
    );
  }
  jailArguments.push(
    '--ro-bind', path.join(runDirectory, 'resolv.conf'), '/etc/resolv.conf',
    '--ro-bind', nvxRoot, '/opt/awf-nvx',
    '--bind', runDirectory, '/run/awf-nvx',
    '--chdir', '/opt/awf-nvx',
    '--clearenv',
    '--setenv', 'TERM', 'dumb',
    '--setenv', 'HOME', '/nonexistent',
    '--setenv', 'XDG_STATE_HOME', '/run/awf-nvx/state',
    '--setenv', 'PATH', '/usr/sbin:/usr/bin:/sbin:/bin',
    '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'LC_ALL', 'C.UTF-8',
    '--setenv', 'OPENVMM_LOG', 'off',
    options.setpriv,
    `--reuid=${options.identity.uid}`,
    `--regid=${options.identity.gid}`,
    '--clear-groups',
    '--no-new-privs',
    `--inh-caps=${allowCallerMount ? '-all,+setgid,+setuid' : '-all'}`,
    `--bounding-set=${allowCallerMount ? '-all,+setgid,+setuid' : '-all'}`,
    `--ambient-caps=${allowCallerMount ? '-all,+setgid,+setuid' : '-all'}`,
    '--',
    '/usr/bin/python3',
    '-c',
    SECCOMP_EXEC_PYTHON,
    '/run/openvmm-seccomp.bpf',
    '/opt/awf-nvx/openvmm',
    ...options.openvmmArguments,
  );

  return {
    jailArguments,
    allowCallerMount,
    confinementPolicy: {
      supplementaryGroups: [],
      capabilities: {
        inheritable: capabilities,
        permitted: capabilities,
        effective: capabilities,
        bounding: capabilities,
        ambient: capabilities,
      },
      noNewPrivs: 1,
      seccompMode: 2,
    },
  };
}
