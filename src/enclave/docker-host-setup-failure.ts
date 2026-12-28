import * as fs from 'fs';
import * as path from 'path';
import type { HostExecutorInvocationPlan, HostExecutorBackendResult } from './host-executor-server';
import type { InvocationAuthorityState } from './docker-host-context';
import { resolveDockerPublicEnclaveDebugPaths } from './public-debug';
import { preservePublicEnclaveArtifacts } from './public-debug-artifacts';
import type { PublicEnclaveOperationRecorder } from './public-debug-events';
import { prepareRootOwnedDebugDirectory, writeAuditFile } from '../cloud-hypervisor/diagnostics';

async function retainUnavailable(plan: HostExecutorInvocationPlan, diagnostic: PublicEnclaveOperationRecorder) {
  const { protectedRoot, root } = resolveDockerPublicEnclaveDebugPaths();
  const identity = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
  const dependencies = { ...fs.promises, resolveIdentity: () => identity };
  const prepared = await prepareRootOwnedDebugDirectory(
    path.join(root, plan.runId, plan.invocationId), protectedRoot, dependencies, identity,
  );
  await writeAuditFile(dependencies, path.join(prepared.directory, 'retention-unavailable.json'), `${JSON.stringify({
    version: 1, runId: plan.runId, invocationId: plan.invocationId, entryId: plan.entryId,
    executorKind: plan.executorKind, runtime: 'docker', stage: 'setup', status: 'unavailable',
    reason: 'host-reconciliation-incomplete', ...diagnostic.snapshot(),
  })}\n`, prepared.identity);
  const directory = await dependencies.open(prepared.directory,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { await directory.sync(); } finally { await directory.close(); }
}

export async function retainDockerHostSetupFailure(
  plan: HostExecutorInvocationPlan, state: InvocationAuthorityState, error: unknown, result: HostExecutorBackendResult,
): Promise<HostExecutorBackendResult> {
  const { diagnostic } = state;
  if (!diagnostic || state.resourcesPossible) return result;

  // Initialization may discover an earlier uncertain workload. Only completed
  // host reconciliation, not missing invocation files, proves no launch here.
  if (!state.prepared) {
    if (!diagnostic.primaryFailure) diagnostic.fail('storage-preparation', error);
    try { await retainUnavailable(plan, diagnostic); }
    catch (retentionError) {
      diagnostic.fail('cleanup', retentionError, true, 'retention-failed');
      try { await retainUnavailable(plan, diagnostic); } catch { /* Unreconciled resources remain untouched. */ }
    }
    return result;
  }

  if (!diagnostic.primaryFailure) {
    diagnostic.fail(state.attempted ? 'authority-handoff' : 'storage-preparation', error);
  }
  const { protectedRoot, root } = resolveDockerPublicEnclaveDebugPaths();
  const uid = process.getuid?.() ?? 0;
  const artifact: Parameters<typeof preservePublicEnclaveArtifacts>[0] = {
    directory: path.join(root, plan.runId, plan.invocationId), protectedRoot,
    stdout: { status: 'unavailable' }, stderr: { status: 'unavailable' },
    session: { status: plan.executorKind === 'agent' ? 'unavailable' : 'not-applicable' },
    secrets: [], owner: { uid, gid: process.getgid?.() ?? 0 },
    dependencies: { ...fs.promises, resolveIdentity: () => ({ uid, gid: process.getgid?.() ?? 0 }) },
    envelope: {
      version: 1, runId: plan.runId, invocationId: plan.invocationId, entryId: plan.entryId,
      executorKind: plan.executorKind, runtime: 'docker', stage: 'setup', failure: 'setup-failed',
      exitCode: null, workloadStopped: true, workloadLaunched: false, ...diagnostic.snapshot(),
    },
  };
  try { await preservePublicEnclaveArtifacts(artifact); }
  catch (retentionError) {
    diagnostic.fail('cleanup', retentionError, true, 'retention-failed');
    artifact.envelope = {
      ...artifact.envelope, ...diagnostic.snapshot(), stage: 'retention', failure: 'retention-failed',
    };
    try { await preservePublicEnclaveArtifacts(artifact); } catch { /* No invocation source was allocated. */ }
    return { outcome: 'executor-failure', cleanupComplete: false };
  }
  return result;
}
