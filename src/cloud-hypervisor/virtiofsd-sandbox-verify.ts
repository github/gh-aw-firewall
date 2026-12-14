import {
  arraysEqual, assertCgroup, assertLaunchCommand, assertRootIdentity, assertSameIdentity,
} from './virtiofsd-sandbox-assertions';
import {
  CAPABILITY_FIELDS, VIRTIOFSD_ENVIRONMENT, ZERO_CAPABILITIES,
  captureVirtiofsdProcessIdentity, collectProcessEvidence, inodeIdentity,
} from './virtiofsd-sandbox-evidence';
import { hasReviewedWorkerCapabilities, waitForWorker } from './virtiofsd-sandbox-worker';

import type {
  VirtiofsdProcessIdentity, VirtiofsdSandboxDependencies, VirtiofsdSandboxVerificationOptions,
} from './virtiofsd-sandbox';

const REQUIRED_NAMESPACES = ['mnt', 'pid', 'net'] as const;

export type VerificationResult =
  | { ok: true; worker: VirtiofsdProcessIdentity }
  | { ok: false; error: unknown };

export async function verifySandboxSteps(
  options: VirtiofsdSandboxVerificationOptions,
  dependencies: VirtiofsdSandboxDependencies,
  evidence: Record<string, unknown>,
): Promise<VerificationResult> {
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
    evidence.verified = true;
    evidence.phase = 'complete';
    return { ok: true, worker: workerIdentity };
  } catch (error) {
    return { ok: false, error };
  }
}
