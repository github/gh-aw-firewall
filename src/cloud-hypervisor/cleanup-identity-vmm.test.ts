import { type CleanupRecord, validateRecord } from './cleanup-identity';

function validateAcl(fields: Record<string, unknown>): void {
  const record: CleanupRecord = {
    version: 1,
    runId: 'test',
    owner: {
      pid: 42, startTime: '123', executable: '/bin/node',
      executableIdentity: { device: '1', inode: '2' },
      uid: 1000, gid: 1000, networkNamespace: 'net:[1]',
    },
    cloudHypervisorBinary: '/bin/cloud-hypervisor',
    paths: {
      runDirectory: '/runs/test',
      cgroupPath: '/cgroups/test',
      virtiofsdShareDirectory: '/shares/test',
    },
    identities: {},
    processes: {},
    mounts: [],
    updatedAt: '2026-01-01T00:00:00Z',
    vmmIdentity: {
      state: 'pending',
      name: `awfvmm-${'a'.repeat(20)}`,
      aclPaths: ['/dev/kvm'],
      ...fields,
    },
  };
  validateRecord(record, '/registry/test.json', '/registry');
}

describe('cleanup VMM device ACLs', () => {
  const baseline = ['user::rw-', 'user:42:rw-', 'group::rw-', 'mask::rw-', 'other::---'];

  it.each(['/dev/kvm', '/dev/net/tun'])('accepts %s in all ACL fields', (device) => {
    expect(() => validateAcl({
      aclPaths: [device],
      accessedAclPaths: [device],
      aclBaselines: { [device]: baseline },
      accessedAclBaselines: { [device]: baseline },
      aclTemporaryUids: { [device]: [42] },
      accessedAclTemporaryUids: { [device]: [42] },
    })).not.toThrow();
  });

  it.each([
    ['aclPaths', ['/dev/null']],
    ['accessedAclPaths', ['/dev/kvm', '/dev/null']],
    ['aclBaselines', { '/dev/null': baseline }],
    ['accessedAclBaselines', { '/dev/null': baseline }],
    ['aclTemporaryUids', { '/dev/null': [] }],
    ['accessedAclTemporaryUids', { '/dev/null': [] }],
  ] as const)('rejects an unsupported device in %s', (field, value) => {
    expect(() => validateAcl({
      ...(field === 'aclPaths' ? {} : { accessedAclPaths: ['/dev/kvm'] }),
      [field]: value,
    })).toThrow('cleanup VMM identity is malformed');
  });

  it('requires a baseline for empty temporary UID lists only on accessed devices', () => {
    const empty = { '/dev/kvm': [] };
    expect(() => validateAcl({ aclTemporaryUids: empty })).not.toThrow();
    expect(() => validateAcl({
      accessedAclPaths: ['/dev/kvm'],
      accessedAclTemporaryUids: empty,
    })).toThrow('cleanup VMM identity is malformed');
  });
});
