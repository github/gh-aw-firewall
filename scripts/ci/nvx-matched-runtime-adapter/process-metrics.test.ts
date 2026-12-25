import { readProcessTreeMetrics } from './process-metrics';

jest.mock('fs', () => {
  const files: Record<string, string> = {
    '/proc/10/stat': '10 (root) S 1',
    '/proc/20/stat': '20 (child) S 10',
    '/proc/30/stat': '30 (grandchild) S 20',
    '/proc/40/stat': '40 (unrelated) S 1',
    '/proc/10/status': 'VmRSS: 1024 kB',
    '/proc/20/status': 'VmRSS: 512 kB',
    '/proc/30/status': 'VmRSS: 2048 kB',
    '/proc/40/status': 'VmRSS: 4096 kB',
  };
  return {
    readdirSync: () => ['30', '20', '10', '40', 'self'],
    readFileSync: (file: string) => files[file],
  };
});

it('counts only the root and its descendants even when children appear before parents', () => {
  expect(readProcessTreeMetrics(10)).toEqual({ peakPids: 3, peakMemoryMiB: 3.5 });
});
