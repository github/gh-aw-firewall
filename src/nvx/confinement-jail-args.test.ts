import { buildNvxJailArguments } from './confinement-jail-args';
import { validateNvxConfinementPaths } from './confinement-path-policy';

const RUN_ID = 'a'.repeat(32);

function paths(shareRoots: readonly {
  source: string;
  jailPath: string;
  mode: 'ro' | 'rw';
}[] = []) {
  return validateNvxConfinementPaths({
    nvxRoot: `/var/lib/awf-nvx/trusted-artifacts/run-${RUN_ID}`,
    runDirectory: `/var/lib/awf-nvx/runs/${RUN_ID}`,
    systemReadOnlyPaths: ['/usr'],
    shareRoots,
  });
}

function build(shareRoots?: Parameters<typeof paths>[0]) {
  return buildNvxJailArguments({
    paths: paths(shareRoots),
    identity: { uid: 1000, gid: 1001 },
    setpriv: '/usr/bin/setpriv',
    openvmmArguments: ['--paused'],
  });
}

describe('NVX confinement jail arguments', () => {
  it('builds the seccomp and privilege-drop chain without caller mount capabilities', () => {
    const result = build();

    expect(result.allowCallerMount).toBe(false);
    expect(result.confinementPolicy.capabilities.effective).toBe('0000000000000000');
    expect(result.jailArguments).toEqual(expect.arrayContaining([
      '--dev-bind', '/dev/kvm', '/dev/kvm',
      '--ro-bind', '/usr', '/usr',
      '--clearenv',
      '--no-new-privs',
      '--bounding-set=-all',
      '/usr/bin/python3',
      '/run/openvmm-seccomp.bpf',
      '/opt/awf-nvx/openvmm',
      '--paused',
    ]));
    expect(result.jailArguments.find((argument) => argument.includes('import ctypes')))
      .toContain('PR_SET_SECCOMP');
  });

  it('adds requested share mounts and only the setuid/setgid capabilities', () => {
    const result = build([{
      source: '/workspace',
      jailPath: '/mnt/awf-nvx-shares/workspace',
      mode: 'rw',
    }]);

    expect(result.allowCallerMount).toBe(true);
    expect(result.jailArguments).toEqual(expect.arrayContaining([
      '--bind', '/workspace', '/mnt/awf-nvx-shares/workspace',
      '--inh-caps=-all,+setgid,+setuid',
      '--bounding-set=-all,+setgid,+setuid',
      '--ambient-caps=-all,+setgid,+setuid',
    ]));
    expect(result.confinementPolicy.capabilities.effective).toBe('00000000000000c0');
  });
});
