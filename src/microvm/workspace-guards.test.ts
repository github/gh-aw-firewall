import * as path from 'path';
import {
  assertContained,
  assertDebugfsOperand,
  assertSafeRunId,
  normalizeRelative,
} from './workspace-guards';

describe('microVM workspace guards', () => {
  it('normalizes relative paths to forward slashes', () => {
    expect(normalizeRelative(['directory', 'file'].join(path.sep)))
      .toBe('directory/file');
  });

  it('rejects paths outside their safety root', () => {
    expect(() => assertContained('/workspace', '/workspace/../outside', 'candidate'))
      .toThrow(/escapes/);
    expect(() => assertContained('/workspace', '/workspace/inside', 'candidate'))
      .not.toThrow();
  });

  it('accepts only safe run identifiers and debugfs operands', () => {
    expect(() => assertSafeRunId('run-123')).not.toThrow();
    expect(() => assertSafeRunId('../run')).toThrow(/Unsafe/);
    expect(() => assertDebugfsOperand('/tmp/workspace', 'path')).not.toThrow();
    expect(() => assertDebugfsOperand('/tmp/work space', 'path')).toThrow(/unsafe/);
  });
});
