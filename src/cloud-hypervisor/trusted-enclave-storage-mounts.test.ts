import execa from 'execa';
import type { HostExecutorResourceJournal } from '../enclave/host-executor-resource-journal';
import { hostPreflightReason } from './host-preflight-progress';
import { ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE } from './trusted-enclave-storage';
import {
  ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE as mountProfile, mountStorageDirectory,
} from './trusted-enclave-storage-mounts';

jest.mock('execa');

describe('trusted storage directory mounts', () => {
  const tools = { mount: '/trusted/mount' };
  const directory = '/trusted/storage/child';
  const command = execa as unknown as jest.Mock;
  const strategies = [
    { isolateHostStorage: true, executable: true },
    { isolateHostStorage: true, executable: false },
    { isolateHostStorage: false, executable: true },
    { isolateHostStorage: false, executable: false },
  ];

  afterEach(() => command.mockReset());

  it('preserves the frozen storage profile export through the facade', () => {
    expect(ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE).toBe(mountProfile);
    expect(Object.isFrozen(mountProfile)).toBe(true);
  });

  it.each(strategies)('journals and hardens a directory (%j)', async ({ isolateHostStorage, executable }) => {
    const events: string[] = [];
    const journal = {
      prepareStorageMount: jest.fn(async () => { events.push('prepare'); }),
      captureStorageMount: jest.fn(async () => { events.push('capture'); }),
    } as unknown as HostExecutorResourceJournal;
    command.mockImplementation(async () => {
      events.push('mount');
      return { exitCode: 0, stderr: '' };
    });
    await mountStorageDirectory({ directory, isolateHostStorage, executable, journal, tools });
    const execution = executable ? 'exec' : 'noexec';
    expect(command.mock.calls.map(([, args]) => args)).toEqual([
      isolateHostStorage
        ? ['-t', 'tmpfs', '-o',
          `size=${mountProfile.writableStorageBytes},mode=0711,uid=0,gid=0,nosuid,nodev,${execution}`,
          'awf-enclave-invocation', directory]
        : ['--bind', directory, directory],
      ['-o', `remount,bind,rw,nosuid,nodev,${execution}`, directory],
    ]);
    expect(journal.prepareStorageMount).toHaveBeenCalledWith(directory);
    expect(journal.captureStorageMount).toHaveBeenCalledWith();
    expect(events).toEqual(['prepare', 'mount', 'capture', 'mount']);
  });

  it.each(strategies.flatMap((strategy) =>
    ['prepare', 'mount', 'capture', 'remount'].map((failure) => ({ ...strategy, failure })),
  ))('stops after a $failure failure (isolated=$isolateHostStorage, exec=$executable)', async ({
    isolateHostStorage, executable, failure,
  }) => {
    const events: string[] = [];
    const error = new Error('storage operation failed');
    const record = (event: string) => {
      events.push(event);
      if (failure === event) throw error;
    };
    const journal = {
      prepareStorageMount: jest.fn(async () => record('prepare')),
      captureStorageMount: jest.fn(async () => record('capture')),
    } as unknown as HostExecutorResourceJournal;
    command.mockImplementation(async (_tool, args: string[]) => {
      const event = args[0] === '-o' ? 'remount' : 'mount';
      events.push(event);
      return { exitCode: failure === event ? 32 : 0, stderr: 'mount failed' };
    });
    const preparation = mountStorageDirectory({ directory, isolateHostStorage, executable, journal, tools });
    if (failure === 'prepare' || failure === 'capture') await expect(preparation).rejects.toBe(error);
    else {
      const caught = await preparation.catch((reason: unknown) => reason);
      expect(hostPreflightReason(caught)).toBe('command-failed');
    }
    const sequence = ['prepare', 'mount', 'capture', 'remount'];
    expect(events).toEqual(sequence.slice(0, sequence.indexOf(failure) + 1));
  });
});
