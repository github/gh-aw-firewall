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
    nvxArguments: ['sandbox', 'run', '--json-status-fd', '8', '--block-fd', '9'],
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
      '--clear-groups',
    ]));
    expect(result.jailArguments.slice(-7)).toEqual([
      '/opt/awf-nvx/bin/nvx', 'sandbox', 'run', '--json-status-fd', '8', '--block-fd', '9',
    ]);
    expect(result.jailArguments.find((argument) => argument.includes('import ctypes')))
      .toContain('PR_SET_SECCOMP');
  });

  it('pins checked images to separate mounts and checks the mounted identities before exec', () => {
    const args = build().jailArguments;
    const index = args.indexOf('/proc/self/fd/6');
    expect(args.slice(index - 1, index + 5)).toEqual([
      '--ro-bind', '/proc/self/fd/6', '/run/awf-images/distro.erofs',
      '--bind', '/proc/self/fd/7', '/run/awf-images/scratch.ext4',
    ]);
    const wrapper = args[args.indexOf('/usr/bin/python3') + 2];
    expect(wrapper).toContain('os.path.samefile(6, "/run/awf-images/distro.erofs") or sys.exit');
    expect(wrapper).toContain('os.path.samefile(7, "/run/awf-images/scratch.ext4") or sys.exit');
  });

  it('creates traversable artifact parents before binding files for the unprivileged supervisor', () => {
    const args = build().jailArguments;
    const start = args.indexOf('/opt/awf-nvx');
    expect(args.slice(start - 1, start + 5)).toEqual([
      '--dir', '/opt/awf-nvx', '--dir', '/opt/awf-nvx/bin', '--dir', '/opt/awf-nvx/guest',
    ]);
    expect(start).toBeLessThan(args.indexOf('/opt/awf-nvx/bin/nvx'));
  });

  it.each([
    ['ro', '--ro-bind'],
    ['rw', '--bind'],
  ] as const)('adds %s share mounts and only the setuid/setgid capabilities', (mode, bindFlag) => {
    const result = build([{
      source: '/workspace',
      jailPath: '/mnt/awf-nvx-shares/workspace',
      mode,
    }]);
    const args = result.jailArguments;
    const shareIndex = args.indexOf('/workspace');
    const systemIndex = args.indexOf('/usr');

    expect(args.slice(shareIndex - 1, shareIndex + 2)).toEqual([
      bindFlag, '/workspace', '/mnt/awf-nvx-shares/workspace',
    ]);
    expect(args.slice(systemIndex - 1, systemIndex + 2)).toEqual([
      '--ro-bind', '/usr', '/usr',
    ]);
    expect(result.allowCallerMount).toBe(true);
    expect(args).toEqual(expect.arrayContaining([
      '--inh-caps=-all,+setgid,+setuid',
      '--bounding-set=-all,+setgid,+setuid',
      '--ambient-caps=-all,+setgid,+setuid',
    ]));
    expect(result.confinementPolicy.capabilities.effective).toBe('00000000000000c0');
  });
});
