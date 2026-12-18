import * as fs from 'fs';
import * as path from 'path';
import { useCleanupTestDir, useTempDir } from './docker-test-fixtures.test-utils';

describe('temporary directory fixtures', () => {
  const mock = jest.fn();
  beforeEach(() => {
    mock.mockClear();
    mock();
  });

  describe('default reset', () => {
    let getDir: () => string;
    afterEach(() => {
      expect(fs.existsSync(getDir())).toBe(false);
    });
    ({ getDir } = useTempDir());

    it('clears mocks and creates a directory with the default prefix', () => {
      expect(mock).not.toHaveBeenCalled();
      expect(path.basename(getDir())).toMatch(/^awf-test-/);
      fs.mkdirSync(path.join(getDir(), 'nested'));
    });
  });

  describe('no reset', () => {
    const { getDir } = useTempDir('custom-', null);

    it('preserves mock calls', () => {
      expect(mock).toHaveBeenCalledTimes(1);
      expect(path.basename(getDir())).toMatch(/^custom-/);
    });
  });

  describe('cleanup fixture', () => {
    const { getDir } = useCleanupTestDir(() => mock(getDir()));

    it('runs the custom reset after creating the cleanup directory', () => {
      expect(mock).toHaveBeenCalledTimes(2);
      expect(mock).toHaveBeenLastCalledWith(getDir());
      expect(path.basename(getDir())).toMatch(/^awf-.{6}$/);
    });
  });
});
