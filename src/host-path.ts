export const TRUSTED_HOST_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

let initialized = false;
let agentPath: string | undefined;

export function initializeHostPath(): void {
  if (initialized) return;
  agentPath = process.env.PATH;
  process.env.PATH = TRUSTED_HOST_PATH;
  initialized = true;
}

/** The inherited toolchain PATH is for the sandbox, never host subprocesses. */
export function getAgentHostPath(): string | undefined {
  return initialized ? agentPath : process.env.PATH;
}
