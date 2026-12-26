import { parseMountNamespaceInode, readCgroupPids } from './launch-cgroup';

describe('readCgroupPids', () => {
  it('reads cgroup.procs and preserves PID order and duplicates', async () => {
    const readFile = jest.fn().mockResolvedValue('42\r\n7\n42\n');
    await expect(readCgroupPids('/group', { readFile })).resolves.toEqual([42, 7, 42]);
    expect(readFile).toHaveBeenCalledWith('/group/cgroup.procs', 'utf8');
  });

  it.each([
    ['12x', 'Malformed'],
    ['0', 'Unsafe'],
    ['9007199254740992', 'Unsafe'],
  ])('rejects the entire list for invalid PID %s', async (pid, reason) => {
    await expect(readCgroupPids('/group', { readFile: async () => `42\n${pid}\n` }))
      .rejects.toThrow(`${reason} NVX cgroup PID: ${pid}`);
  });
});

describe('parseMountNamespaceInode', () => {
  it('preserves the exact inode string', () => {
    expect(parseMountNamespaceInode('mnt:[9007199254740993]')).toBe('9007199254740993');
  });

  it('rejects identities from other namespaces', () => {
    expect(() => parseMountNamespaceInode('pid:[42]')).toThrow('Malformed NVX mount namespace identity');
  });
});
