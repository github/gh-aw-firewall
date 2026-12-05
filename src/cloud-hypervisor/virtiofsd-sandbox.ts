import {
  arraysEqual, assertCgroup, assertLaunchCommand, assertRootIdentity, assertSameIdentity,
} from './virtiofsd-sandbox-assertions';
import {
  CAPABILITY_FIELDS, VIRTIOFSD_ENVIRONMENT, ZERO_CAPABILITIES,
  captureVirtiofsdProcessIdentity, collectProcessEvidence, inodeIdentity,
} from './virtiofsd-sandbox-evidence';
import { hasReviewedWorkerCapabilities, waitForWorker } from './virtiofsd-sandbox-worker';

export { findForbiddenVirtiofsdOption } from './virtiofsd-sandbox-assertions';
export { VIRTIOFSD_ENVIRONMENT, captureVirtiofsdProcessIdentity } from './virtiofsd-sandbox-evidence';

const REQUIRED_NAMESPACES = ['mnt', 'pid', 'net'] as const;

export interface VirtiofsdProcessIdentity {
  readonly pid: number;
  readonly startTime: string;
  readonly executable: string;
  readonly commandLine: readonly string[];
}

export interface VirtiofsdSandboxDependencies {
  readFile(filePath: string, encoding: BufferEncoding): Promise<string>;
  readlink(filePath: string): Promise<string>;
  statIdentity(filePath: string): Promise<{ dev: number | bigint; ino: number | bigint }>;
  writeFile(filePath: string, contents: string, options: { mode: number }): Promise<void>;
  sleep(milliseconds: number): Promise<void>;
}

export interface VirtiofsdSandboxVerificationOptions {
  readonly exportTag: string;
  readonly parentIdentity: VirtiofsdProcessIdentity;
  readonly expectedExecutable: string;
  readonly socketPath: string;
  readonly sharedDirectory: string;
  /** Arguments (e.g. uid/gid translation) that must appear verbatim on the live command line. */
  readonly requiredArguments: readonly string[];
  readonly cgroupPath: string;
  readonly evidencePath: string;
  readonly assignToCgroup: (pid: number) => Promise<void>;
}

/**
 * Verifies virtiofsd's namespace sandbox from host procfs and persists the
 * observations before the socket can be passed to Cloud Hypervisor.
 */
