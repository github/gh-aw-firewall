import { constants, promises as fs } from 'fs';
import * as path from 'path';
import execa, { type ExecaChildProcess } from 'execa';
import { formatError } from './identity-utils';
import { cidrsOverlap } from './ipv4-cidr';
import type {
  LiveNetworkResources,
  MicrovmNetworkReservationDependencies,
  ProcessIdentity,
  ReservationRecord,
} from './network-reservation-types';
import type { MicrovmNetworkHostTools } from './network-types';

const LOCK_TIMEOUT_SECONDS = 30;

export function createDefaultDependencies(
  tools: MicrovmNetworkHostTools,
  root: string,
): MicrovmNetworkReservationDependencies {
  const lockPath = path.join(root, 'allocation.lock');
  return {
    expectedOwnerUid: 0,
    readProcessIdentity: () => readProcessIdentity(process.pid),
    isProcessIdentityAlive: async (identity) => {
      try {
        const current = await readProcessIdentity(identity.pid);
        return current.bootId === identity.bootId
          && current.startTimeTicks === identity.startTimeTicks;
      } catch {
        return false;
      }
    },
    withLock: async <T>(operation: () => Promise<T>): Promise<T> => {
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      const rootStat = await fs.lstat(root);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.uid !== 0) {
        throw new Error(`Unsafe microVM network reservation directory: ${root}`);
      }
      if ((rootStat.mode & 0o077) !== 0) await fs.chmod(root, 0o700);
      const lockFile = await fs.open(lockPath, constants.O_CREAT | constants.O_RDWR, 0o600);
      await lockFile.close();
      await fs.chmod(lockPath, 0o600);
      const child = execa(
        tools.flock,
        [
          '--exclusive',
          '--wait', String(LOCK_TIMEOUT_SECONDS),
          lockPath,
          '/bin/sh', '-c',
          'printf "locked\\n"; cat >/dev/null',
        ],
        { reject: false, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      );
      await waitForLock(child);
      let outcome: { ok: true; value: T } | { ok: false; error: unknown };
      try {
        outcome = { ok: true, value: await operation() };
      } catch (error) {
        outcome = { ok: false, error };
      }
      child.stdin?.end();
      const result = await child;
      if (result.exitCode !== 0) {
        const lockError = new Error(
          `microVM network allocation lock exited with code ${result.exitCode}: ${result.stderr.trim()}`,
        );
        if (!outcome.ok) {
          throw new Error(
            `${formatError(outcome.error)}; additionally, ${lockError.message}`,
          );
        }
        throw lockError;
      }
      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    },
    inspectLiveResources: () => inspectLiveResources(tools),
  };
}

async function waitForLock(child: ExecaChildProcess<string>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(
      new Error(`Timed out acquiring microVM network allocation lock after ${LOCK_TIMEOUT_SECONDS}s`),
    ), (LOCK_TIMEOUT_SECONDS + 1) * 1000);
    child.stdout?.on('data', (chunk: Buffer | string) => {
      output += chunk.toString();
      if (output.includes('locked\n')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code) => {
      if (!output.includes('locked\n')) {
        clearTimeout(timer);
        reject(new Error(`Failed to acquire microVM network allocation lock (exit ${code})`));
      }
    });
  });
}

async function readProcessIdentity(pid: number): Promise<ProcessIdentity> {
  const [bootId, stat] = await Promise.all([
    fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
    fs.readFile(`/proc/${pid}/stat`, 'utf8'),
  ]);
  const commandEnd = stat.lastIndexOf(') ');
  if (commandEnd < 0) throw new Error(`Invalid /proc/${pid}/stat`);
  const fieldsAfterCommand = stat.slice(commandEnd + 2).trim().split(/\s+/);
  const startTimeTicks = fieldsAfterCommand[19];
  if (!startTimeTicks) throw new Error(`Missing process start time in /proc/${pid}/stat`);
  return { bootId: bootId.trim(), pid, startTimeTicks };
}

async function inspectLiveResources(
  tools: MicrovmNetworkHostTools,
): Promise<LiveNetworkResources> {
  const namespacesResult = await execa(tools.ip, ['netns', 'list'], { reject: false });
  if (namespacesResult.exitCode !== 0) {
    throw new Error(`Unable to inspect live network namespaces: ${namespacesResult.stderr.trim()}`);
  }
  const namespaces = new Set(
    namespacesResult.stdout.split('\n').map((line) => line.trim().split(/\s+/)[0]).filter(Boolean),
  );
  const interfaces = new Set<string>();
  const routes: string[] = [];
  const addresses = new Set<string>();
  const firewallTokens = new Set<string>();
  const inspect = async (namespace?: string): Promise<void> => {
    const linkArgs = namespace
      ? ['netns', 'exec', namespace, tools.ip, '-o', 'link', 'show']
      : ['-o', 'link', 'show'];
    const routeArgs = namespace
      ? ['netns', 'exec', namespace, tools.ip, '-o', '-4', 'route', 'show', 'table', 'all']
      : ['-o', '-4', 'route', 'show', 'table', 'all'];
    const addressArgs = namespace
      ? ['netns', 'exec', namespace, tools.ip, '-o', '-4', 'addr', 'show']
      : ['-o', '-4', 'addr', 'show'];
    const [links, routeOutput, addressOutput] = await Promise.all([
      execa(tools.ip, linkArgs, { reject: false }),
      execa(tools.ip, routeArgs, {
        reject: false,
      }),
      execa(tools.ip, addressArgs, { reject: false }),
    ]);
    if (links.exitCode !== 0 || routeOutput.exitCode !== 0 || addressOutput.exitCode !== 0) {
      throw new Error(`Unable to inspect live network resources${namespace ? ` in ${namespace}` : ''}`);
    }
    for (const line of links.stdout.split('\n')) {
      const match = line.match(/^\d+:\s+([^:@]+)(?:@[^:]+)?:/);
      if (match) interfaces.add(match[1]);
    }
    for (const line of routeOutput.stdout.split('\n')) {
      const destination = line.trim().split(/\s+/)[0];
      if (/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(destination)) routes.push(destination);
    }
    for (const match of addressOutput.stdout.matchAll(/\binet\s+(\d+\.\d+\.\d+\.\d+)\//g)) {
      addresses.add(match[1]);
    }
  };
  await inspect();
  for (const namespace of namespaces) await inspect(namespace);
  const firewall = await execa('iptables', ['-S', 'DOCKER-USER'], { reject: false });
  if (firewall.exitCode !== 0) {
    throw new Error(`Unable to inspect live microVM firewall rules: ${firewall.stderr.trim()}`);
  }
  for (const match of firewall.stdout.matchAll(/\bawf-microvm-([0-9a-f]{12})\b/g)) {
    firewallTokens.add(match[1]);
  }
  return { namespaces, interfaces, routes, addresses, firewallTokens };
}

export function recordHasLiveResources(
  record: ReservationRecord,
  live: LiveNetworkResources,
): boolean {
  return live.namespaces.has(record.namespaceName)
    || live.interfaces.has(record.hostVethName)
    || live.interfaces.has(record.namespaceVethName)
    || live.interfaces.has(record.tapName)
    || live.firewallTokens.has(record.resourceToken)
    || live.routes.some((route) => cidrsOverlap(route, record.guestSubnet));
}
