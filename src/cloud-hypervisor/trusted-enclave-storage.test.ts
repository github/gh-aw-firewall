import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import execa from 'execa';
import type { WrapperConfig } from '../types';
import {
  hostExecutorStorageDirectory, hostExecutorVmRunId,
} from '../enclave/host-executor-journal';
import type { HostExecutorResourceJournal } from '../enclave/host-executor-resource-journal';
import type { HostExecutorInvocationPlan, HostExecutorRunState } from '../enclave/host-executor-server';
import { CLOUD_HYPERVISOR_ENCLAVE_STORAGE_REQUIRED } from '../enclave/cloud-hypervisor-lifecycle';
import { createArtifactSnapshot, createCommonArtifactSnapshot } from './artifact-snapshot';
import {
  ProductionTrustedCloudHypervisorEnclaveStorageProvider, prepareTrustedInvocationStorage,
  prepareTrustedArtifactVerificationStorage, ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE,
  type TrustedEnclaveStorageHostDependencies,
} from './trusted-enclave-storage';
import { CLOUD_HYPERVISOR_ENCLAVE_RESOURCE_PROFILES as profiles } from './workload-profile';
import type { CloudHypervisorHostToolPaths } from './preflight';
import { HostPreflightReporter, hostPreflightReason, type HostPreflightProgress } from './host-preflight-progress';

jest.mock('execa');
jest.mock('./artifact-snapshot', () => ({
  ...jest.requireActual('./artifact-snapshot'),
  createArtifactSnapshot: jest.fn(), createCommonArtifactSnapshot: jest.fn(),
}));

