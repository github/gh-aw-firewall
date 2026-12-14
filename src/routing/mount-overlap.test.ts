import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { normalizeForOverlap, pathsOverlap } from './mount-overlap';

it('resolves a symlinked ancestor before comparing paths that do not exist yet', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-overlap-'));
  try {
    const target = path.join(root, 'target');
    const alias = path.join(root, 'alias');
    fs.mkdirSync(target);
    fs.symlinkSync(target, alias, 'dir');

    const candidate = normalizeForOverlap(path.join(alias, 'pending', 'input'));
    expect(pathsOverlap(candidate, normalizeForOverlap(path.join(target, 'pending')))).toBe(true);
    expect(pathsOverlap(candidate, normalizeForOverlap(path.join(target, 'other')))).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
