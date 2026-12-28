import * as path from 'path';
import { isPathWithin } from './path-containment';

describe('isPathWithin', () => {
  it('accepts equal paths and descendants', () => {
    expect(isPathWithin('/a/b', '/a/b')).toBe(true);
    expect(isPathWithin('/a/b', '/a/b/c/d')).toBe(true);
    expect(isPathWithin('/', '/a')).toBe(true);
  });

  it('rejects siblings that share a string prefix', () => {
    expect(isPathWithin('/a/b', '/a/bc')).toBe(false);
    expect(isPathWithin('/a/b', '/a/b-other/c')).toBe(false);
  });

  it('rejects ancestors and unrelated paths', () => {
    expect(isPathWithin('/a/b', '/a')).toBe(false);
    expect(isPathWithin('/a/b', '/c')).toBe(false);
  });

  it('treats traversal segments lexically', () => {
    expect(isPathWithin('/a/b', '/a/b/../c')).toBe(false);
    expect(isPathWithin('/a/b', '/a/b/c/../d')).toBe(true);
    expect(isPathWithin('/a/b', '/a/b/..logs')).toBe(true);
  });

  it('ignores trailing separators', () => {
    expect(isPathWithin('/a/b/', '/a/b/c')).toBe(true);
    expect(isPathWithin('/a/b', `/a/b${path.sep}`)).toBe(true);
  });

  it('is directional: parent first, child second', () => {
    expect(isPathWithin('/a/b/c', '/a/b')).toBe(false);
  });

  it('does not follow symlinks', () => {
    // Containment is purely lexical; canonicalization is the caller's responsibility.
    expect(isPathWithin('/real/root', '/link/to/root/file')).toBe(false);
  });
});
