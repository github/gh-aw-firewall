import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildNvxOneShotArguments } from '../../src/nvx/one-shot-arguments';
import type { NvxOneShotExecutionRequest } from '../../src/nvx/one-shot-adapter';
import type { NvxLiveMount } from '../../src/nvx/live-mount-policy';

// Opt in with an extracted, unmodified v0.1.0-dev.5597d33c7432 release.
const packageRoot = process.env.AWF_NVX_PACKAGE_ROOT;
const releaseContract = packageRoot === undefined ? describe.skip : describe;
const OPENVMM_REVISION = 'a3e4afb6dec1c655b39c510dd3211fa64044f09c';

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function shellWords(command: string): string[] {
  return JSON.parse(execFileSync('python3', [
    '-c', 'import json,shlex,sys; print(json.dumps(shlex.split(sys.argv[1])))',
    command,
  ], { encoding: 'utf8' })) as string[];
}

releaseContract('pinned real NVX release launch contract', () => {
  let root: string;
  let request: NvxOneShotExecutionRequest;
  let shares: NvxLiveMount[];
  let distroUuid: string;

  beforeAll(() => {
    const release = path.resolve(packageRoot!);
    const source = JSON.parse(fs.readFileSync(path.join(release, 'SOURCE-MANIFEST.json'), 'utf8'));
    expect(source.openvmm.source_revision).toBe(OPENVMM_REVISION);
    expect(sha256(path.join(release, 'bin', 'openvmm')))
      .toBe('58c1d46bf300ef1e381cc9c8fb2d11346606f1e7ce828663597a84b368ac5a0f');
    const provenance = JSON.parse(fs.readFileSync(path.join(release, 'provenance', 'nvx.provenance.json'), 'utf8'));
    expect(provenance.target).toBe('x86_64-unknown-linux-musl');
    expect(provenance.executable_sha256).toBe('5c0248f022cfab5e22564810932feb82fd9454f4a4f2cf2af83b2743f5ff5ddc');
    expect(sha256(path.join(release, 'bin', 'nvx'))).toBe(provenance.executable_sha256);
    expect(sha256(path.join(release, 'SOURCE-MANIFEST.json')))
      .toBe('5f28ea317677e6d1ae04c3b9d3773bf60497b6f2b1dc27d1a9c29edb554e6bf3');
    const sums = fs.readFileSync(path.join(release, 'SHA256SUMS'), 'utf8').trim().split('\n');
    for (const line of sums) {
      const match = /^([a-f0-9]{64})\s+\*?(.+)$/.exec(line);
      expect(match).not.toBeNull();
      const file = path.resolve(release, match![2]);
      expect(file.startsWith(`${release}${path.sep}`)).toBe(true);
      expect(sha256(file)).toBe(match![1]);
    }
    const guest = path.join(release, 'guest');
    const manifestPath = path.join(guest, 'ubuntu-distro.erofs.manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    distroUuid = manifest.uuid;
    expect(distroUuid).toBe('2ef3593b-e912-f372-47cd-b3951ae7f0cf');
    expect(sha256(path.join(guest, 'ubuntu-distro.erofs'))).toBe(manifest.artifact_sha256);

    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nvx-release-contract-'));
    const distro = path.join(root, 'distro.erofs');
    const scratch = path.join(root, 'scratch.ext4');
    fs.copyFileSync(path.join(guest, 'ubuntu-distro.erofs'), distro, fs.constants.COPYFILE_FICLONE);
    fs.copyFileSync(path.join(guest, 'ubuntu-smoke-scratch.ext4'), scratch, fs.constants.COPYFILE_FICLONE);
    const first = path.join(root, 'first share');
    const second = path.join(root, 'second');
    fs.mkdirSync(path.join(first, 'secret'), { recursive: true });
    fs.mkdirSync(second);
    fs.writeFileSync(path.join(first, 'secret', 'allowed'), 'visible\n');
    fs.writeFileSync(path.join(second, 'writable'), 'writable\n');
    fs.writeFileSync(path.join(root, 'single-file'), 'one file\n');
    shares = [
      {
        tag: 'first', guestTarget: '/workspace', hostPath: first, mode: 'ro',
        deniedPaths: [path.join(first, 'secret')],
        allowedPaths: [path.join(first, 'secret', 'allowed')], writablePaths: [],
      },
      {
        tag: 'second', guestTarget: '/output', hostPath: second, mode: 'rw',
        deniedPaths: [], allowedPaths: [], writablePaths: [path.join(second, 'writable')],
      },
    ];
    request = {
      nvxRoot: release,
      filesystem: {
        runDirectory: root, manifestPath: path.join(root, 'manifest.json'), sourceDateEpoch: 0,
        layers: [{
          role: 'distro', path: distro, uuid: distroUuid, sha256: manifest.artifact_sha256,
          sourceManifestSha256: sha256(manifestPath), sourceEntries: 0, excludedPaths: [],
        }],
        scratch: {
          path: scratch, uuid: '00000000-0000-4000-8000-000000000001',
          sizeBytes: fs.statSync(scratch).size, uid: 65534, gid: 65534,
        },
      },
      entrypoint: '/bin/true', args: ['--version'], hostname: 'awf-nvx',
      workloadUid: 65534, workloadGid: 65534,
      memoryMib: 512, memoryMaxBytes: 268435456, pidsMax: 17,
      network: {
        guestAddress: '172.30.0.2/24',
        egressAllow: ['172.30.0.10/32:tcp:3128'],
        egressDeny: ['169.254.169.254/32'],
      },
    };
  }, 120_000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  test('supports separate workload gate and JSON status descriptors', () => {
    const help = execFileSync(path.join(request.nvxRoot, 'bin', 'nvx'), ['sandbox', '--help'], { encoding: 'utf8' });
    expect(help).toContain('--json-status-fd FD');
    expect(help).toContain('--block-fd FD');
  });

  test.each(['no mount', 'single directory', 'multiple directories with policies', 'single file'])(
    '%s boots through the control console in the real nvx dry-run',
    (name) => {
      const mounts = name === 'no mount' ? [] :
        name === 'single directory' ? [shares[0]] :
          name === 'multiple directories with policies' ? shares :
            [{
              tag: 'file', guestTarget: '/input', hostPath: path.join(root, 'single-file'),
              mode: 'ro' as const, file: true, deniedPaths: [], allowedPaths: [], writablePaths: [],
            }];
      const execution = { ...request, mounts };
      const launcher = path.join(request.nvxRoot, 'bin', 'nvx');
      const output = execFileSync(launcher, [
        ...buildNvxOneShotArguments(execution), '--dry-run',
      ], {
        encoding: 'utf8', timeout: 30_000,
        // The checkout's TMPDIR can exceed the AF_UNIX control socket path limit.
        env: { ...process.env, TMPDIR: '/tmp' },
      });
      const commands = output.split('\n').filter((line) => line.startsWith('>> '));
      expect(commands).toHaveLength(1);
      const [binary, ...actual] = shellWords(commands[0].slice(3));
      expect(binary).toBe(path.join(path.resolve(packageRoot!), 'bin', 'openvmm'));
      const values = (flag: string) => actual.flatMap((arg, i) => arg === flag ? [actual[i + 1]] : []);
      const kernel = values('--cmdline')[0];
      expect(kernel).toContain('nvx_mode=managed');
      expect(kernel).not.toMatch(/nvx_(entrypoint|arg)=/);
      expect(kernel).toContain('nvx_identity=65534:65534');
      expect(kernel).toContain(`erofs:${distroUuid}`);
      expect(actual).toContain('--microvm-control-console');
      expect(actual).toContain('--microvm-control-auth-stdin');
      expect(values('--microvm-sandbox-block')).toEqual([
        expect.stringMatching(/^distro:file:.+,ro$/),
        expect.stringMatching(/^scratch:file:[^,]+$/),
      ]);
      expect(values('--network-egress')).toEqual(['deny']);
      expect(values('--network-ingress')).toEqual(['deny']);
      expect(values('--host-loopback')).toEqual(['deny']);
      expect(values('--cpu-profile')).toEqual(['host']);
      for (const mount of mounts) expect(output).toContain(mount.hostPath);
    },
    30_000,
  );
});
