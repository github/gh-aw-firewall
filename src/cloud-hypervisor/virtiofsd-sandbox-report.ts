import type {
  VirtiofsdProcessIdentity, VirtiofsdSandboxDependencies, VirtiofsdSandboxVerificationOptions,
} from './virtiofsd-sandbox';
import { VIRTIOFSD_ENVIRONMENT } from './virtiofsd-sandbox-evidence';
import type { VerificationResult } from './virtiofsd-sandbox-verify';

export function createSandboxEvidence(
  options: VirtiofsdSandboxVerificationOptions,
): Record<string, unknown> {
  return {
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
}

export async function reportSandboxVerification(
  evidencePath: string,
  dependencies: Pick<VirtiofsdSandboxDependencies, 'writeFile'>,
  evidence: Record<string, unknown>,
  result: VerificationResult,
): Promise<VirtiofsdProcessIdentity> {
  if (!result.ok) evidence.error = formatError(result.error);

  try {
    await dependencies.writeFile(
      evidencePath,
      `${JSON.stringify(evidence, null, 2)}\n`,
      { mode: 0o600 },
    );
  } catch (error) {
    if (!result.ok && result.error !== undefined) {
      throw new Error(
        `virtiofsd sandbox verification failed: ${formatError(result.error)}; ` +
        `writing confinement evidence failed: ${formatError(error)}`,
      );
    }
    throw new Error(`writing virtiofsd confinement evidence failed: ${formatError(error)}`);
  }
  if (!result.ok && result.error !== undefined) {
    throw new Error(`virtiofsd sandbox verification failed: ${formatError(result.error)}`);
  }
  if (!result.ok || !result.worker) throw new Error('virtiofsd sandbox verification produced no worker identity');
  return result.worker;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
