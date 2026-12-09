import * as fs from 'fs';
import * as path from 'path';
import { cleanupDockerHostStorage, ownDockerHostStorageFile } from './docker-host-storage';
import { resolveDockerPublicEnclaveDebugPaths } from './public-debug';
import { preservePublicEnclaveArtifacts, readPublicEnclaveFile, type PublicEnclaveStream } from './public-debug-artifacts';
import { projectPublicEnclaveEntrypointEvent, type PublicEnclaveOperationRecorder } from './public-debug-events';
import {
  removeDockerHostContainer, type DockerHostRecoveryRecord,
} from './docker-host-recovery';
import type { DockerHostContext } from './docker-host-context';
import type { DockerHostContainerLifecycle } from './docker-host-container-lifecycle';

export function createDockerHostContainerCleanup(context: DockerHostContext, lifecycle: DockerHostContainerLifecycle) {
  const { options, docker, journal, entries, publicArtifacts } = context;
  const { labelledIds, reconcileCreate } = lifecycle;

  async function cleanup(record: DockerHostRecoveryRecord, secrets: readonly string[] = [],
    diagnostic?: PublicEnclaveOperationRecorder): Promise<void> {
    await reconcileCreate(record);
    const remove = () => removeDockerHostContainer(docker, record, state => {
      if (record.publicDebug && !record.expected?.name.endsWith('-probe')) record.publicDebug.dockerState ??= state;
    });
    if (diagnostic) await diagnostic.check('cleanup', remove, true);
    else await remove();
    if ((await labelledIds(record.invocationId)).length !== 0) throw new Error('Uncertain Docker enclave containers remain');
    if (record.publicDebug && (record.publicDebug.pending || record.publicDebug.cleanupFailure)
      && !(record.publicDebug.retained && record.runId !== options.runId)) {
      // Recovery has no runtime credentials to redact. Never destroy the source
      // or guess authorization from labels after losing that custody.
      if (!options.publicDebug || record.runId !== options.runId
        || (secrets.length === 0 && !record.publicDebug.retained)) {
        throw new Error('Public Docker diagnostic retention requires trusted recovery; source is preserved');
      }
      const entry = entries.get(record.entryId)!;
      const uid = process.getuid?.() ?? 0;
      const { protectedRoot, root: artifactRoot } = resolveDockerPublicEnclaveDebugPaths();
      const source = secrets.length === 0 && record.publicDebug.retained
        ? path.join(artifactRoot, record.runId, record.invocationId) : record.storageTarget;
      let streams: [PublicEnclaveStream, PublicEnclaveStream, PublicEnclaveStream] = [
        { status: 'unavailable' }, { status: 'unavailable' },
        { status: entry.executorKind === 'agent' ? 'unavailable' : 'not-applicable' },
      ];
      let collectionFailed = false;
      try {
        for (const name of secrets.length === 0 || !record.mount ? [] : ['stdout.log', 'stderr.log', ...(entry.executorKind === 'agent' ? ['session.jsonl'] : [])]) {
          try {
            await ownDockerHostStorageFile(
              record.mount!, name, name === 'session.jsonl' ? uid : entry.uid,
              name === 'session.jsonl' ? process.getgid?.() ?? 0 : entry.gid, true,
            );
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw error;
          }
        }
        if (record.mount || source !== record.storageTarget) {
          streams = await Promise.all([
            readPublicEnclaveFile(source, 'stdout.log', uid),
            readPublicEnclaveFile(source, 'stderr.log', uid),
            entry.executorKind === 'agent' ? readPublicEnclaveFile(source,
              source === record.storageTarget ? 'session.jsonl' : 'enclave-session.log', uid)
              : Promise.resolve({ status: 'not-applicable' as const }),
          ]);
        }
      } catch (error) {
        // Host evidence does not require unsafe or incompletely prepared files.
        // Retain it without reading those files, and preserve their recovery source.
        collectionFailed = true;
        diagnostic?.fail('cleanup', error, true);
      }
      const [stdout, stderr, session] = streams;
      if (diagnostic) {
        diagnostic.record(projectPublicEnclaveEntrypointEvent({ session, stderr, secrets }));
        Object.assign(record.publicDebug, diagnostic.snapshot());
      }
      const artifact: Parameters<typeof preservePublicEnclaveArtifacts>[0] = {
        directory: path.join(artifactRoot, record.runId, record.invocationId),
        protectedRoot, stdout, stderr, session, secrets,
        envelope: {
          version: 1, runId: record.runId, invocationId: record.invocationId, entryId: record.entryId,
          executorKind: entry.executorKind, runtime: 'docker', workloadStopped: true,
          stage: record.publicDebug.stage, failure: record.publicDebug.failure, exitCode: record.publicDebug.exitCode,
          stages: record.publicDebug.stages, primaryFailure: record.publicDebug.primaryFailure,
          cleanupFailure: record.publicDebug.cleanupFailure, dockerState: record.publicDebug.dockerState,
          workloadLaunched: Boolean(record.containerId && record.expected && !record.expected.name.endsWith('-probe')),
        },
        owner: { uid, gid: process.getgid?.() ?? 0 },
        dependencies: { ...fs.promises, resolveIdentity: () => ({ uid, gid: process.getgid?.() ?? 0 }) },
      };
      publicArtifacts.set(record.invocationId, { artifact, collectionFailed });
      try { await preservePublicEnclaveArtifacts(artifact); } catch (error) {
        diagnostic?.fail('cleanup', error, true, 'retention-failed');
        record.publicDebug.stage = 'retention';
        record.publicDebug.failure = 'retention-failed';
        journal.write(record);
        throw error;
      }
      if (collectionFailed) throw new Error('Public Docker diagnostic source requires recovery');
      record.publicDebug.pending = false;
      record.publicDebug.retained = true;
      journal.write(record);
    }
    // A crash between mount(2) and journal update is reconciled using the
    // unique source name and exact restrictive mount/capacity, never a path alone.
    if (diagnostic) await diagnostic.check('cleanup', () => cleanupDockerHostStorage(record), true);
    else await cleanupDockerHostStorage(record);
    journal.remove(record);
  }

  return cleanup;
}
