import type { AgentRuntimeOutcome } from '../agent-runtime-start';
import { withInputPreflight } from '../input-preflight';
import type { GuestExecutionResult } from '../microvm/vsock-client';
import type { WrapperConfig } from '../types';
import { CLOUD_HYPERVISOR_GUEST_WORKSPACE, formatError } from './backend-utils';
import type {
  CloudHypervisorManagerAdapter,
  CloudHypervisorRuntimeBackendDependencies,
} from './runtime-backend';

export interface ActiveExecution {
  requestId: string;
  promise: Promise<GuestExecutionResult>;
}

export interface GuestExecutionContext {
  manager: CloudHypervisorManagerAdapter;
  environment: Record<string, string>;
  identity: { uid: number; gid: number };
  setActiveExecution(execution: ActiveExecution | undefined): void;
}

type GuestIO = Pick<CloudHypervisorRuntimeBackendDependencies, 'stdin' | 'stdout' | 'stderr' | 'logger'>;

function forwardStdin(
  manager: CloudHypervisorManagerAdapter,
  requestId: string,
  { stdin, logger }: GuestIO,
): () => Promise<void> {
  let forwarding = Promise.resolve();
  let stdinEnded = false;
  const forward = (operation: () => Promise<void>): void => {
    forwarding = forwarding.then(operation).catch((error) => {
      logger.warn(`Cloud Hypervisor guest stdin forwarding failed: ${formatError(error)}`);
      return manager.cancel('stdin forwarding failure', requestId).catch(() => undefined);
    });
  };
  const onData = (chunk: Buffer | string): void => {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    forward(() => manager.writeStdin(data, requestId));
  };
  const onEnd = (): void => {
    if (stdinEnded) return;
    stdinEnded = true;
    forward(() => manager.endStdin(requestId));
  };
  stdin.on('data', onData);
  stdin.once('end', onEnd);
  if (stdin.readableEnded) onEnd();

  return () => {
    stdin.off('data', onData);
    stdin.off('end', onEnd);
    return forwarding;
  };
}

export async function executeGuestCommand(
  { manager, environment, identity, setActiveExecution }: GuestExecutionContext,
  config: WrapperConfig,
  io: GuestIO,
  agentTimeoutMinutes: number | undefined,
  isStopped: () => boolean,
): Promise<{ exitCode: number; outcome: AgentRuntimeOutcome }> {
  const requestId = `agent-${process.pid}-${Date.now()}`;
  const promise = manager.execute({
    requestId,
    argv: ['/bin/sh', '-lc', withInputPreflight(config.agentCommand, config.inputDirs)],
    env: environment,
    cwd: CLOUD_HYPERVISOR_GUEST_WORKSPACE,
    ...identity,
    tty: false,
    ...(agentTimeoutMinutes === undefined ? {} : { timeoutMs: agentTimeoutMinutes * 60_000 }),
    stdout: io.stdout,
    stderr: io.stderr,
    filterWorkflowCommands: true,
  });
  setActiveExecution({ requestId, promise });
  const disposeStdin = forwardStdin(manager, requestId, io);
  try {
    const result = await promise;
    io.logger.info(
      `[cloud-hypervisor] Agent command exited with code ${result.exitCode}` +
      (result.signal ? ` (${result.signal})` : ''),
    );
    const outcome = isStopped()
      ? 'cancelled'
      : agentTimeoutMinutes !== undefined && result.hostTimedOut === true
        ? 'timed_out'
        : 'exited';
    return { exitCode: result.exitCode, outcome };
  } finally {
    await disposeStdin();
    setActiveExecution(undefined);
    if (config.auditDir) {
      await manager.collectGuestOutputAudit(`${config.auditDir}/cloud-hypervisor`);
    }
  }
}
