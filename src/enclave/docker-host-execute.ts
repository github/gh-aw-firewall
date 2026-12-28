import type { HostEnclaveExecutorBackend, HostExecutorInvocationPlan, HostExecutorBackendResult } from './host-executor-server';
import { HOST_EXECUTOR_ID_PATTERN } from './host-executor-protocol';
import { PublicEnclaveOperationRecorder } from './public-debug-events';
import { settleDockerHostAuthority } from './docker-host-recovery';
import type { DockerHostContext, InvocationAuthorityState } from './docker-host-context';
import type { DockerHostContainerOperations } from './docker-host-container';
import { runDockerHostInvocation } from './docker-host-execute-run';
import { retainDockerHostSetupFailure } from './docker-host-setup-failure';

export function createDockerHostExecution(
  context: DockerHostContext, containers: DockerHostContainerOperations, initialize: () => Promise<void>,
): Pick<HostEnclaveExecutorBackend, 'execute'> {
  const { options, entries, ownerKey, backendIdentity, backendOwners, active, publicArtifacts } = context;

  async function executeAndSettle(plan: HostExecutorInvocationPlan, signal: AbortSignal): Promise<HostExecutorBackendResult> {
    const entry = entries.get(plan.entryId);
    const publicEligible = options.publicDebug && plan.runId === options.runId
      && entry?.executorKind === plan.executorKind && HOST_EXECUTOR_ID_PATTERN.test(plan.invocationId)
      && plan.selector === undefined;
    const state: InvocationAuthorityState = {
      attempted: false, resolved: false, prepared: false, resourcesPossible: false,
      ...(publicEligible ? { diagnostic: new PublicEnclaveOperationRecorder() } : {}),
    };
    let result: HostExecutorBackendResult;
    try { result = await runDockerHostInvocation(context, containers, initialize, plan, signal, state); }
    catch (error) {
      result = {
        outcome: signal.aborted ? 'cancelled' : 'executor-failure',
        ...(!state.prepared || state.resourcesPossible ? { cleanupComplete: false } : {}),
      };
      result = await retainDockerHostSetupFailure(plan, state, error, result);
    }
    if (state.attempted && options.settleAgentAuthority) {
      const entry = entries.get(plan.entryId)!;
      result = await settleDockerHostAuthority(plan, entry, result, state,
        (invocation, settlement) => options.settleAgentAuthority!(invocation, settlement));
    }
    if (result.cleanupComplete === false) context.cleanupIncomplete = true;
    return result;
  }

  return {
    execute(plan, signal) {
      const owners = backendOwners.get(ownerKey) || new Set<symbol>();
      if ([...owners].some((value) => value !== backendIdentity)) {
        return Promise.resolve({ outcome: 'executor-failure', cleanupComplete: false });
      }
      const controller = new AbortController();
      const cancel = () => controller.abort();
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) controller.abort();
      const handle = { controller, done: Promise.resolve<HostExecutorBackendResult>({ outcome: 'executor-failure' }) };
      active.add(handle);
      owners.add(backendIdentity);
      backendOwners.set(ownerKey, owners);
      handle.done = executeAndSettle(plan, controller.signal).finally(() => {
        publicArtifacts.delete(plan.invocationId);
        signal.removeEventListener('abort', cancel);
        active.delete(handle);
        if (active.size === 0) {
          owners.delete(backendIdentity);
          if (owners.size === 0) backendOwners.delete(ownerKey);
        }
      });
      return handle.done;
    },
  };
}
