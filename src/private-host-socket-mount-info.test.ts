import {
  contains, decodeMountPath, INSPECTABLE_FILESYSTEMS, overlaps, parseSocketMountInfo, PRIVATE_FILESYSTEMS,
} from './private-host-socket-mount-info';

describe('private host socket mount information', () => {
  test.each([
    ['/private', '/private', true, true],
    ['/private', '/private/socket', true, true],
    ['/private/socket', '/private', false, true],
    ['/private', '/private-sibling', false, false],
  ])('preserves path boundaries for %s and %s', (parent, child, contained, overlapping) => {
    expect(contains(parent, child)).toBe(contained);
    expect(overlaps(parent, child)).toBe(overlapping);
  });

  test('decodes kernel octal escapes once and leaves other text unchanged', () => {
    expect(decodeMountPath('/private\\040socket\\011tab\\012line\\134slash')).toBe('/private socket\ttab\nline\\slash');
    expect(decodeMountPath('/literal\\134040\\999\\04')).toBe('/literal\\040\\999\\04');
  });

  test('parses escaped paths, propagation fields, and overlay backing options', () => {
    expect(parseSocketMountInfo(
      '1 0 8:1 /private\\040socket /alias\\011path rw shared:2 master:1 - ext4 /dev/root rw\n'
      + '2 1 0:2 / / rw - overlay overlay rw,lowerdir=/lower\\040path,upperdir=/upper,workdir=/work\n',
    )).toEqual([
      {
        device: '8:1', root: '/private socket', mountPoint: '/alias\tpath', filesystem: 'ext4',
        propagation: ['shared:2', 'master:1'], superOptions: ['rw'],
      },
      {
        device: '0:2', root: '/', mountPoint: '/', filesystem: 'overlay',
        propagation: [], superOptions: ['rw', 'lowerdir=/lower\\040path', 'upperdir=/upper', 'workdir=/work'],
      },
    ]);
  });

  test.each([
    '', ' \n ', 'uninspectable',
    '1 0 8:1 / / - ext4 /dev/root rw',
    '1 0 8:1 / / rw ext4 /dev/root rw',
    '1 0 8:1 / / rw - ext4 /dev/root',
    '1 0 invalid / / rw - ext4 /dev/root rw',
  ])('rejects an uninspectable mount table: %j', text => {
    expect(() => parseSocketMountInfo(text)).toThrow('uninspectable mount table');
  });

  test.each([
    '1 0 8:1 relative /mount rw - ext4 /dev/root rw',
    '1 0 8:1 / relative rw - ext4 /dev/root rw',
    '1 0 0:5 net:[1234] relative rw - nsfs nsfs rw',
  ])('rejects invalid filesystem paths: %s', text => {
    expect(() => parseSocketMountInfo(text)).toThrow('invalid mount path');
  });

  test('accepts namespace handles without allowing their filesystem for host inspection', () => {
    expect(parseSocketMountInfo('2 1 0:5 net:[1234] /run/docker/netns/id rw - nsfs nsfs rw')[0].root)
      .toBe('net:[1234]');
    expect(INSPECTABLE_FILESYSTEMS.has('nsfs')).toBe(false);
  });

  test('keeps private filesystems narrow and excludes opaque filesystems from inspection', () => {
    expect([...PRIVATE_FILESYSTEMS]).toEqual(['ext4', 'xfs', 'tmpfs']);
    for (const filesystem of PRIVATE_FILESYSTEMS) expect(INSPECTABLE_FILESYSTEMS.has(filesystem)).toBe(true);
    for (const filesystem of ['overlay', 'nfs', 'fuse', 'unknown']) {
      expect(INSPECTABLE_FILESYSTEMS.has(filesystem)).toBe(false);
    }
  });
});
