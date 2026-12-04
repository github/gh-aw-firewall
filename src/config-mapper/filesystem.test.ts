import { mapFilesystemConfig } from './filesystem';

describe('mapFilesystemConfig', () => {
  it('passes filesystem arrays through without copying them', () => {
    const allowWrite = ['/workspace'];
    const privateHostSocketDirs = ['/run/private'];
    const result = mapFilesystemConfig({ allowWrite, privateHostSocketDirs });
    expect(result.filesystemAllowWrite).toBe(allowWrite);
    expect(result.privateHostSocketDir).toBe(privateHostSocketDirs);
  });

  it('preserves empty filesystem boundaries', () => {
    expect(mapFilesystemConfig({ allowWrite: [], privateHostSocketDirs: [] })).toStrictEqual({
      filesystemAllowWrite: [],
      privateHostSocketDir: [],
    });
  });

  it.each([undefined, {}])('keeps absent boundaries undefined (%j)', (config) => {
    expect(mapFilesystemConfig(config)).toStrictEqual({
      filesystemAllowWrite: undefined,
      privateHostSocketDir: undefined,
    });
  });
});
