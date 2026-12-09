import * as path from 'path';

export function normalizeRelative(value: string): string {
  return value.split(path.sep).join('/');
}

export function assertContained(root: string, candidate: string, label: string): void {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${label} escapes ${root}: ${candidate}`);
  }
}

export function assertSafeRunId(runId: string): void {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(runId)) {
    throw new Error(`Unsafe microVM workspace run id: ${runId}`);
  }
}

export function assertDebugfsOperand(value: string, label: string): void {
  if (/[\s"'\\;`\r\n]/.test(value)) {
    throw new Error(`microVM ${label} is unsafe for debugfs commands: ${value}`);
  }
}
