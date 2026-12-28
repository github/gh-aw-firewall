import * as path from 'path';
import type { HostExecutorInvocationPlan, HostExecutorBackendResult } from './host-executor-server';
import { HOST_EXECUTOR_MAX_RESULT_BYTES } from './host-executor-protocol';
import { readBoundedEnclaveResult } from './invocation-result';
import { createDockerHostRecoveryRecord } from './docker-host-recovery';
import type { DockerHostContext, InvocationAuthorityState } from './docker-host-context';
import type { DockerHostContainerOperations } from './docker-host-container';
import {
  isDockerHostInvocationPathValid, isDockerHostPlanIdentityValid, type DockerHostDebugCheck,
} from './docker-host-plan-validation';
import { prepareDockerHostStorage } from './docker-host-storage-stage';
import { prepareDockerHostRun, runDockerHostWorkload } from './docker-host-run-stage';
import { reclaimDockerHostOutput, finalizeDockerHostExecution } from './docker-host-cleanup-stage';

export async function runDockerHostInvocation(
  context: DockerHostContext, containers: DockerHostContainerOperations, initialize: () => Promise<void>,
  plan: HostExecutorInvocationPlan, signal: AbortSignal, authorityState: InvocationAuthorityState,
): Promise<HostExecutorBackendResult> {
  const { options, entries, journal, owner } = context;
  const diagnostic = authorityState.diagnostic;
  const debugCheck: DockerHostDebugCheck = (stage, operation, cleanup = false) =>
    diagnostic ? diagnostic.check(stage, operation, cleanup) : Promise.resolve().then(operation);
  const entry = entries.get(plan.entryId);
  if (!entry || !isDockerHostPlanIdentityValid(plan, options.runId, entry)) return { outcome: 'executor-failure' };
  if (context.closed) return { outcome: 'cancelled' };
  await debugCheck('storage-preparation', () => (context.ready ||= initialize()));
  authorityState.prepared = true;
  if (context.closed || signal.aborted) return { outcome: 'cancelled' };
  if (!await isDockerHostInvocationPathValid(plan, debugCheck)) return { outcome: 'executor-failure' };
  const invocation = { plan, entry, signal, authorityState, debugCheck };
  const launch = await prepareDockerHostRun(context, invocation);
  if ('outcome' in launch) return launch;
  const record = createDockerHostRecoveryRecord(plan, entry, launch.storageTarget, owner, options.publicDebug);
  const stage = { ...invocation, record };
  authorityState.resourcesPossible = true;
  journal.write(record, true);
  let result: HostExecutorBackendResult;
  try {
    await prepareDockerHostStorage(context, containers, stage, launch.args);
    const exitCode = await runDockerHostWorkload(context, containers, stage, launch);
    await reclaimDockerHostOutput(context, stage);
    if (signal.aborted) result = { outcome: 'cancelled' };
    else if (exitCode === 0) {
      const maximum = Math.min(Number(launch.config.maxOutputBytes || HOST_EXECUTOR_MAX_RESULT_BYTES), HOST_EXECUTOR_MAX_RESULT_BYTES);
      const bounded = await debugCheck('output-validation',
        () => readBoundedEnclaveResult(path.join(record.storageTarget, 'out'), plan.schema, maximum));
      if (bounded === undefined) diagnostic?.fail('output-validation', undefined, false, 'result-invalid');
      result = bounded === undefined ? { outcome: 'schema-failure' } : { outcome: 'success', result: bounded };
    } else {
      result = { outcome: 'executor-failure', recoverableFailure: true, cleanupComplete: true };
    }
  } catch (error) {
    if (diagnostic && !diagnostic.primaryFailure && !diagnostic.cleanupFailure) {
      diagnostic.fail(diagnostic.events[diagnostic.events.length - 1]?.stage ?? 'storage-preparation', error);
    }
    result = { outcome: signal.aborted ? 'cancelled' : 'executor-failure' };
  }
  return finalizeDockerHostExecution(context, containers, stage, result, launch.debugSecrets);
}
