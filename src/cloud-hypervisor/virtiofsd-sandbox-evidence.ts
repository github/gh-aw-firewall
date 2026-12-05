import { arraysEqual } from './virtiofsd-sandbox-assertions';
import type { VirtiofsdProcessIdentity, VirtiofsdSandboxDependencies } from './virtiofsd-sandbox';

export const CAPABILITY_FIELDS = ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'] as const;
export const ZERO_CAPABILITIES = /^0+$/;

export const VIRTIOFSD_ENVIRONMENT = Object.freeze({
  PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: '/nonexistent',
  LANG: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
});

export interface ProcessEvidence {
  pid: number;
  startTime: string;
  executable: string;
  uid: string;
  gid: string;
  capabilities: Record<string, string>;
  noNewPrivs: number;
  seccomp: number;
  environment: string[];
  environmentValuesMatch: boolean;
  cgroup: string;
}

/**
 * Captures the immutable process identity used to reject PID reuse between
 * spawn, readiness, sandbox verification, and cleanup.
 */
export async function captureVirtiofsdProcessIdentity(
  pid: number,
  dependencies: Pick<VirtiofsdSandboxDependencies, 'readFile' | 'readlink'>,
): Promise<VirtiofsdProcessIdentity> {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw new Error(`virtiofsd exposed an invalid PID: ${pid}`);
  }
  const stat = await dependencies.readFile(`/proc/${pid}/stat`, 'utf8');
  const end = stat.lastIndexOf(')');
  if (end < 0) throw new Error(`virtiofsd PID ${pid} has malformed /proc stat data`);
  const fields = stat.slice(end + 2).trim().split(/\s+/);
  const startTime = fields[19];
  if (!startTime || !/^\d+$/.test(startTime)) {
    throw new Error(`virtiofsd PID ${pid} has no valid process start time`);
  }
  const executable = await dependencies.readlink(`/proc/${pid}/exe`);
  const commandLine = parseNullDelimited(
    await dependencies.readFile(`/proc/${pid}/cmdline`, 'utf8'),
  );
  return { pid, startTime, executable, commandLine };
}

export async function collectProcessEvidence(
  identity: VirtiofsdProcessIdentity,
  cgroupPath: string,
  dependencies: VirtiofsdSandboxDependencies,
): Promise<ProcessEvidence> {
  const status = parseStatus(await dependencies.readFile(`/proc/${identity.pid}/status`, 'utf8'));
  const capabilities = Object.fromEntries(
    CAPABILITY_FIELDS.map((field) => [field, status[field] ?? '']),
  );
  const environmentEntries = parseNullDelimited(
    await dependencies.readFile(`/proc/${identity.pid}/environ`, 'utf8'),
  ).sort();
  const expectedEnvironmentEntries = Object.entries(VIRTIOFSD_ENVIRONMENT)
    .map(([name, value]) => `${name}=${value}`)
    .sort();
  return {
    pid: identity.pid,
    startTime: identity.startTime,
    executable: identity.executable,
    uid: status.Uid ?? '',
    gid: status.Gid ?? '',
    capabilities,
    noNewPrivs: Number(status.NoNewPrivs),
    seccomp: Number(status.Seccomp),
    environment: environmentEntries.map(environmentName).sort(),
    environmentValuesMatch: arraysEqual(environmentEntries, expectedEnvironmentEntries),
    cgroup: (await dependencies.readFile(`/proc/${identity.pid}/cgroup`, 'utf8')).trim(),
  };
}

export function parseStatus(contents: string): Record<string, string> {
  const entries = contents.split(/\r?\n/).map((line) => /^([^:]+):\s*(.*)$/.exec(line));
  return Object.fromEntries(
    entries.filter((entry): entry is RegExpExecArray => entry !== null)
      .map((entry) => [entry[1], entry[2]]),
  );
}

function parseNullDelimited(contents: string): string[] {
  return contents.split('\0').filter(Boolean);
}

function environmentName(entry: string): string {
  const separator = entry.indexOf('=');
  return separator < 0 ? entry : entry.slice(0, separator);
}

export async function inodeIdentity(
  filePath: string,
  dependencies: Pick<VirtiofsdSandboxDependencies, 'statIdentity'>,
): Promise<string> {
  const stat = await dependencies.statIdentity(filePath);
  return `${stat.dev}:${stat.ino}`;
}
