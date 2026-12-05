import { assertExecutable, assertSameIdentity } from './virtiofsd-sandbox-assertions';
import {
  CAPABILITY_FIELDS, ZERO_CAPABILITIES, captureVirtiofsdProcessIdentity,
  collectProcessEvidence, parseStatus, type ProcessEvidence,
} from './virtiofsd-sandbox-evidence';
import type { VirtiofsdProcessIdentity, VirtiofsdSandboxDependencies } from './virtiofsd-sandbox';

const WORKER_READY_TIMEOUT_MS = 5_000;
const WORKER_READY_INTERVAL_MS = 50;
const REVIEWED_WORKER_CAPABILITIES = '00000000880000db';

export function hasReviewedWorkerCapabilities(capabilities: Record<string, string>): boolean {
  return capabilities.CapEff === REVIEWED_WORKER_CAPABILITIES &&
    capabilities.CapPrm === REVIEWED_WORKER_CAPABILITIES &&
    ZERO_CAPABILITIES.test(capabilities.CapInh ?? '') &&
    ZERO_CAPABILITIES.test(capabilities.CapAmb ?? '');
}

export async function waitForWorker(
  parentPid: number,
  expectedExecutable: string,
  cgroupPath: string,
  assignToCgroup: (pid: number) => Promise<void>,
  recordCandidate: (identity: VirtiofsdProcessIdentity) => void,
  dependencies: VirtiofsdSandboxDependencies,
): Promise<{ identity: VirtiofsdProcessIdentity; evidence: ProcessEvidence }> {
  const deadline = Date.now() + WORKER_READY_TIMEOUT_MS;
  const maxAttempts = WORKER_READY_TIMEOUT_MS / WORKER_READY_INTERVAL_MS;
  let attempts = 0;
  let lastWorker: { identity: VirtiofsdProcessIdentity; evidence: ProcessEvidence } | undefined;
  let lastDisappearance: unknown;
  do {
    const children = (
      await dependencies.readFile(`/proc/${parentPid}/task/${parentPid}/children`, 'utf8')
    ).trim().split(/\s+/).filter(Boolean);
    for (const value of children) {
      const candidate = Number(value);
      if (!Number.isSafeInteger(candidate) || candidate <= 1) continue;
      let identity: VirtiofsdProcessIdentity;
      try {
        const comm = await dependencies.readFile(`/proc/${candidate}/comm`, 'utf8');
        if (comm.trim() !== 'virtiofsd') continue;
        identity = await captureVirtiofsdProcessIdentity(candidate, dependencies);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ESRCH') continue;
        throw error;
      }
      assertExecutable(identity.executable, expectedExecutable, 'worker');
      try {
        await assignToCgroup(candidate);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') continue;
        if (code === 'ENOENT') {
          try {
            await captureVirtiofsdProcessIdentity(candidate, dependencies);
          } catch (identityError) {
            const identityCode = (identityError as NodeJS.ErrnoException).code;
            if (identityCode === 'ENOENT' || identityCode === 'ESRCH') continue;
            throw identityError;
          }
        }
        throw error;
      }
      try {
        const current = await captureVirtiofsdProcessIdentity(candidate, dependencies);
        assertSameIdentity(identity, current, 'worker');
        if (lastWorker?.identity.pid === candidate) {
          assertSameIdentity(lastWorker.identity, current, 'worker');
        }
        recordCandidate(current);
        const evidence = await collectProcessEvidence(current, cgroupPath, dependencies);
        assertSameIdentity(current,
          await captureVirtiofsdProcessIdentity(candidate, dependencies), 'worker');
        lastWorker = { identity: current, evidence };
        const parentStatus = parseStatus(
          await dependencies.readFile(`/proc/${parentPid}/status`, 'utf8'),
        );
        if (
          CAPABILITY_FIELDS.every(field => ZERO_CAPABILITIES.test(parentStatus[field] ?? '')) &&
          hasReviewedWorkerCapabilities(evidence.capabilities) &&
          ZERO_CAPABILITIES.test(evidence.capabilities.CapBnd ?? '') &&
          evidence.noNewPrivs === 1 && evidence.seccomp === 2
        ) return lastWorker;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ESRCH') {
          lastDisappearance = error;
          continue;
        }
        throw error;
      }
    }
    if (Date.now() >= deadline || attempts++ >= maxAttempts) break;
    // Rediscover across virtiofsd's transient setup child before pinning the sandbox worker.
    await dependencies.sleep(WORKER_READY_INTERVAL_MS);
  } while (attempts <= maxAttempts && Date.now() < deadline);
  if (lastWorker) return lastWorker;
  if (lastDisappearance !== undefined) throw lastDisappearance;
  throw new Error('virtiofsd did not create its sandbox worker');
}
