import { createSandboxEvidence, reportSandboxVerification } from './virtiofsd-sandbox-report';
import { verifySandboxSteps } from './virtiofsd-sandbox-verify';

export { findForbiddenVirtiofsdOption } from './virtiofsd-sandbox-assertions';
export { VIRTIOFSD_ENVIRONMENT, captureVirtiofsdProcessIdentity } from './virtiofsd-sandbox-evidence';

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
  const evidence = createSandboxEvidence(options);
  const result = await verifySandboxSteps(options, dependencies, evidence);
  return reportSandboxVerification(options.evidencePath, dependencies, evidence, result);
}
