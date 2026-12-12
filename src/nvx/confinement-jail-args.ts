import * as path from 'path';
import type {
  NvxLaunchConfinementPolicy,
} from './confinement-launch-command';
import type { NvxConfinementPathPolicy } from './confinement-path-policy';
import { NVX_GUEST_ARTIFACT_ROOT, NVX_GUEST_RUN_ROOT } from './run-layout';

export const NVX_JAILED_DISTRO = '/run/awf-images/distro.erofs';
export const NVX_JAILED_SCRATCH = '/run/awf-images/scratch.ext4';

const CALLER_MOUNT_CAPABILITIES = '00000000000000c0';
const NO_CAPABILITIES = '0000000000000000';
type NvxCapabilitySet = typeof CALLER_MOUNT_CAPABILITIES | typeof NO_CAPABILITIES;

const SECCOMP_EXEC_PYTHON = [
  'import ctypes, os, sys',
  // Bubblewrap may canonicalize /proc/self/fd before binding. Check both
  // pinned mounts against the original descriptors before NVX opens them.
  `os.path.samefile(6, "${NVX_JAILED_DISTRO}") or sys.exit("distro mount mismatch")`,
  `os.path.samefile(7, "${NVX_JAILED_SCRATCH}") or sys.exit("scratch mount mismatch")`,
  'os.close(6); os.close(7)',
  '[(os.fstat(fd), os.set_inheritable(fd, True)) for fd in (8, 9)]',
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
  readonly nvxArguments: readonly string[];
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
    '--as-pid-1',
    '--unshare-uts',
    '--hostname', 'awf-nvx',
    '--dir', '/etc',
    '--dir', '/opt',
    // Implicit bind parents are root-only; NVX runs after the UID drop.
    '--dir', NVX_GUEST_ARTIFACT_ROOT,
    '--dir', `${NVX_GUEST_ARTIFACT_ROOT}/bin`,
    '--dir', `${NVX_GUEST_ARTIFACT_ROOT}/guest`,
    '--dir', '/run',
    '--dir', '/run/awf-images',
    '--ro-bind', '/proc/self/fd/6', NVX_JAILED_DISTRO,
    '--bind', '/proc/self/fd/7', NVX_JAILED_SCRATCH,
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
    // Present the flat verified snapshot as a release root for `nvx --root`.
    '--ro-bind', path.join(nvxRoot, 'nvx'), `${NVX_GUEST_ARTIFACT_ROOT}/bin/nvx`,
    '--ro-bind', path.join(nvxRoot, 'openvmm'), `${NVX_GUEST_ARTIFACT_ROOT}/bin/openvmm`,
    '--ro-bind', path.join(nvxRoot, 'vmlinux'), `${NVX_GUEST_ARTIFACT_ROOT}/guest/vmlinux`,
    '--ro-bind', path.join(nvxRoot, 'initramfs.cpio.gz'), `${NVX_GUEST_ARTIFACT_ROOT}/guest/initramfs.cpio.gz`,
    '--bind', runDirectory, NVX_GUEST_RUN_ROOT,
    '--chdir', NVX_GUEST_ARTIFACT_ROOT,
    '--clearenv',
    '--setenv', 'TERM', 'dumb',
    '--setenv', 'HOME', '/nonexistent',
    '--setenv', 'TMPDIR', NVX_GUEST_RUN_ROOT,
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
    `${NVX_GUEST_ARTIFACT_ROOT}/bin/nvx`,
    ...options.nvxArguments,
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
