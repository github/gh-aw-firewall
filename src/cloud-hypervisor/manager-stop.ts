import * as path from 'path';
import type { ExecaChildProcess } from 'execa';
import type { CloudHypervisorRuntimeState } from './manager-state';
import {
  formatError,
  type CloudHypervisorManagerDependencies,
  type CloudHypervisorRunPaths,
} from './manager-types';

const SHUTDOWN_GRACE_MS = 5_000;

export interface CloudHypervisorStopContext {
  dependencies: CloudHypervisorManagerDependencies;
  paths: CloudHypervisorRunPaths;
  state: CloudHypervisorRuntimeState;
  deferCleanupRecordCompletion: boolean;
  preserve?: boolean;
  beforeCleanup?: () => Promise<void>;
  preserveSourcesOnBeforeCleanupFailure?: boolean;
}

export async function stopCloudHypervisor(context: CloudHypervisorStopContext): Promise<void> {
  const errors: unknown[] = [];
  let identityResourcesRemoved = true;
  const { state } = context;
  // Tear down the resources present at entry; publish progress to the live state for diagnostics and retries.
  const {
    instanceStarted: instanceWasStarted, client, guest, process: child, virtiofsd,
    rootfsPreparer, cgroup, cleanupRecord, network, vmmIdentity,
  } = state;
  if (client && instanceWasStarted) {
    try { state.lastVmInfo = await client.vmInfo(); } catch { state.lastVmInfo = undefined; }
    try { state.lastVmCounters = await client.vmCounters(); } catch { state.lastVmCounters = undefined; }
  }
  let guestShutdownAcknowledged = false;
  if (guest) {
    const outcome = await guest.shutdown();
    guestShutdownAcknowledged = outcome.acknowledged;
    if (outcome.error !== undefined) errors.push(outcome.error);
  }
  state.guest = undefined;
  if (client && instanceWasStarted && guestShutdownAcknowledged) {
    try { await client.vmShutdown(); } catch { /* process termination is authoritative */ }
  }
  if (client) {
    try { await client.vmmShutdown(); } catch { /* process termination is authoritative */ }
  }

  let terminationConfirmed = !child || child.exitCode !== null || child.signalCode !== null;
  if (child && child.exitCode === null && child.signalCode === null) {
    try {
      terminationConfirmed = await waitForProcessExit(child, context.dependencies, SHUTDOWN_GRACE_MS);
      if (!child.killed && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM', { forceKillAfterTimeout: 2_000 });
      }
      if (!terminationConfirmed) {
        await child;
        if (child.exitCode === null && child.signalCode === null) {
          throw new Error('Cloud Hypervisor process termination was not confirmed');
        }
      }
      terminationConfirmed = true;
    } catch (error) {
      terminationConfirmed = child.exitCode !== null || child.signalCode !== null;
      errors.push(error);
    }
  }
  if (!terminationConfirmed && child) {
    if (errors.length === 0) errors.push(new Error('Cloud Hypervisor process termination was not confirmed'));
    try { await virtiofsd?.stop(); state.virtiofsd = undefined; }
    catch (error) { errors.push(error); }
    throw new Error(`Cloud Hypervisor cleanup stopped before network/run-directory removal: ${errors.map(formatError).join('; ')}`);
  }
  state.process = undefined;
  state.client = undefined;
  let virtiofsdTerminationConfirmed = true;
  try { await virtiofsd?.stop(); state.virtiofsd = undefined; }
  catch (error) { virtiofsdTerminationConfirmed = false; errors.push(error); }
  if (context.beforeCleanup) {
    try {
      await context.beforeCleanup();
    } catch (error) {
      errors.push(error);
      if (context.preserveSourcesOnBeforeCleanupFailure) {
        throw new Error(
          `Cloud Hypervisor cleanup stopped before diagnostic sources were removed: ${errors.map(formatError).join('; ')}`,
        );
      }
    }
  }
  if (!virtiofsdTerminationConfirmed) {
    throw new Error(`Cloud Hypervisor cleanup stopped before cgroup/run-directory removal: ${errors.map(formatError).join('; ')}`);
  }
  state.fsDevices = [];
  state.instanceStarted = false;
  if (rootfsPreparer) {
    try {
      await context.dependencies.rm(path.dirname(rootfsPreparer.rootfsImagePath), { recursive: true, force: true });
      state.rootfsPreparer = undefined;
    } catch (error) { errors.push(error); }
  }
  if (context.preserve) {
    try { await cgroup?.cleanup(); } catch (error) { errors.push(error); }
    state.cgroup = undefined;
    if (errors.length === 0) await cleanupRecord?.complete();
    if (errors.length === 0) state.cleanupRecordReady = false;
    throwCleanupErrors(errors, 'Cloud Hypervisor preservation failed: ');
    return;
  }
  try { await network?.cleanup(); state.network = undefined; state.networkPlan = undefined; }
  catch (error) { identityResourcesRemoved = false; errors.push(error); }
  try { await cgroup?.cleanup(); } catch (error) { errors.push(error); }
  state.cgroup = undefined;
  if (!instanceWasStarted || terminationConfirmed) {
    try {
      await context.dependencies.rm(
        context.paths.runDirectory,
        { recursive: true, force: true },
      );
    } catch (error) { identityResourcesRemoved = false; errors.push(error); }
  }
  if (identityResourcesRemoved) {
    try {
      await vmmIdentity?.cleanup();
      state.vmmIdentity = undefined;
    } catch (error) {
      errors.push(error);
    }
  } else if (vmmIdentity) {
    errors.push(new Error(
      'Cloud Hypervisor VMM identity retained because owned run resources could not be fully removed',
    ));
  }
  if (errors.length === 0) {
    if (context.deferCleanupRecordCompletion) {
      state.cleanupRecordReady = true;
    } else {
      await cleanupRecord?.complete();
      state.cleanupRecordReady = false;
    }
  }
  throwCleanupErrors(errors, 'Cloud Hypervisor cleanup failed: ');
}

async function waitForProcessExit(
  child: ExecaChildProcess<string>,
  dependencies: CloudHypervisorManagerDependencies,
  timeoutMs: number,
): Promise<boolean> {
  for (let attempt = 0; attempt < Math.max(1, Math.ceil(timeoutMs / 25)); attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    await dependencies.sleep(25);
  }
  return child.exitCode !== null || child.signalCode !== null;
}

function throwCleanupErrors(errors: unknown[], prefix: string): void {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new Error(`${prefix}${errors.map(formatError).join('; ')}`);
}
