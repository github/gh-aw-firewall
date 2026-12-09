import {
  assertDockerHostContainer, DockerHostRecoveryJournal, expectedDockerHostContainer,
  inspectDockerHostContainer, type DockerHostRecoveryRecord,
} from './docker-host-recovery';
import type { DockerHostContext } from './docker-host-context';
import type { PublicEnclaveOperationRecorder } from './public-debug-events';

export type DockerHostContainerLifecycle = ReturnType<typeof createDockerHostContainerLifecycle>;

function pause(): Promise<void> { return new Promise((resolve) => setTimeout(resolve, 50)); }

export function createDockerHostContainerLifecycle(context: DockerHostContext) {
  const { options, docker, journal } = context;

  async function labelledIds(invocationId?: string): Promise<string[]> {
    const args = ['ps', '-aq', '--no-trunc', '--filter', `label=awf.enclave.run=${options.runId}`];
    if (invocationId) args.push('--filter', `label=awf.enclave.invocation=${invocationId}`);
    const listed = await docker(args);
    if (listed.exitCode !== 0) throw new Error('Docker enclave reconciliation failed');
    const ids = listed.stdout.trim().split(/\s+/).filter(Boolean);
    if (ids.some((id) => !/^[0-9a-f]{64}$/.test(id))) throw new Error('Invalid immutable Docker enclave ID');
    return ids;
  }

  async function reconcileCreate(record: DockerHostRecoveryRecord): Promise<void> {
    if (record.createPending && record.expected) {
      const created = await inspectDockerHostContainer(docker, record.expected.name);
      assertDockerHostContainer(created, record.expected, record.containerId);
      record.containerId = created.Id;
      record.createPending = false;
      const recoveryJournal = record.runId === options.runId ? journal
        : new DockerHostRecoveryJournal(options.journalDir, record.runId);
      recoveryJournal.write(record);
    }
  }

  async function createContainer(record: DockerHostRecoveryRecord, args: string[], command?: string[]): Promise<string> {
    record.expected = expectedDockerHostContainer(args);
    if (command) record.expected.command = command;
    delete record.containerId;
    record.createPending = true;
    journal.write(record);
    const created = await docker(['create', ...args.slice(1), ...(command || [])]);
    if (created.exitCode !== 0 || !/^[0-9a-f]{64}$/.test(created.stdout.trim())) {
      const imageAbsent = created.exitCode !== 0 && created.imageUnavailable === record.expected.image;
      if (imageAbsent && !await inspectDockerHostContainer(docker, record.expected.name)
        && (await labelledIds(record.invocationId)).length === 0) {
        // --pull never plus a definitive no-image daemon response cannot create
        // a workload. Transport/cancellation failures never take this path.
        record.createPending = false;
        journal.write(record);
      }
      throw Object.assign(new Error('Docker enclave creation failed'), imageAbsent ? { code: 'ENOENT' } : {});
    }
    const id = created.stdout.trim();
    const inspected = await inspectDockerHostContainer(docker, id);
    assertDockerHostContainer(inspected, record.expected, id);
    record.containerId = id;
    record.createPending = false;
    journal.write(record);
    return id;
  }

  async function runContainer(record: DockerHostRecoveryRecord, id: string, signal: AbortSignal,
    launched?: () => void, diagnostic?: PublicEnclaveOperationRecorder,
    exited?: (state: { running: false; exitCode: number; oomKilled: boolean | null }) => void): Promise<number> {
    if (signal.aborted) throw new Error('Docker enclave cancelled before start');
    launched?.();
    const start = async () => {
      const started = await docker(['start', id], signal);
      if (started.exitCode !== 0) throw new Error('Docker enclave start failed');
    };
    if (diagnostic) await diagnostic.check('workload-start', start);
    else await start();
    while (!signal.aborted) {
      const current = await inspectDockerHostContainer(docker, id, signal);
      assertDockerHostContainer(current, record.expected!, id);
      if (!current.State?.Running) {
        if (!Number.isInteger(current.State?.ExitCode)) throw new Error('Invalid Docker enclave exit status');
        exited?.({
          running: false, exitCode: current.State.ExitCode,
          oomKilled: typeof current.State.OOMKilled === 'boolean' ? current.State.OOMKilled : null,
        });
        diagnostic?.event('workload-exit', 'succeeded');
        return current.State.ExitCode;
      }
      await pause();
    }
    throw new Error('Docker enclave cancelled');
  }

  return { labelledIds, reconcileCreate, createContainer, runContainer };
}
