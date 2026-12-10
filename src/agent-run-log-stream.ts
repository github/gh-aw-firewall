import execa from 'execa';
import { AGENT_CONTAINER_NAME } from './constants';
import { getLocalDockerEnv } from './docker-host';
import type { ProtectedCommandOutputCapture } from './protected-command-output-capture';
import type { AgentRuntimeOutcome } from './agent-runtime-start';
import { createCredentialStop } from './agent-run-credential-stop';
import { forwardStream } from './agent-run-output-forwarder';

export interface AgentAttemptResult {
  exitCode: number;
  outcome: AgentRuntimeOutcome;
}

export function streamAgentLogs(
  currentAttempt: number,
  commandOutputCapture?: ProtectedCommandOutputCapture,
  logsSince?: string,
): (result: AgentAttemptResult) => Promise<AgentAttemptResult> {
  // Stream logs in real-time using docker logs -f (follow mode)
  // Run this in the background and wait for the container to exit separately
  const logArgs = ['logs', ...(logsSince ? ['--since', logsSince] : []), '-f', AGENT_CONTAINER_NAME];
  commandOutputCapture?.beginAttempt(currentAttempt);
  const logsProcess = execa('docker', logArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: null,
    buffer: false,
    reject: false,
    env: getLocalDockerEnv(),
  });
  const credentialStop = createCredentialStop();
  let outputStreamFailed = false;
  const options = {
    attempt: currentAttempt,
    capture: commandOutputCapture,
    onStreamFailure: (): void => { outputStreamFailed = true; },
  };
  const redactedStdout = credentialStop.redactOutput(logsProcess.stdout);
  const redactedStderr = credentialStop.redactOutput(logsProcess.stderr);
  const outputDrainPromises = [
    forwardStream(redactedStdout, process.stdout, { ...options, stream: 'stdout' }),
    forwardStream(redactedStderr, process.stderr, { ...options, stream: 'stderr' }),
  ];
  return async ({ exitCode, outcome }) => {
    let drainTimeout: ReturnType<typeof setTimeout> | undefined;
    const drainResult = await Promise.race([
      Promise.all([logsProcess, ...outputDrainPromises]).then(([logsResult]) => ({
        completed: true as const,
        logsDrained: !outputStreamFailed && logsResult.exitCode === 0,
      })),
      new Promise<{ completed: false; logsDrained: false }>(resolve => {
        drainTimeout = setTimeout(() => resolve({ completed: false, logsDrained: false }), 5_000);
      }),
    ]);
    if (drainTimeout) clearTimeout(drainTimeout);
    if (!drainResult.completed) {
      const processWithKill = logsProcess as typeof logsProcess & { kill?: (signal?: string) => void };
      processWithKill.kill?.('SIGTERM');
      logsProcess.stdout?.destroy();
      logsProcess.stderr?.destroy();
    }
    const logsDrained = drainResult.logsDrained;
    await credentialStop.waitForStop();
    commandOutputCapture?.finishAttempt(currentAttempt, { exitCode, outcome, logsDrained });
    return { exitCode, outcome };
  };
}