export async function verifyVirtiofsdSandbox(
  options: VirtiofsdSandboxVerificationOptions,
  dependencies: VirtiofsdSandboxDependencies,
): Promise<VirtiofsdProcessIdentity> {
  const evidence: Record<string, unknown> = {
    version: 1,
    verified: false,
    exportTag: options.exportTag,
    expectedExecutable: options.expectedExecutable,
    expectedCgroup: options.cgroupPath,
    expectedRoot: options.sharedDirectory,
    expectedEnvironment: Object.keys(VIRTIOFSD_ENVIRONMENT).sort(),
    parent: null,
    worker: null,
    parentIdentity: {
      pid: options.parentIdentity.pid,
      startTime: options.parentIdentity.startTime,
      executable: options.parentIdentity.executable,
    },
    workerIdentity: null,
    phase: 'parent-identity',
    namespaces: null,
    root: null,
  };
  let verificationError: unknown;
  let verifiedWorker: VirtiofsdProcessIdentity | undefined;

  try {
    const currentParent = await captureVirtiofsdProcessIdentity(
      options.parentIdentity.pid,
      dependencies,
    );
    assertSameIdentity(options.parentIdentity, currentParent, 'parent');
    assertLaunchCommand(currentParent, options);

    evidence.phase = 'worker-discovery';
    const discoveredWorker = await waitForWorker(
      options.parentIdentity.pid,
      options.expectedExecutable,
      options.cgroupPath,
      options.assignToCgroup,
      identity => {
        evidence.workerIdentity = {
          pid: identity.pid, startTime: identity.startTime, executable: identity.executable,
        };
      },
      dependencies,
    );
    const workerIdentity = discoveredWorker.identity;
    const workerPid = workerIdentity.pid;
    evidence.workerIdentity = {
      pid: workerIdentity.pid,
      startTime: workerIdentity.startTime,
      executable: workerIdentity.executable,
    };

    evidence.phase = 'parent-proc-evidence';
    const parent = await collectProcessEvidence(currentParent, options.cgroupPath, dependencies);
    evidence.parent = parent;
    evidence.phase = 'worker-proc-evidence';
    const worker = discoveredWorker.evidence;
    evidence.worker = worker;

    evidence.phase = 'sandbox-policy';
    assertRootIdentity(parent, 'parent');
    assertRootIdentity(worker, 'worker');
    for (const field of CAPABILITY_FIELDS) {
      if (!ZERO_CAPABILITIES.test(parent.capabilities[field] ?? '')) {
        throw new Error(`virtiofsd parent ${field} is not empty`);
      }
    }
    if (!hasReviewedWorkerCapabilities(worker.capabilities)) {
      throw new Error('virtiofsd worker capabilities differ from the reviewed sandbox set');
    }
    if (!ZERO_CAPABILITIES.test(worker.capabilities.CapBnd ?? '')) {
      throw new Error('virtiofsd worker bounding capability set is not empty');
    }
    if (worker.noNewPrivs !== 1 || worker.seccomp !== 2) {
      throw new Error('virtiofsd worker is missing NoNewPrivs or seccomp filtering');
    }
    const expectedEnvironment = Object.keys(VIRTIOFSD_ENVIRONMENT).sort();
    for (const [role, processEvidence] of [['parent', parent], ['worker', worker]] as const) {
      if (
        !arraysEqual(processEvidence.environment, expectedEnvironment) ||
        !processEvidence.environmentValuesMatch
      ) {
        throw new Error(
          `virtiofsd ${role} inherited unexpected environment variables: ` +
          processEvidence.environment.join(', '),
        );
      }
      assertCgroup(processEvidence.cgroup, options.cgroupPath, role);
    }

    const namespaces: Record<string, { host: string; worker: string }> = {};
    evidence.phase = 'worker-namespaces';
    for (const name of REQUIRED_NAMESPACES) {
      const host = await dependencies.readlink(`/proc/self/ns/${name}`);
      const sandbox = await dependencies.readlink(`/proc/${workerPid}/ns/${name}`);
      if (host === sandbox) {
        throw new Error(`virtiofsd worker did not isolate its ${name} namespace`);
      }
      namespaces[name] = { host, worker: sandbox };
    }
    evidence.namespaces = namespaces;

    evidence.phase = 'worker-root';
    const actualRoot = await inodeIdentity(`/proc/${workerPid}/root`, dependencies);
    const expectedRoot = await inodeIdentity(options.sharedDirectory, dependencies);
    evidence.root = { actual: actualRoot, expected: expectedRoot };
    if (actualRoot !== expectedRoot) {
      throw new Error('virtiofsd worker root is not its declared export');
    }

    evidence.phase = 'parent-revalidation';
    assertSameIdentity(
      options.parentIdentity,
      await captureVirtiofsdProcessIdentity(options.parentIdentity.pid, dependencies),
      'parent',
    );
    evidence.phase = 'worker-revalidation';
    assertSameIdentity(
      workerIdentity,
      await captureVirtiofsdProcessIdentity(workerPid, dependencies),
      'worker',
    );
    verifiedWorker = workerIdentity;
    evidence.verified = true;
    evidence.phase = 'complete';
  } catch (error) {
    verificationError = error;
    evidence.error = formatError(error);
  }

  try {
    await dependencies.writeFile(
      options.evidencePath,
      `${JSON.stringify(evidence, null, 2)}\n`,
      { mode: 0o600 },
    );
  } catch (error) {
    if (verificationError !== undefined) {
      throw new Error(
        `virtiofsd sandbox verification failed: ${formatError(verificationError)}; ` +
        `writing confinement evidence failed: ${formatError(error)}`,
      );
    }
    throw new Error(`writing virtiofsd confinement evidence failed: ${formatError(error)}`);
  }
  if (verificationError !== undefined) {
    throw new Error(`virtiofsd sandbox verification failed: ${formatError(verificationError)}`);
  }
  if (!verifiedWorker) throw new Error('virtiofsd sandbox verification produced no worker identity');
  return verifiedWorker;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
