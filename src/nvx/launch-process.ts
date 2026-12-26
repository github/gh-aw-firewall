import type { ChildProcess } from 'child_process';
import type { Readable, Writable } from 'stream';

export type NvxLaunchChild = Omit<ChildProcess, 'stdio'> & {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  stdio: [
    Writable | null,
    Readable | null,
    Readable | null,
    Writable | null,
    Readable | null,
    Writable | null,
    null,
    null,
    Readable | null,
    Writable | null,
  ];
};

export function waitForExit(child: NvxLaunchChild): Promise<{
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }));
  });
}

export async function rejectOnExit(
  exit: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>,
  context: string,
): Promise<never> {
  const result = await exit;
  throw new Error(
    `NVX launcher exited ${context}: code=${String(result.exitCode)} signal=${String(result.signal)}`,
  );
}
