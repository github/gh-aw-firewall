import {
  MAX_PROBE_BYTES,
  type HarnessProbeResult,
} from '../model-information-contract/harness-observation';
import { CLOUD_HYPERVISOR_GUEST_WORKSPACE, createBoundedOutputCollector } from './backend-utils';
import type { GuestExecutionContext } from './guest-exec';

export async function probeGuestHarness(
  { manager, environment, identity, setActiveExecution }: GuestExecutionContext,
  command: string,
): Promise<HarnessProbeResult> {
  const stdout = createBoundedOutputCollector(MAX_PROBE_BYTES + 1);
  const stderr = createBoundedOutputCollector(0);
  const requestId = `harness-${process.pid}-${Date.now()}`;
  const promise = manager.execute({
    requestId,
    argv: ['/bin/sh', '-lc', command],
    env: environment,
    cwd: CLOUD_HYPERVISOR_GUEST_WORKSPACE,
    ...identity,
    timeoutMs: 10_000,
    tty: false,
    stdout: stdout.stream,
    stderr: stderr.stream,
    auditOutput: false,
  });
  setActiveExecution({ requestId, promise });
  try {
    const result = await promise;
    const output = stdout.toString();
    return {
      stdout: output,
      exitCode: result.signal ? 1 : result.exitCode,
      timedOut: result.timedOut,
      overflow: Buffer.byteLength(output) > MAX_PROBE_BYTES,
    };
  } finally {
    setActiveExecution(undefined);
  }
}
