import { mapChrootConfig } from './chroot';

describe('mapChrootConfig', () => {
  it('maps identity fields and stringifies IDs including zero', () => {
    expect(mapChrootConfig({
      binariesSourcePath: '/runner-bin',
      identity: { home: '/home/runner', user: 'runner', uid: 0, gid: 1001 },
    })).toStrictEqual({
      chrootBinariesSourcePath: '/runner-bin',
      chrootIdentityHome: '/home/runner',
      chrootIdentityUser: 'runner',
      chrootIdentityUid: '0',
      chrootIdentityGid: '1001',
    });
  });

  it.each([undefined, {}, { identity: {} }])('keeps absent identity fields undefined (%j)', (config) => {
    expect(mapChrootConfig(config)).toStrictEqual({
      chrootBinariesSourcePath: undefined,
      chrootIdentityHome: undefined,
      chrootIdentityUser: undefined,
      chrootIdentityUid: undefined,
      chrootIdentityGid: undefined,
    });
  });
});