const config = {} as WrapperConfig;
function host(overrides: Partial<TrustedEnclaveStorageHostDependencies> = {}): TrustedEnclaveStorageHostDependencies {
  return {
    platform: 'linux', arch: 'x64', uid: 0,
    environment: { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', ImageOS: 'ubuntu24' },
    readFile: jest.fn(async (file) => {
      if (file === '/etc/os-release') return 'ID=ubuntu\n';
      if (file === '/proc/self/status') return 'CapEff:\t0000000000200000\n';
      if (file === '/proc/filesystems') return 'nodev\ttmpfs\n';
      return 'cpu memory pids\n';
    }),
    lstat: jest.fn(async () => ({ isCharacterDevice: () => true })),
    openKvm: jest.fn(async () => undefined),
    access: jest.fn(async () => undefined), ...overrides,
  };
}

describe('production trusted enclave storage availability', () => {
  const unreadable = Object.assign(new Error('/private/SECRET\nBearer credential'), { code: 'EACCES' });
  const changedFile = (file: string, content: string) => {
    const original = host();
    return { readFile: async (candidate: string) => candidate === file ? content : original.readFile(candidate) };
  };
  const deniedFile = (file: string) => {
    const original = host();
    return { access: async (candidate: string, mode: number) => {
      if (candidate === file) throw unreadable;
      return original.access(candidate, mode);
    } };
  };

  it.each([
    { check: 'root', reason: 'requirement-not-met', override: { uid: 1000 } },
    { check: 'runner-eligibility', reason: 'platform-unsupported', override: { platform: 'darwin' } },
    { check: 'runner-eligibility', reason: 'architecture-unsupported', override: { arch: 'arm64' } },
    { check: 'runner-eligibility', reason: 'github-actions-required', override: { environment: {} } },
    { check: 'runner-eligibility', reason: 'runner-not-github-hosted', override: { environment: { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' } } },
    { check: 'runner-eligibility', reason: 'ubuntu-image-required', override: { environment: { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' } } },
    { check: 'ubuntu-distribution', reason: 'requirement-not-met', override: changedFile('/etc/os-release', 'ID=debian\n') },
    { check: 'mount-capability', reason: 'requirement-not-met', override: changedFile('/proc/self/status', 'CapEff:\t0000000000000000\n') },
    { check: 'mount-capability', reason: 'requirement-not-met', override: changedFile('/proc/self/status', 'CapEff:invalid\n') },
    { check: 'tmpfs-support', reason: 'requirement-not-met', override: changedFile('/proc/filesystems', 'nodev\tproc\n') },
    { check: 'kvm-access', reason: 'EACCES', override: deniedFile('/dev/kvm') },
    { check: 'kvm-device', reason: 'requirement-not-met', override: { lstat: async () => ({ isCharacterDevice: () => false }) } },
    { check: 'kvm-open', reason: 'EACCES', override: { openKvm: async () => { throw unreadable; } } },
    { check: 'cgroup-writable', reason: 'EACCES', override: deniedFile('/sys/fs/cgroup') },
    { check: 'cgroup-controllers', reason: 'requirement-not-met', override: changedFile('/sys/fs/cgroup/cgroup.controllers', 'cpu memory\n') },
    { check: 'ubuntu-distribution', reason: 'unknown', override: { readFile: async () => { throw new Error('unsupported SECRET'); } } },
  ])('identifies the real $check gate ($reason) before storage or gateway execution', async ({ check, reason, override }) => {
    const published: HostPreflightProgress[] = [];
    const dependencies = host(override);
    const provider = new ProductionTrustedCloudHypervisorEnclaveStorageProvider(dependencies);
    const prepare = jest.spyOn(provider, 'prepareRun');
    await expect(provider.assertAvailable(config, (value) => published.push(value)))
      .rejects.toThrow(CLOUD_HYPERVISOR_ENCLAVE_STORAGE_REQUIRED);
    const last = published[published.length - 1];
    const ids = last.checks.map((item) => item.id);
    expect(last).toEqual({
      schemaVersion: 1, scope: 'storage-admission',
      checks: ids.map((id, index) => ({
        id, result: index < ids.indexOf(check as typeof id) ? 'passed' : id === check ? 'failed' : 'not-attempted',
        reason: id === check ? reason : 'none',
      })),
    });
    expect(last.checks.some((item) => item.result === 'attempted')).toBe(false);
    expect(JSON.stringify(published)).not.toMatch(/private|SECRET|Bearer|credential/);
    expect(prepare).not.toHaveBeenCalled();
  });

  it.each(['/etc/os-release', '/proc/self/status', '/proc/filesystems', '/sys/fs/cgroup/cgroup.controllers'])(
    'reports failed prerequisite reads at their origin without disclosing %s', async (file) => {
      const original = host();
      const dependencies = host({ readFile: async (candidate) => {
        if (candidate === file) throw unreadable;
        return original.readFile(candidate);
      } });
      const publish = jest.fn();
      await expect(new ProductionTrustedCloudHypervisorEnclaveStorageProvider(dependencies).assertAvailable(config, publish))
        .rejects.toMatchObject({ cause: unreadable });
      const record = publish.mock.calls[publish.mock.calls.length - 1][0] as HostPreflightProgress;
      expect(record.checks.filter((check) => check.result === 'failed')).toHaveLength(1);
      expect(record.checks.find((check) => check.result === 'failed')?.reason).toBe('EACCES');
      expect(JSON.stringify(record)).not.toContain(file);
    },
  );

  it('admits only the supported GitHub-hosted Ubuntu KVM/cgroup-v2 root host', async () => {
    const dependencies = host();
    await expect(new ProductionTrustedCloudHypervisorEnclaveStorageProvider(dependencies).assertAvailable(config))
      .resolves.toBeUndefined();
    expect(dependencies.access).toHaveBeenCalledWith('/dev/kvm', 6);
    expect(dependencies.access).toHaveBeenCalledWith('/sys/fs/cgroup', 2);
    expect(dependencies.openKvm).toHaveBeenCalled();
  });

  it.each([
    { platform: 'darwin' }, { arch: 'arm64' }, { uid: 1000 },
    { environment: { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' } },
    { readFile: async () => 'ID=debian\n' },
    { readFile: async (file: string) => file === '/etc/os-release' ? 'ID=ubuntu\n' : 'cpu\n' },
    { access: async () => { throw new Error('KVM or writable cgroup unavailable'); } },
    { environment: { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' } },
    { readFile: async (file: string) => file === '/etc/os-release' ? 'ID=ubuntu\n' : 'CapEff:\t0000000000000000\n' },
    { lstat: async () => ({ isCharacterDevice: () => false }) },
    { openKvm: async () => { throw new Error('device policy blocks KVM'); } },
  ])('retains the exact unavailable/no-fallback admission error: %j', async (overrides) => {
    await expect(new ProductionTrustedCloudHypervisorEnclaveStorageProvider(host(overrides)).assertAvailable(config))
      .rejects.toThrow(CLOUD_HYPERVISOR_ENCLAVE_STORAGE_REQUIRED);
  });

  it.each([
    ['/proc/self/status', 'CapEff:\t0000000000000000\n'],
    ['/proc/filesystems', 'nodev\tproc\n'],
  ])('rejects missing mount prerequisite %s before opening KVM or creating storage', async (file, contents) => {
    const original = host();
    const dependencies = host({
      ...original,
      readFile: async (candidate) => candidate === file ? contents : original.readFile(candidate),
    });
    await expect(new ProductionTrustedCloudHypervisorEnclaveStorageProvider(dependencies).assertAvailable(config))
      .rejects.toThrow(CLOUD_HYPERVISOR_ENCLAVE_STORAGE_REQUIRED);
    expect(dependencies.openKvm).not.toHaveBeenCalled();
    expect(dependencies.access).not.toHaveBeenCalled();
  });
});

describe('invocation-wide kernel-enforced storage', () => {
  const tools = { mount: '/trusted/mount', umount: '/trusted/umount' } as CloudHypervisorHostToolPaths;
  const temporaryPaths: string[] = [];
  function createInvocationPlan(overrides: Partial<HostExecutorInvocationPlan> = {}): HostExecutorInvocationPlan {
    return {
      runId: 'a'.repeat(32), entryId: 'script', invocationId: 'b'.repeat(32), executorKind: 'script',
      invocationHostDir: '/private/SECRET/invocations/script/invocation',
      ...overrides,
    } as HostExecutorInvocationPlan;
  }
  function invocationStorageRoot(plan: HostExecutorInvocationPlan): string {
    return hostExecutorStorageDirectory(hostExecutorVmRunId(plan));
  }

  afterEach(async () => {
    jest.restoreAllMocks();
    (execa as unknown as jest.Mock).mockReset();
    await Promise.all(temporaryPaths.splice(0).map((temporaryPath) =>
      fs.rm(temporaryPath, { recursive: true, force: true })));
  });

  it('keeps invocation fixture overrides isolated and derives storage from the supplied identity', () => {
    const original = createInvocationPlan();
    const overrides = {
      runId: 'c'.repeat(32), entryId: 'agent', invocationId: 'd'.repeat(32), executorKind: 'agent' as const,
      invocationHostDir: '/private/invocations/agent/alternate',
    };
    const plan = createInvocationPlan(overrides);
    expect(plan).toEqual({ ...original, ...overrides });
    expect(createInvocationPlan()).toEqual(original);
    expect(createInvocationPlan()).not.toBe(original);
    for (const invocation of [original, plan]) {
      expect(invocationStorageRoot(invocation)).toBe(hostExecutorStorageDirectory(hostExecutorVmRunId(invocation)));
    }
    expect(invocationStorageRoot(plan)).not.toBe(invocationStorageRoot(original));
  });

  it('uses the dedicated host cap and root ownership without weakening mount or capacity checks', async () => {
    const plan = {
      runId: 'a'.repeat(32), entryId: 'script', invocationId: 'b'.repeat(32), executorKind: 'script',
      invocationHostDir: '/private/invocations/script/verification',
    } as HostExecutorInvocationPlan;
    const root = hostExecutorStorageDirectory(hostExecutorVmRunId(plan));
    const journal = {
      prepareStorage: jest.fn(), captureStorageDirectory: jest.fn(), prepareStorageMount: jest.fn(),
      captureStorageMount: jest.fn(), verifyStorage: jest.fn(), closeStorage: jest.fn(),
    } as unknown as HostExecutorResourceJournal;
    jest.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    jest.spyOn(fs, 'chown').mockResolvedValue(undefined);
    jest.spyOn(fs, 'lstat').mockResolvedValue({
      uid: 0, mode: 0o40711, isDirectory: () => true, isSymbolicLink: () => false,
    } as Awaited<ReturnType<typeof fs.lstat>>);
    jest.spyOn(fs, 'realpath').mockImplementation(async (file) => String(file));
    jest.spyOn(fs, 'stat').mockResolvedValue({ dev: 50 } as Awaited<ReturnType<typeof fs.stat>>);
    const capacity = ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE.writableStorageBytes;
    const statfs = jest.spyOn(fs, 'statfs').mockResolvedValue({
      type: 0x01021994n, blocks: BigInt(capacity / 4096), bsize: 4096n,
    } as Awaited<ReturnType<typeof fs.statfs>>);
    const table = [
      [root, '/', true], [plan.invocationHostDir, '/state', true],
      [`${root}/runs`, '/runs', true], [`${root}/cloud-hypervisor-rootfs`, '/cloud-hypervisor-rootfs', true],
      [`${root}/artifacts`, '/artifacts', false],
    ].map(([target, source, noexec], index) =>
      `${901 + index} 1 0:50 ${source} ${target} rw,nosuid,nodev${noexec ? ',noexec' : ''} - tmpfs awf-enclave-invocation rw\n`,
    ).join('');
    const read = jest.spyOn(fs, 'readFile').mockResolvedValue(table);
    (execa as unknown as jest.Mock).mockResolvedValue({ exitCode: 0, stderr: '' });
    const storage = await prepareTrustedArtifactVerificationStorage({} as HostExecutorRunState, plan, journal, tools);
    expect(execa).toHaveBeenCalledWith(tools.mount, [
      '-t', 'tmpfs', '-o', `size=${capacity},mode=0711,uid=0,gid=0,nosuid,nodev,noexec`,
      'awf-enclave-invocation', root,
    ], expect.anything());
    for (const [name, execution] of [
      ['artifacts', 'exec'], ['runs', 'noexec'], ['cloud-hypervisor-rootfs', 'noexec'],
    ]) {
      const directory = `${root}/${name}`;
      expect(execa).toHaveBeenCalledWith(tools.mount, ['--bind', directory, directory], expect.anything());
      expect(execa).toHaveBeenCalledWith(tools.mount,
        ['-o', `remount,bind,rw,nosuid,nodev,${execution}`, directory], expect.anything());
    }
    expect((execa as unknown as jest.Mock).mock.calls.filter(([, args]) => args[0] === '-t')).toHaveLength(1);
    expect(fs.chown).toHaveBeenCalledWith(`${root}/state`, 0, 0);
    await storage.dependencies.mountTmpfs!(plan.invocationHostDir, capacity, 0, 0, tools);
    await storage.dependencies.verifyStorage!(plan.invocationHostDir, capacity);
    expect(journal.verifyStorage).toHaveBeenCalled();
    await expect(storage.dependencies.mountTmpfs!(
      plan.invocationHostDir, capacity, profiles.script.uid, profiles.script.gid, tools,
    )).rejects.toThrow('identity mismatch');
    await expect(storage.dependencies.verifyStorage!(plan.invocationHostDir, profiles.script.writableStorageBytes))
      .rejects.toThrow('escape');
    statfs.mockResolvedValueOnce({
      type: 0x01021994n, blocks: BigInt(profiles.script.writableStorageBytes / 4096), bsize: 4096n,
    } as Awaited<ReturnType<typeof fs.statfs>>);
    await expect(storage.dependencies.verifyStorage!(plan.invocationHostDir, capacity)).rejects.toThrow('cap changed');
    read.mockResolvedValueOnce(table.replace(' - tmpfs', ' shared:19 - tmpfs'));
    await expect(storage.dependencies.verifyStorage!(plan.invocationHostDir, capacity))
      .rejects.toThrow('propagation is not private');
    await storage.close();
    expect(journal.closeStorage).toHaveBeenCalledWith(tools.umount);
  });

  it.each([
    'storage-ancestor', 'storage-parent', 'storage-root', 'storage-tmpfs',
    'storage-propagation-set', 'storage-propagation', 'storage-layout', 'storage-artifact-mount', 'storage-run-mounts',
  ].map((gate) => ({ gate, residual: '' })).concat(
    ['shared:19 ', 'master:19 ', 'shared:20 master:19 ', 'unbindable ', 'missing', 'duplicate']
      .map((residual) => ({ gate: 'storage-propagation', residual })),
  ).flatMap((testCase) => [true, false].map((isolateHostStorage) => ({ ...testCase, isolateHostStorage }))))(
    'identifies allocation gate $gate ($residual, isolated=$isolateHostStorage) without publishing a filesystem path',
    async ({ gate, residual, isolateHostStorage }) => {
    const plan = {
      runId: 'a'.repeat(32), entryId: 'script', invocationId: 'b'.repeat(32), executorKind: 'script',
      invocationHostDir: '/private/invocations/script/invocation',
    } as HostExecutorInvocationPlan;
    const root = hostExecutorStorageDirectory(hostExecutorVmRunId(plan));
    const failure = Object.assign(new Error('/private/SECRET\nBearer token'), { code: 'EPERM' });
    const journal = {
      prepareStorage: jest.fn(), captureStorageDirectory: jest.fn(),
      prepareStorageMount: jest.fn(), captureStorageMount: jest.fn(),
      verifyStorage: jest.fn(),
    } as unknown as HostExecutorResourceJournal;
    const paths: Record<string, string> = {
      'storage-parent': '/run/awf-cloud-hypervisor',
      'storage-root': '/run/awf-cloud-hypervisor/enclave-storage',
      'storage-layout': `${root}/state`, 'storage-run-mounts': `${root}/runs`,
    };
    jest.spyOn(fs, 'mkdir').mockImplementation(async (file) => {
      if (String(file) === paths[gate]) throw failure;
      return undefined;
    });
    jest.spyOn(fs, 'lstat').mockImplementation(async (file) => {
      if (gate === 'storage-ancestor' && file === '/run') throw failure;
      return { uid: 0, mode: 0o40711, isDirectory: () => true, isSymbolicLink: () => false } as Awaited<ReturnType<typeof fs.lstat>>;
    });
    jest.spyOn(fs, 'realpath').mockImplementation(async (file) => String(file));
    jest.spyOn(fs, 'chown').mockResolvedValue(undefined);
    jest.spyOn(fs, 'readFile').mockImplementation(async () => {
      if (gate === 'storage-propagation' && !residual) throw failure;
      const line = `901 1 0:50 / ${root} rw ${residual && !['missing', 'duplicate'].includes(residual) ? residual : ''}- tmpfs awf-enclave-invocation rw\n`;
      return residual === 'missing' ? '' : residual === 'duplicate' ? line + line : line;
    });
    (execa as unknown as jest.Mock).mockImplementation(async (_tool, args: string[]) => {
      if ((gate === 'storage-tmpfs' && args[0] === '-t')
        || (gate === 'storage-propagation-set' && args[0] === '--make-private')
        || (gate === 'storage-artifact-mount' && args.includes(`${root}/artifacts`))) throw failure;
      return { exitCode: 0, stderr: '' };
    });
    const publish = jest.fn();
    const prepare = isolateHostStorage ? prepareTrustedInvocationStorage : prepareTrustedArtifactVerificationStorage;
    const preparation = prepare({} as HostExecutorRunState, plan, journal, tools,
      new HostPreflightReporter('bounded-runtime', publish));
    if (residual) await expect(preparation).rejects.toThrow('propagation is not private');
    else await expect(preparation).rejects.toBe(failure);
    const record = publish.mock.calls[publish.mock.calls.length - 1][0] as HostPreflightProgress;
    expect(record.checks.filter((check) => check.result === 'failed'))
      .toEqual([{ id: gate, result: 'failed', reason: residual ? 'storage-mount-propagation' : 'EPERM' }]);
    const allocationGates = [
      'storage-ancestor', 'storage-parent', 'storage-root', 'storage-tmpfs', 'storage-propagation-set',
      'storage-propagation', 'storage-layout', 'storage-artifact-mount', 'storage-run-mounts',
    ];
    expect(record.checks.filter((check) => allocationGates.includes(check.id))).toEqual(
      allocationGates.map((id, index) => ({
        id, result: index < allocationGates.indexOf(gate) ? 'passed' : id === gate ? 'failed' : 'not-attempted',
        reason: id === gate ? residual ? 'storage-mount-propagation' : 'EPERM' : 'none',
      })),
    );
    expect(record.checks.find((check) => check.id === 'cloud-hypervisor-version')?.result).toBe('not-attempted');
    expect(JSON.stringify(record)).not.toMatch(/\/private\/|SECRET|Bearer|token/);
    if (['storage-propagation-set', 'storage-propagation'].includes(gate)) {
      expect(fs.mkdir).not.toHaveBeenCalledWith(`${root}/state`, expect.anything());
      expect((execa as unknown as jest.Mock).mock.calls.some(([, args]) => args[0] === '--bind')).toBe(false);
    }
  });

  it('keeps run admission cleanup blocked when invocation allocation fails partway', async () => {
    jest.spyOn(fs, 'lstat').mockResolvedValue({
      uid: 0, mode: 0o40711, isSymbolicLink: () => false,
    } as Awaited<ReturnType<typeof fs.lstat>>);
    jest.spyOn(fs, 'mkdir').mockRejectedValue(new Error('mount setup unavailable'));
    const provider = new ProductionTrustedCloudHypervisorEnclaveStorageProvider(host());
    const prepared = await provider.prepareRun({} as Parameters<typeof provider.prepareRun>[0]);
    const plan = {
      runId: 'a'.repeat(32), entryId: 'script', invocationId: 'b'.repeat(32), executorKind: 'script',
      invocationHostDir: `/private/invocations/script/${'b'.repeat(32)}`,
    } as HostExecutorInvocationPlan;
    await expect(prepared.backendDependencies!.prepareInvocationStorage!(
      {} as HostExecutorRunState, plan, {
        closeStorage: jest.fn().mockRejectedValue(new Error('mount setup unavailable')),
      } as unknown as HostExecutorResourceJournal, tools,
    )).rejects.toMatchObject({
      message: 'Host preflight failed and cleanup failed',
      cause: { message: 'mount setup unavailable' },
      cleanupError: { message: 'mount setup unavailable' },
    });
    await expect(prepared.close()).rejects.toThrow('enforcement is preserved');
  });

  it('releases the run guard after identity-journal cleanup of a failed allocation succeeds', async () => {
    jest.spyOn(fs, 'lstat').mockResolvedValue({
      uid: 0, mode: 0o40711, isSymbolicLink: () => false,
    } as Awaited<ReturnType<typeof fs.lstat>>);
    jest.spyOn(fs, 'mkdir').mockRejectedValue(new Error('early allocation failure'));
    const provider = new ProductionTrustedCloudHypervisorEnclaveStorageProvider(host());
    const prepared = await provider.prepareRun({} as Parameters<typeof provider.prepareRun>[0]);
    const plan = {
      runId: 'a'.repeat(32), entryId: 'script', invocationId: 'b'.repeat(32), executorKind: 'script',
      invocationHostDir: `/private/invocations/script/${'b'.repeat(32)}`,
    } as HostExecutorInvocationPlan;
    const closeStorage = jest.fn().mockResolvedValue(undefined);
    await expect(prepared.backendDependencies!.prepareInvocationStorage!(
      {} as HostExecutorRunState, plan, { closeStorage } as unknown as HostExecutorResourceJournal, tools,
    )).rejects.toThrow('early allocation failure');
    expect(closeStorage).toHaveBeenCalledWith(tools.umount);
    await expect(prepared.close()).resolves.toBeUndefined();
  });

  it.each([
    { hypothesis: 'invocation re-shared after privatization', fault: 'invocation-shared', slot: 'invocationVerified', check: 'invocation-state',
      expected: [1, 1, 1, 0] },
    { hypothesis: 'root propagation changed', fault: 'root-shared', slot: 'rootVerified', check: 'allocation-root',
      expected: [1, 1, 1, 0] },
    { hypothesis: 'local child propagation changed', fault: 'runs-slave', slot: 'runsVerified', check: 'run-storage',
      expected: [1, 2, 1, 0] },
    { hypothesis: 'distinct duplicate entries', fault: 'duplicate', slot: 'invocationVerified', check: 'invocation-state',
      expected: [2, 5, 1, 0] },
    { hypothesis: 'repeated identical entries', fault: 'repeat', slot: 'invocationVerified', check: 'invocation-state',
      expected: [2, 5, 2, 0] },
    { hypothesis: 'missing exact mount', fault: 'missing', slot: 'invocationVerified', check: 'invocation-state',
      expected: [0, 5, 0, 2] },
    { hypothesis: 'noncanonical target spelling', fault: 'alias', slot: 'invocationVerified', check: 'invocation-state',
      expected: [0, 5, 0, 1] },
    { hypothesis: 'verification read denied', fault: 'read', slot: 'invocationVerified',
      check: 'mountinfo-read', expected: null },
    { hypothesis: 'verification table malformed', fault: 'malformed', slot: 'invocationVerified',
      check: 'mountinfo-observation', expected: null },
    { hypothesis: 'journal rejected changed identity', fault: 'journal', slot: 'invocationVerified',
      check: 'journal-identity', expected: null },
  ])('discriminates $hypothesis using the same table as the private propagation guard', async ({ fault, slot, check, expected }) => {
    const plan = createInvocationPlan();
    const root = invocationStorageRoot(plan);
    const journal = {
      prepareStorage: jest.fn(), captureStorageDirectory: jest.fn(), prepareStorageMount: jest.fn(),
      captureStorageMount: jest.fn(), verifyStorage: jest.fn(), closeStorage: jest.fn(),
    } as unknown as HostExecutorResourceJournal;
    jest.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    jest.spyOn(fs, 'chown').mockResolvedValue(undefined);
    jest.spyOn(fs, 'lstat').mockResolvedValue({
      uid: 0, mode: 0o40711, isDirectory: () => true, isSymbolicLink: () => false,
    } as Awaited<ReturnType<typeof fs.lstat>>);
    jest.spyOn(fs, 'realpath').mockImplementation(async (file) => String(file));
    const row = (id: number, target: string, optional = '') =>
      `${id} 1 0:50 / ${target} rw,nosuid,nodev,noexec ${optional}- tmpfs awf-enclave-invocation rw\n`;
    const rootLine = row(901, root);
    const runsLine = row(903, `${root}/runs`);
    const local = rootLine + row(902, `${root}/artifacts`).replace(',noexec', '') +
      runsLine + row(904, `${root}/cloud-hypervisor-rootfs`);
    const invocationLine = row(905, plan.invocationHostDir);
    let table = local + '1 1 8:1 / / rw shared:17 - ext4 SECRET rw\n';
    const read = jest.spyOn(fs, 'readFile').mockImplementation(async () => table);
    (execa as unknown as jest.Mock).mockImplementation(async (_tool, args: string[]) => {
      // The destination's covering mount is shared, so the bind inherits shared propagation.
      if (args[0] === '--bind' && args[2] === plan.invocationHostDir) table += row(905, plan.invocationHostDir, 'shared:29 ');
      if (args[0] === '--make-private' && args[1] === plan.invocationHostDir) {
        table = table.replace(row(905, plan.invocationHostDir, 'shared:29 '), invocationLine);
      }
      return { exitCode: 0, stderr: '' };
    });
    const published: HostPreflightProgress[] = [];
    const storage = await prepareTrustedInvocationStorage({} as HostExecutorRunState, plan, journal, tools,
      new HostPreflightReporter('bounded-runtime', (value) => published.push(value)));
    await storage.dependencies.mountTmpfs!(plan.invocationHostDir, profiles.script.writableStorageBytes,
      profiles.script.uid, profiles.script.gid, tools);
    const before = published.filter((value) => value.storagePropagation).pop()!.storagePropagation!;
    expect(before).toMatchObject({
      invocationLocation: 'outside', sourceBeforeBind: 'private', destinationBeforeBind: 'shared',
      mounts: {
        rootAfterPrivate: [1, 0, 1, 0],
        rootAfterLayout: [1, 0, 1, 0],
        invocationBeforeBind: [0, 5, 0, 2],
        invocationAfterBind: [1, 1, 1, 0],
        invocationAfterRemount: [1, 0, 1, 0],
      },
    });
    if (fault === 'invocation-shared') table = table.replace(invocationLine, row(905, plan.invocationHostDir, 'shared:29 '));
    if (fault === 'root-shared') table = table.replace(rootLine, row(901, root, 'shared:29 '));
    if (fault === 'runs-slave') table = table.replace(runsLine, row(903, `${root}/runs`, 'master:29 '));
    if (fault === 'duplicate') table += row(906, plan.invocationHostDir);
    if (fault === 'repeat') table += invocationLine;
    if (fault === 'missing') table = table.replace(invocationLine, '');
    if (fault === 'alias') table = table.replace(invocationLine, row(905, `${plan.invocationHostDir}/.`));
    // A subsequent read would hide the failure: the published evidence must use the guard's read.
    read.mockResolvedValueOnce(table).mockResolvedValue(local + invocationLine);
    if (fault === 'read') read.mockReset().mockRejectedValueOnce(
      Object.assign(new Error('/private/SECRET'), { code: 'EACCES' }),
    );
    if (fault === 'malformed') read.mockReset().mockResolvedValueOnce('PRIVATE malformed mountinfo');
    if (fault === 'journal') (journal.verifyStorage as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('/private/SECRET'), { code: 'EIO' }),
    );
    await expect(storage.dependencies.verifyStorage!(plan.invocationHostDir, profiles.script.writableStorageBytes))
      .rejects.toThrow(['read', 'journal'].includes(fault) ? '/private/SECRET' :
        fault === 'malformed' ? /Malformed .*mountinfo/ : 'propagation is not private');
    const last = published[published.length - 1];
    expect(last.scope).toBe('storage-verification');
    expect(last.checks.find((item) => item.id === check)).toMatchObject({
      result: 'failed', reason: fault === 'read' ? 'EACCES' : fault === 'journal' ? 'EIO' :
        fault === 'malformed' ? 'mountinfo-malformed' : 'storage-mount-propagation',
    });
    if (expected) {
      const evidence = last.storagePropagation!;
      expect(evidence.mounts[slot as keyof typeof evidence.mounts]).toEqual(expected);
      expect(evidence.mounts.artifactsVerified).toEqual([1, 0, 1, 0]);
      expect(evidence.mounts.invocationAfterRemount).toEqual([1, 0, 1, 0]);
    } else {
      expect(published.filter((value) => value.storagePropagation).pop()!.storagePropagation?.mounts.invocationVerified)
        .toBeNull();
    }
    expect(JSON.stringify(published)).not.toMatch(/SECRET|invocations\/|0:50|shared:29|master:29/);
    await storage.close();
    expect(journal.closeStorage).toHaveBeenCalledWith(tools.umount);
  });

  it.each(['privatized', 'privatize-ignored', 'remount-shared', 'privatize-denied', 'privatize-command-failed'])(
    'privatizes only the captured invocation mount beneath a shared destination (%s)', async (outcome) => {
      const plan = createInvocationPlan();
      const root = invocationStorageRoot(plan);
      const journal = {
        prepareStorage: jest.fn(), captureStorageDirectory: jest.fn(), prepareStorageMount: jest.fn(),
        captureStorageMount: jest.fn(), verifyStorage: jest.fn(), closeStorage: jest.fn(),
      } as unknown as HostExecutorResourceJournal;
      jest.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
      jest.spyOn(fs, 'chown').mockResolvedValue(undefined);
      jest.spyOn(fs, 'lstat').mockResolvedValue({
        uid: 0, mode: 0o40711, isDirectory: () => true, isSymbolicLink: () => false,
      } as Awaited<ReturnType<typeof fs.lstat>>);
      jest.spyOn(fs, 'realpath').mockImplementation(async (file) => String(file));
      const row = (target: string, optional = '') =>
        `905 1 0:50 /state ${target} rw,nosuid,nodev,noexec ${optional}- tmpfs awf-enclave-invocation rw\n`;
      const shared = row(plan.invocationHostDir, 'shared:29 ');
      let table = `901 1 0:50 / ${root} rw,nosuid,nodev,noexec - tmpfs awf-enclave-invocation rw\n` +
        '1 1 8:1 / / rw shared:17 - ext4 SECRET rw\n';
      jest.spyOn(fs, 'readFile').mockImplementation(async () => table);
      const failure = Object.assign(new Error('/private/SECRET'), { code: 'EPERM' });
      const command = execa as unknown as jest.Mock;
      command.mockImplementation(async (_tool, args: string[]) => {
        if (args[0] === '--bind' && args[2] === plan.invocationHostDir) table += shared;
        if (args[0] === '--make-private' && args[1] === plan.invocationHostDir) {
          if (outcome === 'privatize-denied') throw failure;
          if (outcome === 'privatize-command-failed') return { exitCode: 32, stderr: '/private/SECRET' };
          if (outcome !== 'privatize-ignored') table = table.replace(shared, row(plan.invocationHostDir));
        }
        if (outcome === 'remount-shared' && args[0] === '-o' && args[2] === plan.invocationHostDir) {
          table = table.replace(row(plan.invocationHostDir), shared);
        }
        return { exitCode: 0, stderr: '' };
      });
      const published: HostPreflightProgress[] = [];
      const storage = await prepareTrustedInvocationStorage({} as HostExecutorRunState, plan, journal, tools,
        new HostPreflightReporter('bounded-runtime', (value) => published.push(value)));
      (journal.verifyStorage as jest.Mock).mockClear();
      command.mockClear();
      const mounted = storage.dependencies.mountTmpfs!(plan.invocationHostDir, profiles.script.writableStorageBytes,
        profiles.script.uid, profiles.script.gid, tools);
      if (outcome === 'privatized') await expect(mounted).resolves.toBeUndefined();
      else {
        const error = await mounted.then(() => null, (reason: unknown) => reason);
        if (outcome === 'privatize-denied') {
          expect(error).toBe(failure);
          expect(hostPreflightReason(error)).toBe('EPERM');
        } else if (outcome === 'privatize-command-failed') {
          expect(error).toMatchObject({ message: expect.stringContaining('Invocation storage mount failed') });
          expect(hostPreflightReason(error)).toBe('command-failed');
        } else expect(error).toMatchObject({ message: expect.stringContaining('propagation is not private') });
      }
      const commands = command.mock.calls.map(([, args]) => args as string[]);
      const mountCommandFailed = ['privatize-denied', 'privatize-command-failed'].includes(outcome);
      expect(commands.slice(0, mountCommandFailed ? 2 : 3)).toEqual([
        ['--bind', `${root}/state`, plan.invocationHostDir],
        ['--make-private', plan.invocationHostDir],
        ...(!mountCommandFailed ? [['-o', 'remount,bind,rw,nosuid,nodev,noexec', plan.invocationHostDir]] : []),
      ]);
      expect(commands.filter((args) => args[0].startsWith('--make-'))).toEqual([['--make-private', plan.invocationHostDir]]);
      expect((journal.captureStorageMount as jest.Mock).mock.invocationCallOrder[0])
        .toBeLessThan((journal.verifyStorage as jest.Mock).mock.invocationCallOrder[0]);
      expect((journal.verifyStorage as jest.Mock).mock.invocationCallOrder[0])
        .toBeLessThan(command.mock.invocationCallOrder[1]);
      const evidence = published.filter((value) => value.storagePropagation).pop()!.storagePropagation!;
      expect(evidence).toMatchObject({ sourceBeforeBind: 'private', destinationBeforeBind: 'shared' });
      expect(evidence.mounts.invocationAfterBind).toEqual([1, 1, 1, 0]);
      expect(evidence.mounts.invocationAfterRemount).toEqual(
        outcome === 'privatized' ? [1, 0, 1, 0] : mountCommandFailed ? null : [1, 1, 1, 0]);
      expect(table).toContain('/ / rw shared:17 ');
      expect(JSON.stringify(published)).not.toMatch(/SECRET|invocations\/|shared:29/);
      await storage.close();
      expect(journal.closeStorage).toHaveBeenCalledWith(tools.umount);
    },
  );

  it.each(['before-bind', 'after-bind'])(
    'keeps storage identity cleanup safe when the %s mountinfo read fails', async (failedRead) => {
      const plan = createInvocationPlan();
      const root = invocationStorageRoot(plan);
      const journal = {
        prepareStorage: jest.fn(), captureStorageDirectory: jest.fn(), prepareStorageMount: jest.fn(),
        captureStorageMount: jest.fn(), verifyStorage: jest.fn(), closeStorage: jest.fn(),
      } as unknown as HostExecutorResourceJournal;
      jest.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
      jest.spyOn(fs, 'chown').mockResolvedValue(undefined);
      jest.spyOn(fs, 'lstat').mockResolvedValue({
        uid: 0, mode: 0o40711, isDirectory: () => true, isSymbolicLink: () => false,
      } as Awaited<ReturnType<typeof fs.lstat>>);
      jest.spyOn(fs, 'realpath').mockImplementation(async (file) => String(file));
      const read = jest.spyOn(fs, 'readFile').mockResolvedValue(
        `901 1 0:50 / ${root} rw,nosuid,nodev,noexec - tmpfs awf-enclave-invocation rw\n`,
      );
      (execa as unknown as jest.Mock).mockResolvedValue({ exitCode: 0, stderr: '' });
      const storage = await prepareTrustedInvocationStorage({} as HostExecutorRunState, plan, journal, tools);
      (journal.prepareStorageMount as jest.Mock).mockClear();
      (journal.captureStorageMount as jest.Mock).mockClear();
      read.mockReset();
      const failure = Object.assign(new Error('/private/SECRET'), { code: 'EACCES' });
      if (failedRead === 'before-bind') {
        read.mockRejectedValueOnce(failure);
      } else {
        read.mockResolvedValueOnce(`1 1 8:1 / / rw shared:17 - ext4 root rw\n`)
          .mockRejectedValueOnce(failure);
      }
      await expect(storage.dependencies.mountTmpfs!(
        plan.invocationHostDir, profiles.script.writableStorageBytes, profiles.script.uid, profiles.script.gid, tools,
      )).rejects.toBe(failure);
      if (failedRead === 'before-bind') {
        expect(journal.prepareStorageMount).not.toHaveBeenCalled();
        expect(journal.captureStorageMount).not.toHaveBeenCalled();
        expect(execa).not.toHaveBeenCalledWith(tools.mount, ['--bind', root + '/state', plan.invocationHostDir],
          expect.anything());
      } else {
        expect(journal.prepareStorageMount).toHaveBeenCalledWith(plan.invocationHostDir);
        expect(journal.captureStorageMount).toHaveBeenCalledTimes(1);
        expect((journal.captureStorageMount as jest.Mock).mock.invocationCallOrder[0])
          .toBeLessThan(read.mock.invocationCallOrder[1]);
      }
      storage.close();
      expect(journal.closeStorage).toHaveBeenCalledWith(tools.umount);
    },
  );

  it.each([
    { role: 'script' }, { role: 'agent' },
    { role: 'script', common: true },
    { role: 'script', common: true, gate: 'readonly-exec' },
    ...['mount-intent', 'topology-before', 'bind', 'mount-capture', 'readonly-exec', 'sealed-storage']
      .map((gate) => ({ role: 'script', gate })),
    { role: 'script', gate: 'bind', commandExit: 32 },
    { role: 'script', gate: 'readonly-exec', commandExit: 32 },
    { role: 'script', gate: 'sealed-storage', verification: 'cap' },
    { role: 'script', gate: 'sealed-storage', verification: 'path' },
    { role: 'script', gate: 'sealed-storage', verification: 'symlink' },
    { role: 'script', gate: 'sealed-storage', verification: 'type' },
    { role: 'script', gate: 'sealed-storage', verification: 'propagation' },
    ...['artifact-cap', 'runs-cap', 'preparation-cap', 'shared-host-device', 'shared-device', 'snapshot-device', 'export-device'].map((verification) =>
      ({ role: 'agent', gate: 'sealed-storage', verification })),
  ] as { role: 'script' | 'agent'; gate?: string; commandExit?: number; verification?: string; common?: boolean }[])(
    'accounts for every $role path and identifies snapshot sealing failure $gate $verification $commandExit',
    async ({ role, gate, commandExit, verification, common }) => {
    const temporaryPath = verification === 'symlink' ? await fs.mkdtemp(path.join(os.tmpdir(), 'ch-storage-symlink-')) : undefined;
    if (temporaryPath) {
      temporaryPaths.push(temporaryPath);
      await fs.mkdir(path.join(temporaryPath, 'target'));
      await fs.symlink(path.join(temporaryPath, 'target'), path.join(temporaryPath, 'invocation'));
    }
    const invocationHostDir = temporaryPath ? path.join(temporaryPath, 'invocation') :
      `/private/invocations/${role}/${'b'.repeat(32)}`;
    const actualLstat = fs.lstat.bind(fs);
    const actualRealpath = fs.realpath.bind(fs);
    const plan = {
      runId: 'a'.repeat(32), entryId: role, invocationId: 'b'.repeat(32), executorKind: role,
      invocationHostDir,
    } as HostExecutorInvocationPlan;
    const run = {} as HostExecutorRunState;
    const root = hostExecutorStorageDirectory(hostExecutorVmRunId(plan));
    const snapshotDirectory = path.join(root, 'artifacts', 'run-fixture');
    const journal = {
      prepareStorage: jest.fn(), captureStorageDirectory: jest.fn(),
      prepareStorageMount: jest.fn(), captureStorageMount: jest.fn(),
      verifyStorage: jest.fn(), closeStorage: jest.fn(),
      releaseStorageMount: jest.fn(),
    } as unknown as HostExecutorResourceJournal;
    jest.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    jest.spyOn(fs, 'chown').mockResolvedValue(undefined);
    jest.spyOn(fs, 'rm').mockResolvedValue(undefined);
    jest.spyOn(fs, 'lstat').mockImplementation(async (value) => temporaryPath && String(value) === invocationHostDir
      ? actualLstat(value)
      : { isDirectory: () => true, isSymbolicLink: () => false, uid: 0, mode: 0o40711 } as Awaited<ReturnType<typeof fs.lstat>>);
    jest.spyOn(fs, 'realpath').mockImplementation(async (value) => temporaryPath && String(value) === invocationHostDir
      ? actualRealpath(value)
      : String(value));
    const isArtifact = (value: unknown) => String(value) === `${root}/artifacts` || String(value) === snapshotDirectory;
    const deviceFor = (value: unknown) => isArtifact(value) ? 51 :
      String(value) === `${root}/runs` ? 52 : String(value) === `${root}/cloud-hypervisor-rootfs` ? 53 : 50;
    const stat = jest.spyOn(fs, 'stat').mockImplementation(async (value) =>
      ({ dev: deviceFor(value) }) as Awaited<ReturnType<typeof fs.stat>>);
    const statfs = jest.spyOn(fs, 'statfs').mockImplementation(async (value) => ({
      type: 0x01021994n, bsize: 4096n,
      blocks: BigInt((deviceFor(value) !== 50
        ? ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE.writableStorageBytes : profiles[role].writableStorageBytes) / 4096),
    }) as Awaited<ReturnType<typeof fs.statfs>>);
    const readMounts = jest.spyOn(fs, 'readFile').mockResolvedValue(
      `901 1 0:50 / ${root} rw,nosuid,nodev,noexec - tmpfs awf-enclave-invocation rw\n` +
      `902 1 0:50 /state ${plan.invocationHostDir} rw,nosuid,nodev,noexec - tmpfs awf-enclave-invocation rw\n` +
      `903 1 0:52 / ${root}/runs rw,nosuid,nodev,noexec - tmpfs awf-enclave-invocation rw\n` +
      `904 1 0:53 / ${root}/cloud-hypervisor-rootfs rw,nosuid,nodev,noexec - tmpfs awf-enclave-invocation rw\n` +
      `905 1 0:51 / ${root}/artifacts rw,nosuid,nodev - tmpfs awf-enclave-invocation rw\n` +
      `906 1 0:51 /run-fixture ${snapshotDirectory} ro,nosuid,nodev - tmpfs awf-enclave-invocation rw\n`,
    );
    const command = execa as unknown as jest.Mock;
    command.mockResolvedValue({ exitCode: 0, stderr: '' });
    jest.spyOn(fs, 'mkdtemp').mockResolvedValue(snapshotDirectory);
    jest.spyOn(fs, 'copyFile').mockResolvedValue(undefined);
    jest.spyOn(fs, 'chmod').mockResolvedValue(undefined);
    const snapshotImplementation = jest.requireActual<typeof import('./artifact-snapshot')>('./artifact-snapshot');
    (createArtifactSnapshot as jest.Mock).mockClear();
    (createCommonArtifactSnapshot as jest.Mock).mockClear();
    (createArtifactSnapshot as jest.Mock).mockImplementation(snapshotImplementation.createArtifactSnapshot);
    (createCommonArtifactSnapshot as jest.Mock).mockImplementation(snapshotImplementation.createCommonArtifactSnapshot);

    const published: HostPreflightProgress[] = [];
    const allocation = await prepareTrustedInvocationStorage(run, plan, journal, tools,
      new HostPreflightReporter('bounded-runtime', (value) => published.push(value)));
    expect(fs.mkdir).toHaveBeenCalledWith('/run/awf-cloud-hypervisor', { mode: 0o711 });
    expect(fs.mkdir).toHaveBeenCalledWith('/run/awf-cloud-hypervisor/enclave-storage', { mode: 0o711 });
    expect(command).toHaveBeenCalledWith(tools.mount, [
      '-t', 'tmpfs', '-o',
      `size=${profiles[role].writableStorageBytes},mode=0711,uid=0,gid=0,nosuid,nodev,noexec`,
      'awf-enclave-invocation', root,
    ], expect.anything());
    expect(command).toHaveBeenCalledWith(tools.mount, ['--make-private', root], expect.anything());
    expect(command).toHaveBeenCalledWith(tools.mount, [
      '-t', 'tmpfs', '-o',
      `size=${ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE.writableStorageBytes},mode=0711,uid=0,gid=0,nosuid,nodev,exec`,
      'awf-enclave-invocation', `${root}/artifacts`,
    ], expect.anything());
    expect(journal.prepareStorageMount).toHaveBeenCalledWith(`${root}/artifacts`);
    for (const name of ['runs', 'cloud-hypervisor-rootfs']) {
      expect(command).toHaveBeenCalledWith(tools.mount, [
        '-t', 'tmpfs', '-o',
        `size=${ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE.writableStorageBytes},mode=0711,uid=0,gid=0,nosuid,nodev,noexec`,
        'awf-enclave-invocation', `${root}/${name}`,
      ], expect.anything());
      expect(journal.prepareStorageMount).toHaveBeenCalledWith(`${root}/${name}`);
    }
    const commands = command.mock.calls.map(([, args]) => args as string[]);
    expect(commands.filter((args) => args[0].startsWith('--make-'))).toEqual([['--make-private', root]]);
    expect(commands.findIndex((args) => args[0] === '--make-private'))
      .toBeLessThan(commands.findIndex((args) => args[0] === '-t' && args[args.length - 1] === `${root}/artifacts`));
    expect((journal.verifyStorage as jest.Mock).mock.invocationCallOrder[0])
      .toBeLessThan(command.mock.invocationCallOrder[commands.findIndex((args) => args[0] === '--make-private')]);
    await allocation.dependencies.mountTmpfs!(
      plan.invocationHostDir, profiles[role].writableStorageBytes, profiles[role].uid, profiles[role].gid, tools,
    );
    if (verification !== 'symlink') {
      await allocation.dependencies.verifyStorage!(plan.invocationHostDir, profiles[role].writableStorageBytes,
        ['output', 'runtime', ...(role === 'agent' ? ['session-handoff', 'session-state'] : [])]
          .map((name) => path.join(plan.invocationHostDir, name)));
    }
    const primary = Object.assign(new Error('/private/SECRET\nBearer token'), { code: 'EPERM' });
    if (gate === 'mount-intent') (journal.prepareStorageMount as jest.Mock).mockRejectedValueOnce(primary);
    if (gate === 'topology-before') {
      const table = String(await fs.readFile('/proc/self/mountinfo', 'utf8'));
      // Artifact-root execution eligibility reads the table before the origin check.
      readMounts.mockResolvedValueOnce(table).mockRejectedValueOnce(primary);
    }
    (journal.captureStorageMount as jest.Mock).mockImplementation(async (_report, observe?: (text: string) => void) => {
      if (observe) observe(String(await fs.readFile('/proc/self/mountinfo', 'utf8')));
    });
    if (gate === 'mount-capture') (journal.captureStorageMount as jest.Mock).mockRejectedValueOnce(primary);
    if (gate === 'bind' || gate === 'readonly-exec') {
      command.mockImplementation(async (_tool, args: string[]) => {
        if (args[0] === (gate === 'bind' ? '--bind' : '-o')) {
          if (commandExit) return { exitCode: commandExit, stderr: '/private/SECRET\nBearer token' };
          throw primary;
        }
        return { exitCode: 0, stderr: '' };
      });
    }
    if (gate === 'sealed-storage' && !verification) readMounts.mockResolvedValue(
      String(await fs.readFile('/proc/self/mountinfo', 'utf8'))
        .replace(` ${snapshotDirectory} ro,`, ` ${snapshotDirectory} rw,`),
    );
    if (verification === 'propagation') readMounts.mockResolvedValue(
      String(await fs.readFile('/proc/self/mountinfo', 'utf8'))
        .replace(` ${snapshotDirectory} ro,nosuid,nodev -`, ` ${snapshotDirectory} ro,nosuid,nodev shared:19 -`),
    );
    if (verification === 'cap') (fs.statfs as jest.Mock).mockResolvedValue({
      type: 0x01021994n, bsize: 4096n, blocks: BigInt(profiles[role].writableStorageBytes / 4096) + 1n,
    });
    if (['artifact-cap', 'runs-cap', 'preparation-cap'].includes(verification ?? '')) statfs.mockImplementation(async (value) => ({
      type: 0x01021994n, bsize: 4096n,
      blocks: BigInt((deviceFor(value) !== 50
        ? ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE.writableStorageBytes : profiles[role].writableStorageBytes) / 4096) +
        ((verification === 'artifact-cap' ? isArtifact(value) : String(value) === `${root}/${verification === 'runs-cap' ? 'runs' : 'cloud-hypervisor-rootfs'}`) ? 1n : 0n),
    }) as Awaited<ReturnType<typeof fs.statfs>>);
    if (verification === 'shared-host-device') stat.mockImplementation(async (value) =>
      ({ dev: deviceFor(value) === 53 ? 52 : deviceFor(value) }) as Awaited<ReturnType<typeof fs.stat>>);
    if (verification === 'shared-device') stat.mockResolvedValue({ dev: 50 } as Awaited<ReturnType<typeof fs.stat>>);
    if (verification === 'snapshot-device' || verification === 'export-device') stat.mockImplementation(async (value) => ({
      dev: String(value) === (verification === 'snapshot-device' ? snapshotDirectory : plan.invocationHostDir)
        ? 54 : deviceFor(value),
    }) as Awaited<ReturnType<typeof fs.stat>>);
    if (verification === 'path') (fs.realpath as jest.Mock).mockImplementation(async (file) =>
      String(file) === root ? '/outside' : String(file));
    if (verification === 'type') {
      (fs.lstat as jest.Mock).mockResolvedValue({
        isDirectory: () => false, isSymbolicLink: () => false,
        uid: 0, mode: 0o40711,
      });
    }
    const sharedSources = {
      cloudHypervisorBinary: '/trusted/cloud-hypervisor', virtiofsdBinary: '/trusted/virtiofsd',
      kernelPath: '/trusted/kernel', supervisorPath: '/trusted/supervisor',
      manifestPath: '/trusted/manifest', bundlePath: '/trusted/bundle',
    };
    const creating = common
      ? allocation.dependencies.createCommonArtifactSnapshot!(sharedSources, jest.fn(), jest.fn())
      : allocation.dependencies.createArtifactSnapshot!({
        ...sharedSources, rootfsPath: '/trusted/rootfs',
      }, jest.fn(), jest.fn());
    if (gate) {
      if (gate === 'sealed-storage' || commandExit) await expect(creating).rejects.toThrow();
      else await expect(creating).rejects.toBe(primary);
      const record = published[published.length - 1];
      expect(record.scope).toBe('artifact-snapshot');
      expect(record.checks.filter((check) => check.result === 'failed')).toEqual([{
        id: gate, result: 'failed', reason: gate === 'sealed-storage'
          ? verification === 'propagation' ? 'storage-mount-propagation' :
            ['cap', 'artifact-cap', 'runs-cap', 'preparation-cap', 'shared-host-device', 'shared-device', 'snapshot-device', 'export-device'].includes(verification ?? '')
              ? 'storage-cap-changed' : verification === 'path' ? 'storage-path-changed' :
            verification === 'symlink' ? 'file-symlink' : verification === 'type' ? 'file-type' : 'storage-mount-options'
          : commandExit ? 'command-failed' : 'EPERM',
      }]);
      const gates = ['mount-intent', 'topology-before', 'bind', 'mount-capture', 'readonly-exec', 'sealed-storage'];
      for (const later of gates.slice(gates.indexOf(gate) + 1)) {
        expect(record.checks.find((check) => check.id === later)?.result).toBe('not-attempted');
      }
      if (common) {
        expect(createCommonArtifactSnapshot).toHaveBeenCalledTimes(1);
        expect(createArtifactSnapshot).not.toHaveBeenCalled();
        expect(command).toHaveBeenCalledWith(tools.mount,
          ['--bind', snapshotDirectory, snapshotDirectory], expect.anything());
      }
      expect(JSON.stringify(published)).not.toMatch(/SECRET|Bearer|token/);
      await allocation.close();
      expect(journal.closeStorage).toHaveBeenCalledWith(tools.umount);
      return;
    }
    await creating;
    expect(journal.captureStorageMount).toHaveBeenLastCalledWith(expect.any(HostPreflightReporter), expect.any(Function));
    expect(published.some((progress) => progress.scope === 'storage-mount-capture')).toBe(true);
    const evidence = published.filter((progress) => progress.mountTopology).map((progress) => progress.mountTopology!);
    expect(evidence[0]).toEqual({ schemaVersion: 1, bindCalls: 'zero', before: null, after: null });
    expect(evidence[evidence.length - 1]).toMatchObject({
      bindCalls: 'one', before: { snapshotEntries: 'one' }, after: { snapshotEntries: 'one', snapshotIds: 'unique' },
    });
    const snapshotProgress = published[published.length - 1];
    expect(snapshotProgress.scope).toBe('artifact-snapshot');
    expect(snapshotProgress.checks.every((check) =>
      check.result === 'passed' || (['partial-remove', 'sbom-copy', 'sbom-mode'].includes(check.id)
        && check.result === 'not-required')
      || (common && ['rootfs-copy', 'rootfs-mode'].includes(check.id)
        && check.result === 'not-required'))).toBe(true);
    expect(common ? createCommonArtifactSnapshot : createArtifactSnapshot).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.anything(), path.join(root, 'artifacts'),
      expect.any(HostPreflightReporter),
    );
    if (common) {
      expect(createArtifactSnapshot).not.toHaveBeenCalled();
      expect(await creating).not.toHaveProperty('rootfsPath');
      expect(fs.copyFile).not.toHaveBeenCalledWith('/trusted/rootfs', expect.anything(), expect.anything());
    } else {
      expect(createCommonArtifactSnapshot).not.toHaveBeenCalled();
    }
    expect(command).toHaveBeenCalledWith(tools.mount,
      ['-o', 'remount,bind,ro,nosuid,nodev,exec', snapshotDirectory], expect.anything());
    expect(command).toHaveBeenCalledWith(tools.mount,
      ['-o', 'remount,bind,rw,nosuid,nodev,noexec', plan.invocationHostDir], expect.anything());
    const info = String(await fs.readFile('/proc/self/mountinfo', 'utf8'));
    for (const mountPoint of [root, plan.invocationHostDir, `${root}/runs`,
      `${root}/cloud-hypervisor-rootfs`, `${root}/artifacts`, snapshotDirectory]) {
      readMounts.mockResolvedValue(info.split('\n').map((line) =>
        line.includes(` ${mountPoint} `) ? line.replace(' - tmpfs', ' shared:19 - tmpfs') : line).join('\n'));
      await expect(allocation.dependencies.verifyStorage!(plan.invocationHostDir,
        profiles[role].writableStorageBytes)).rejects.toThrow('propagation is not private');
    }
    readMounts.mockResolvedValue(info);
    for (const mountPoint of [root, plan.invocationHostDir, `${root}/runs`, `${root}/cloud-hypervisor-rootfs`]) {
      readMounts.mockResolvedValue(info.split('\n').map((line) =>
        line.includes(` ${mountPoint} `) ? line.replace(',noexec', '') : line).join('\n'));
      await expect(allocation.dependencies.verifyStorage!(plan.invocationHostDir,
        profiles[role].writableStorageBytes)).rejects.toThrow('mount options changed');
    }
    readMounts.mockResolvedValue(info.replace(` ${snapshotDirectory} ro,`, ` ${snapshotDirectory} rw,`));
    await expect(allocation.dependencies.verifyStorage!(plan.invocationHostDir,
      profiles[role].writableStorageBytes)).rejects.toThrow('mount options changed');
    expect(published.filter((progress) => progress.storagePropagation).pop()?.storagePropagation?.mounts.snapshotVerified)
      .toEqual([1, 0, 1, 0]);
    readMounts.mockRejectedValueOnce(Object.assign(new Error('SECRET'), { code: 'EIO' }));
    await expect(allocation.dependencies.verifyStorage!(plan.invocationHostDir,
      profiles[role].writableStorageBytes)).rejects.toThrow('SECRET');
    const unreadable = published[published.length - 1];
    expect(unreadable.checks.find((check) => check.id === 'mountinfo-read'))
      .toMatchObject({ result: 'failed', reason: 'EIO' });
    expect(Object.values(unreadable.storagePropagation!.mounts).slice(-6)).toEqual(Array(6).fill(null));
    readMounts.mockResolvedValue(info);
    const output = path.join(plan.invocationHostDir, 'output');
    jest.spyOn(fs, 'realpath').mockImplementation(async (value) => String(value) === output ? '/outside' : String(value));
    await expect(allocation.dependencies.verifyStorage!(plan.invocationHostDir,
      profiles[role].writableStorageBytes, [output])).rejects.toThrow('storage path changed');
    jest.spyOn(fs, 'realpath').mockImplementation(async (value) => String(value));
    await allocation.dependencies.removeArtifactSnapshot!(snapshotDirectory);
    expect(journal.releaseStorageMount).toHaveBeenCalledWith(snapshotDirectory);
    expect(allocation.workDir).toBe(root);
    const paths = allocation.managerDependencies.createRunPaths!('/snapshot/cloud-hypervisor', hostExecutorVmRunId(plan), {
      kind: `${role}-enclave`, ownerId: role, invocationId: plan.invocationId,
    });
    for (const socket of [paths.apiSocketPath, paths.vsockSocketPath, path.join(paths.runDirectory, 'virtiofs-5.sock')]) {
      expect(Buffer.byteLength(socket)).toBeLessThan(108);
    }
    for (const directory of [paths.runDirectory, paths.rootfsPath, paths.kernelPath, paths.apiSocketPath,
      paths.vsockSocketPath, paths.logPath, paths.serialLogPath, paths.virtiofsdShareDirectory,
      path.join(allocation.workDir, 'cloud-hypervisor-rootfs', paths.runId)]) {
      expect(directory.startsWith(`${root}/`)).toBe(true);
    }
    await expect(allocation.dependencies.verifyStorage!(plan.invocationHostDir,
      profiles[role].writableStorageBytes, ['/outside/output'])).rejects.toThrow('escape');
    await expect(allocation.dependencies.verifyStorage!(plan.invocationHostDir,
      ENCLAVE_ARTIFACT_VERIFICATION_STORAGE_PROFILE.writableStorageBytes)).rejects.toThrow('escape');
    await expect(allocation.dependencies.verifyStorage!(plan.invocationHostDir,
      profiles[role].writableStorageBytes, [`${root}/artifacts`])).rejects.toThrow('escape');
    await expect(allocation.dependencies.mountTmpfs!('/outside', profiles[role].writableStorageBytes,
      profiles[role].uid, profiles[role].gid, tools)).rejects.toThrow('mismatch');
    (journal.closeStorage as jest.Mock).mockRejectedValueOnce(new Error('busy mount'));
    await expect(allocation.close()).rejects.toThrow('busy mount');
    expect(journal.closeStorage).toHaveBeenCalledWith(tools.umount);
    expect(command.mock.calls.filter(([, args]) => (args as string[]).some((arg) => /lazy|^-l$/.test(arg)))).toEqual([]);
    await allocation.close();

    // Reusing a directory in the same allocation counts a second wrapper call.
    const repeated = allocation.dependencies.createArtifactSnapshot!({
      cloudHypervisorBinary: '/trusted/cloud-hypervisor', virtiofsdBinary: '/trusted/virtiofsd',
      kernelPath: '/trusted/kernel', rootfsPath: '/trusted/rootfs', supervisorPath: '/trusted/supervisor',
    }, jest.fn(), jest.fn());
    await repeated;
    expect(published.filter((progress) => progress.mountTopology).pop()?.mountTopology?.bindCalls).toBe('multiple');
  });
});
