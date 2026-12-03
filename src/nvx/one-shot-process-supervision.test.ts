import { EventEmitter } from 'events';
import { runNvxProcess } from './one-shot-process';

const mockSpawn = jest.fn();
const mockReadDirectory = jest.fn<Promise<string[]>, [string]>();
const mockReadStat = jest.fn<Promise<string>, [string, string]>();

jest.mock('child_process', () => ({
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));
jest.mock('fs', () => ({
  promises: {
    readdir: (directory: string) => mockReadDirectory(directory),
    readFile: (filename: string, encoding: string) => mockReadStat(filename, encoding),
  },
}));

describe('NVX exited process-group supervision', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    jest.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'linux' });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it.each(['ENOENT', 'ESRCH'])(
    'still kills descendants when a proc entry disappears with %s',
    async (code) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 42,
        stdout: null,
        stderr: null,
        kill: jest.fn(() => true),
      });
      mockSpawn.mockReturnValue(child);
      mockReadDirectory.mockResolvedValue(['self', '123', '124']);
      mockReadStat
        .mockRejectedValueOnce(Object.assign(new Error('Process disappeared'), { code }))
        .mockResolvedValueOnce('124 (descendant) S 1 42 0');
      const kill = jest.spyOn(process, 'kill').mockReturnValue(true);
      const controller = new AbortController();
      const completion = runNvxProcess({
        command: 'launcher',
        args: [],
        cwd: process.cwd(),
        env: {},
        abortSignal: controller.signal,
        onStdout: async () => {},
        onStderr: async () => {},
      });

      controller.abort();
      child.emit('exit', 0, null);
      expect(mockReadDirectory).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(2_000);

      await expect(completion).resolves.toEqual({
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: true,
      });
      expect(mockReadDirectory).toHaveBeenCalledWith('/proc');
      expect(mockReadStat.mock.calls).toEqual([
        ['/proc/123/stat', 'utf8'],
        ['/proc/124/stat', 'utf8'],
      ]);
      expect(kill.mock.calls).toEqual([[-42, 'SIGTERM'], [124, 'SIGKILL']]);
    },
  );
});
