import * as path from 'path';
import type { ProcessEvidence } from './virtiofsd-sandbox-evidence';
import type { VirtiofsdProcessIdentity, VirtiofsdSandboxVerificationOptions } from './virtiofsd-sandbox';

const CGROUP_ROOT = '/sys/fs/cgroup';

/**
 * Options that would let the guest set extended attributes on host files.
 * uid/gid translation does not cover xattrs (e.g. `security.capability`), and
 * upstream documents `--posix-acl` as incompatible with translation, so these
 * must never reach virtiofsd. `-o` (including the attached `-oxattr` form) is the
 * legacy compat option syntax that can also enable xattrs.
 */
const FORBIDDEN_VIRTIOFSD_OPTIONS: ReadonlySet<string> = new Set([
  '--xattr',
  '--xattrmap',
  '--posix-acl',
  '--security-label',
  '-o',
]);

/** Returns the first argument that would enable guest-controlled xattrs, if any. */
export function findForbiddenVirtiofsdOption(args: readonly string[]): string | undefined {
  for (const arg of args) {
    const name = arg.split('=', 1)[0];
    if (FORBIDDEN_VIRTIOFSD_OPTIONS.has(name)) return name;
    // Short options may carry their value attached (e.g. `-oxattr`).
    if (arg.startsWith('-o')) return '-o';
  }
  return undefined;
}

export function assertRootIdentity(evidence: ProcessEvidence, role: string): void {
  if (evidence.uid !== '0\t0\t0\t0' || evidence.gid !== '0\t0\t0\t0') {
    throw new Error(
      `virtiofsd ${role} uid/gid differs from the reviewed namespace-sandbox identity`,
    );
  }
}

export function assertCgroup(actual: string, expectedPath: string, role: string): void {
  const relative = path.relative(CGROUP_ROOT, expectedPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`virtiofsd expected cgroup is outside cgroup v2: ${expectedPath}`);
  }
  const expected = `0::/${relative}`;
  if (actual.split(/\r?\n/).filter(Boolean).length !== 1 || actual !== expected) {
    throw new Error(`virtiofsd ${role} is not in its expected cgroup`);
  }
}

export function assertSameIdentity(
  expected: VirtiofsdProcessIdentity,
  actual: VirtiofsdProcessIdentity,
  role: string,
): void {
  if (
    expected.pid !== actual.pid ||
    expected.startTime !== actual.startTime ||
    expected.executable !== actual.executable
  ) {
    throw new Error(`virtiofsd ${role} process identity changed before sandbox verification`);
  }
}

export function assertExecutable(actual: string, expected: string, role: string): void {
  if (actual !== expected) {
    throw new Error(`virtiofsd ${role} executable differs from the trusted binary`);
  }
}

export function assertLaunchCommand(
  identity: VirtiofsdProcessIdentity,
  options: VirtiofsdSandboxVerificationOptions,
): void {
  assertExecutable(identity.executable, options.expectedExecutable, 'parent');
  const command = identity.commandLine;
  if (
    !command.includes(`--socket-path=${options.socketPath}`) ||
    !command.includes(`--shared-dir=${options.sharedDirectory}`) ||
    !command.includes('--sandbox=namespace') ||
    !command.includes('--seccomp=kill') ||
    options.requiredArguments.some((argument) => !command.includes(argument))
  ) {
    throw new Error('virtiofsd parent command line does not match the requested sandbox export');
  }
  const forbidden = findForbiddenVirtiofsdOption(command);
  if (forbidden !== undefined) {
    throw new Error(`virtiofsd parent command line enables guest-controlled xattrs via ${forbidden}`);
  }
}

export function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
