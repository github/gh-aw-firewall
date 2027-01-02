import { logger } from '../logger';
import type { WrapperConfig } from '../types';
import { readEnclaveRunId, type EnclavePaths } from './paths';
import { validateEnclaveServer } from './preflight-server';
import { ServerRun } from './server-run';

export { DurableCloudHypervisorCleanupRegistry } from '../cloud-hypervisor/cleanup-registry';
export { exportServerImageToStream } from './server-container';
export { deriveBrowserRunId } from './server-run-browser';

const active = new Map<string, ServerRun>();

export async function startServerEnclave(config: WrapperConfig, paths: EnclavePaths): Promise<void> {
  const server = config.enclaves?.server;
  const runId = readEnclaveRunId(paths);
  if (!server?.enabled || !runId || active.has(config.workDir)) throw new Error('Invalid server enclave run');
  if (server.runtime !== 'docker') {
    const errors: string[] = [];
    validateEnclaveServer(server, errors);
    if (errors.length) throw new Error(errors.join('; '));
  }
  if (config.dockerHostPathPrefix && config.dockerHostPathPrefix !== '/') {
    throw new Error('Server enclaves require a local Docker daemon');
  }
  // Both this facade and the bundled CLI export the watchdog's cleanup registry.
  const run = new ServerRun(config, paths, server, runId, __filename, () => active.delete(config.workDir));
  active.set(config.workDir, run);
  try {
    await run.start();
  } catch (error) {
    try {
      await run.stop();
    } catch (cleanupError) {
      logger.error('Server enclave startup cleanup failed', cleanupError);
    }
    throw error;
  }
}

export async function assertServerEnclaveReady(config: WrapperConfig): Promise<void> {
  if (!(await active.get(config.workDir)?.ready(config))) throw new Error('Server enclave is not ready');
}

export async function stopServerEnclave(config: WrapperConfig): Promise<void> {
  await active.get(config.workDir)?.stop();
}
