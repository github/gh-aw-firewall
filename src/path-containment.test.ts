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
    const fs = jest.requireActual<typeof import('fs')>('fs');
    const os = jest.requireActual<typeof import('os')>('os');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-path-containment-'));
    try {
      const parent = path.join(root, 'parent');
      const outside = path.join(root, 'outside');
      fs.mkdirSync(parent);
      fs.mkdirSync(outside);
      const linkIntoParent = path.join(outside, 'into-parent');
      const linkOutOfParent = path.join(parent, 'out-of-parent');
      fs.symlinkSync(parent, linkIntoParent);
      fs.symlinkSync(outside, linkOutOfParent);

      expect(isPathWithin(parent, linkIntoParent)).toBe(false);
      expect(isPathWithin(fs.realpathSync(parent), fs.realpathSync(linkIntoParent))).toBe(true);
      expect(isPathWithin(parent, linkOutOfParent)).toBe(true);
      expect(isPathWithin(fs.realpathSync(parent), fs.realpathSync(linkOutOfParent))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
