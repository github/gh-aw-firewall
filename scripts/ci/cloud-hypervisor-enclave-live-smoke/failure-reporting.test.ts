import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import {
  createPrimaryReadinessReporter, PRIMARY_READINESS_DIRECTORY, PRIMARY_READINESS_FILENAME,
} from '../../../src/cloud-hypervisor/primary-readiness';
import {
  harness, implementationSource, root, type PrimaryProgress, type StartupChild, type VmResidue,
} from './fixtures';

describe('sanitized live acceptance failure reporting', () => {
  const sentinel = 'AWF_PASSWD_SENTINEL_sensitive-user-record';
  const expected = (stage: string) => `Live enclave acceptance failed during ${stage}; `
    + 'raw error details were suppressed. Review AWF_ENCLAVE_ACCEPTANCE_CHECK, AWF_HOST_STARTUP_DIAGNOSTIC and AWF_PRIMARY_VM_READINESS records above.';

  afterEach(() => jest.restoreAllMocks());

  it.each([
    new Error(sentinel),
    Object.assign(new Error('outer failure'), { cause: new Error(sentinel) }),
    { message: sentinel },
    sentinel,
  ])('does not emit raw error variants and preserves failure status', (failure) => {
    const originalExitCode = process.exitCode;
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.exitCode = 0;
      harness.reportFailure(failure, 'GH_TOKEN/GITHUB_TOKEN prerequisites');
      expect(output).toHaveBeenCalledTimes(1);
      expect(output).toHaveBeenCalledWith(expected('GH_TOKEN/GITHUB_TOKEN prerequisites'));
      expect(JSON.stringify(output.mock.calls)).not.toContain(sentinel);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = originalExitCode;
    }
  });

  it.each(['agent enclave checks', 'primary VM readiness'])('identifies %s with its fixed stage label', (stage) => {
    const originalExitCode = process.exitCode;
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.exitCode = 0;
      harness.reportFailure(new Error(sentinel), stage);
      expect(output).toHaveBeenCalledWith(expected(stage));
      expect(JSON.stringify(output.mock.calls)).not.toContain(sentinel);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = originalExitCode;
    }
  });

  describe('shared primary VM readiness gate', () => {
    const sentinel = 'AWF_PRIVATE_PRIMARY_OUTPUT_SENTINEL';
    const primary: VmResidue = {
      namespaces: ['awfvm-0123456789ab'],
      processes: [{ pid: '123', startTime: '456' }],
      cgroups: [{ name: 'primary', device: 1, inode: 789 }],
    };
    const empty: VmResidue = { namespaces: [], processes: [], cgroups: [] };
    let directory: string;
    let child: StartupChild & { pid: number };
    let progress: PrimaryProgress | undefined;
    let clock: number;
    let dependencies: {
      readProgress: jest.Mock<PrimaryProgress | undefined, []>;
      capture: jest.Mock<VmResidue, []>;
      verify: jest.Mock<Promise<string>, []>;
      now: () => number;
      sleep: jest.Mock<Promise<void>, [number]>;
      onReady?: jest.Mock<void, [string]>;
    };
    let output: jest.SpyInstance;
    const wait = () => harness.waitForPrimaryVmReadiness(child, 1000, {
      startupErrorFile: path.join(directory, 'awf-startup-error.json'),
    }, dependencies);
    const diagnostic = () => {
      expect(output).toHaveBeenCalledTimes(1);
      const line = String(output.mock.calls[0][0]);
      expect(line.startsWith('AWF_PRIMARY_VM_READINESS ')).toBe(true);
      expect(Buffer.byteLength(line)).toBeLessThan(1024);
      expect(line).not.toContain(sentinel);
      expect(line).not.toContain(directory);
      return JSON.parse(line.slice('AWF_PRIMARY_VM_READINESS '.length));
    };
    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-primary-readiness-'));
      child = { pid: process.pid, exitCode: null, signalCode: null };
      progress = {
        schemaVersion: 1, ownerPid: child.pid, stage: 'guest-boot', state: 'starting',
        bootAttempt: 1, runId: 'primary',
      };
      clock = 0;
      dependencies = {
        readProgress: jest.fn(() => progress),
        capture: jest.fn(() => primary),
        verify: jest.fn(async () => 'verified'),
        now: () => clock,
        sleep: jest.fn(async (ms: number) => { clock += ms; }),
      };
      output = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
      fs.rmSync(directory, { recursive: true, force: true });
      jest.restoreAllMocks();
    });

    it('does not capture or execute until delayed guest readiness, even after the gateway is ready', async () => {
      const onReady = jest.fn();
      dependencies.onReady = onReady;
      dependencies.sleep.mockImplementation(async (ms) => {
        clock += ms;
        expect(dependencies.capture).not.toHaveBeenCalled();
        expect(dependencies.verify).not.toHaveBeenCalled();
        progress = { ...progress!, stage: 'ready', state: 'ready', guestIp: '100.64.0.2' };
      });
      await expect(wait()).resolves.toEqual(primary);
      expect(clock).toBe(250);
      expect(dependencies.verify).toHaveBeenCalledTimes(1);
      expect(onReady).toHaveBeenCalledWith('100.64.0.2');
      expect(output).not.toHaveBeenCalled();
    });

    it('times out gateway-only readiness with counts but no claimed primary identity', async () => {
      await expect(wait()).rejects.toThrow('Primary VM readiness failed: timeout');
      expect(clock).toBe(1000);
      expect(dependencies.capture).toHaveBeenLastCalledWith(11_000);
      expect(dependencies.verify).not.toHaveBeenCalled();
      expect(diagnostic()).toMatchObject({
        stage: 'primary-vm-readiness', reason: 'timeout',
        primary: { stage: 'guest-boot', state: 'starting' },
        resources: { inspection: 'complete', processes: 1, identity: 'not-attempted' },
        child: { status: 'running', exitCode: null, signal: null },
      });
    });

    it('waits for incomplete resource and journal publication without accepting either', async () => {
      progress = { ...progress!, stage: 'ready', state: 'ready', guestIp: '100.64.0.2' };
      dependencies.capture.mockReturnValueOnce(empty);
      dependencies.verify.mockResolvedValueOnce('pending');
      await expect(wait()).resolves.toEqual(primary);
      expect(clock).toBe(500);
      expect(dependencies.capture).toHaveBeenCalledTimes(3);
      expect(dependencies.verify).toHaveBeenCalledTimes(2);
    });

    it('does not reuse a ready publication while its replacement is incomplete', async () => {
      progress = { ...progress!, stage: 'ready', state: 'ready', guestIp: '100.64.0.2' };
      dependencies.capture.mockReturnValue(empty);
      dependencies.readProgress.mockReturnValueOnce(progress).mockReturnValue(undefined);
      await expect(wait()).rejects.toThrow(/timeout/);
      expect(dependencies.verify).not.toHaveBeenCalled();
      expect(dependencies.capture).toHaveBeenCalledTimes(1);
      expect(diagnostic().reason).toBe('timeout');
    });

    it('reports terminal primary startup failure before inspecting or waiting for cleanup', async () => {
      progress = { ...progress!, state: 'failed' };
      await expect(wait()).rejects.toThrow(/startup-failure/);
      expect(clock).toBe(0);
      expect(diagnostic()).toMatchObject({ reason: 'startup-failure', primary: { state: 'failed' } });
    });

    it.each(['spawn-failure', 'exit', 'signal'])('detects an actual child %s promptly', async (reason) => {
      const actual = harness.trackAwfChild(reason === 'spawn-failure'
        ? spawn(path.join(directory, sentinel))
        : spawn(process.execPath, ['-e', reason === 'exit'
          ? 'process.exit(9)' : 'process.kill(process.pid, "SIGTERM")']));
      await new Promise<void>((resolve) => actual.once('close', () => resolve()));
      await expect(harness.waitForPrimaryVmReadiness(actual, 1000, {
        startupErrorFile: path.join(directory, 'awf-startup-error.json'),
      }, dependencies)).rejects.toThrow(reason);
      expect(clock).toBe(0);
      expect(diagnostic()).toMatchObject({
        reason, child: {
          exitCode: reason === 'exit' ? 9 : null,
          signal: reason === 'signal' ? 'SIGTERM' : null,
        },
      });
    });

    it('rejects a child termination racing successful resource verification', async () => {
      progress = { ...progress!, stage: 'ready', state: 'ready', guestIp: '100.64.0.2' };
      dependencies.verify.mockImplementation(async () => {
        child.signalCode = 'SIGKILL';
        return 'verified';
      });
      await expect(wait()).rejects.toThrow(/signal/);
      expect(diagnostic().child.signal).toBe('SIGKILL');
    });

    it('uses the final readiness publication when the child exits between polls', async () => {
      dependencies.sleep.mockImplementationOnce(async (ms) => {
        clock += ms;
        child.exitCode = 9;
        progress = { ...progress!, stage: 'guest-boot', state: 'failed' };
      });
      await expect(wait()).rejects.toThrow(/exit/);
      expect(diagnostic()).toMatchObject({
        primary: { stage: 'guest-boot', state: 'failed' },
        child: { status: 'exited', exitCode: 9 },
      });
    });

    it.each([
      ['mismatch', 'exit', 'exitCode'],
      ['rejection', 'signal', 'signalCode'],
    ])('prioritizes child termination over identity %s', async (verification, reason, status) => {
      progress = { ...progress!, stage: 'ready', state: 'ready', guestIp: '100.64.0.2' };
      dependencies.verify.mockImplementation(async () => {
        if (status === 'exitCode') child.exitCode = 9;
        else child.signalCode = 'SIGTERM';
        if (verification === 'rejection') throw new Error(sentinel);
        return 'mismatch';
      });
      await expect(wait()).rejects.toThrow(new RegExp(reason));
      expect(diagnostic()).toMatchObject({
        reason,
        child: {
          status: reason === 'exit' ? 'exited' : 'signalled',
          exitCode: reason === 'exit' ? 9 : null,
          signal: reason === 'signal' ? 'SIGTERM' : null,
        },
      });
    });

    it.each(['progress', 'resources', 'identity'])('sanitizes %s inspection failures', async (part) => {
      progress = { ...progress!, stage: 'ready', state: 'ready', guestIp: '100.64.0.2' };
      if (part === 'progress') dependencies.readProgress.mockImplementation(() => { throw new Error(sentinel); });
      if (part === 'resources') dependencies.capture.mockImplementation(() => { throw new Error(sentinel); });
      if (part === 'identity') dependencies.verify.mockRejectedValue(new Error(sentinel));
      await expect(wait()).rejects.toThrow(/inspection-failure/);
      expect(diagnostic().reason).toBe('inspection-failure');
    });

    it.each(['namespaces', 'processes', 'cgroups', 'identity'])('rejects extra or mismatched %s', async (part) => {
      progress = { ...progress!, stage: 'ready', state: 'ready', guestIp: '100.64.0.2' };
      if (part === 'identity') dependencies.verify.mockResolvedValue('mismatch');
      else dependencies.capture.mockReturnValue({ ...primary, [part]: [...primary[part as keyof VmResidue], sentinel] });
      await expect(wait()).rejects.toThrow(/unexpected-resources/);
      expect(diagnostic()).toMatchObject({
        reason: 'unexpected-resources', resources: { identity: 'mismatch' },
      });
    });

    const createReadinessFixture = (contents?: string) => {
      const fixtureDirectory = fs.mkdtempSync(path.join(directory, 'readiness-'));
      const recordDirectory = path.join(fixtureDirectory, PRIMARY_READINESS_DIRECTORY);
      fs.mkdirSync(recordDirectory);
      const file = path.join(recordDirectory, PRIMARY_READINESS_FILENAME);
      if (contents !== undefined) fs.writeFileSync(file, contents, { mode: 0o600 });
      return { fixtureDirectory, recordDirectory, file };
    };

    it('reads only complete, private, owner-matched, allowlisted progress records', () => {
      const { recordDirectory, file } = createReadinessFixture();
      const reporter = createPrimaryReadinessReporter(recordDirectory);
      reporter.publish('guest-boot', 'starting', 1, '/private/primary');
      expect(harness.readPrimaryVmProgress(file, child)).toMatchObject({ state: 'starting' });
      reporter.publish('ready', 'ready', 1, '/private/primary', '100.64.0.2');
      reporter.close();
      expect(harness.readPrimaryVmProgress(file, child))
        .toMatchObject({ state: 'ready', runId: 'primary', guestIp: '100.64.0.2' });
      const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let valid: Record<string, unknown>;
      try {
        expect(fs.fstatSync(descriptor).mode & 0o777).toBe(0o600);
        valid = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
      } finally {
        fs.closeSync(descriptor);
      }
      for (const invalid of [
        { ...valid, ownerPid: child.pid + 1 }, { ...valid, state: sentinel },
        { ...valid, stage: sentinel }, { ...valid, extra: sentinel },
        { ...valid, bootAttempt: 0 }, { ...valid, runId: '../../private' },
        { ...valid, stage: 'guest-boot' }, { ...valid, schemaVersion: 2 },
      ]) {
        const fixture = createReadinessFixture(JSON.stringify(invalid));
        expect(harness.readPrimaryVmProgress(fixture.file, child)).toBeUndefined();
      }
      const malformed = createReadinessFixture('{"stage":');
      expect(harness.readPrimaryVmProgress(malformed.file, child)).toBeUndefined();
      const oversized = createReadinessFixture(sentinel.repeat(4096));
      expect(() => harness.readPrimaryVmProgress(oversized.file, child)).toThrow(/inspection failed/);

      const unsafeMode = createReadinessFixture(JSON.stringify(valid));
      fs.chmodSync(unsafeMode.file, 0o644);
      expect(() => harness.readPrimaryVmProgress(unsafeMode.file, child)).toThrow(/inspection failed/);

      const symlink = createReadinessFixture();
      const target = path.join(symlink.fixtureDirectory, 'target');
      fs.writeFileSync(target, sentinel);
      fs.symlinkSync(target, symlink.file);
      expect(() => harness.readPrimaryVmProgress(symlink.file, child)).toThrow(/inspection failed/);
    });

    it('safely replaces a stale readiness record on restart and rejects unsafe existing targets', () => {
      const { recordDirectory, file } = createReadinessFixture();
      const first = createPrimaryReadinessReporter(recordDirectory);
      first.publish('ready', 'ready', 1, '/private/previous', '100.64.0.2');
      first.close();
      const second = createPrimaryReadinessReporter(recordDirectory);
      second.publish('preflight', 'starting', 0);
      second.close();
      expect(harness.readPrimaryVmProgress(file, child)).toMatchObject({
        state: 'starting', runId: null, bootAttempt: 0,
      });

      const unsafeMode = createReadinessFixture(sentinel);
      fs.chmodSync(unsafeMode.file, 0o644);
      expect(() => createPrimaryReadinessReporter(unsafeMode.recordDirectory)).toThrow(/Unsafe/);

      const symlink = createReadinessFixture();
      const symlinkTarget = path.join(symlink.fixtureDirectory, 'symlink-target');
      fs.writeFileSync(symlinkTarget, sentinel);
      fs.symlinkSync(symlinkTarget, symlink.file);
      const symlinkTargetFd = fs.openSync(symlinkTarget, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        expect(() => createPrimaryReadinessReporter(symlink.recordDirectory)).toThrow();
        expect(fs.readFileSync(symlinkTargetFd, 'utf8')).toBe(sentinel);
      } finally {
        fs.closeSync(symlinkTargetFd);
      }

      const hardlink = createReadinessFixture();
      const hardlinkTarget = path.join(hardlink.fixtureDirectory, 'hardlink-target');
      fs.writeFileSync(hardlinkTarget, sentinel);
      fs.linkSync(hardlinkTarget, hardlink.file);
      const hardlinkTargetFd = fs.openSync(hardlinkTarget, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        expect(() => createPrimaryReadinessReporter(hardlink.recordDirectory)).toThrow(/Unsafe/);
        expect(fs.readFileSync(hardlinkTargetFd, 'utf8')).toBe(sentinel);
      } finally {
        fs.closeSync(hardlinkTargetFd);
      }
    });

    const linuxIt = process.platform === 'linux' ? it : it.skip;
    linuxIt('verifies durable primary ownership and rejects substituted live resource identities', async () => {
      const { captureProcessIdentity } = require('../../../dist/cloud-hypervisor/cleanup-process');
      const owner = await captureProcessIdentity(fs.promises, process.pid);
      const namespace = fs.statSync('/proc/self/ns/net');
      const runId = 'primary';
      const vmm = {
        ...owner, networkNamespace: `net:[${namespace.ino}]`,
      };
      const record = {
        version: 1, runId, owner,
        workload: { kind: 'primary-agent', ownerId: 'primary-agent' },
        cloudHypervisorBinary: process.execPath,
        paths: {
          runDirectory: `/private/runs/${runId}`,
          cgroupPath: `/sys/fs/cgroup/awf-cloud-hypervisor/${runId}`,
          virtiofsdShareDirectory: `/private/shares/${runId}`,
        },
        network: {
          mode: 'primary', namespaceName: primary.namespaces[0],
          netnsPath: `/var/run/netns/${primary.namespaces[0]}`,
          hostForwardRuleComment: 'awf-microvm-0123456789ab', infrastructureBridge: 'awfbr0',
        },
        identities: {
          cgroup: { device: '1', inode: '789' },
          netns: { device: String(namespace.dev), inode: String(namespace.ino) },
        },
        processes: {
          vmm: {
            state: 'live', identity: vmm, executable: process.execPath,
            // The real verifier checks this against the live test process argv.
            socketPath: fs.readFileSync('/proc/self/cmdline', 'utf8').split('\0')
              .find((argument) => path.isAbsolute(argument)),
          },
        },
        mounts: [], updatedAt: new Date().toISOString(),
      };
      const journal = path.join(directory, 'journal.json');
      fs.writeFileSync(journal, JSON.stringify(record), { mode: 0o600 });
      const nodeFs = require('fs') as typeof fs;
      const open = fs.openSync;
      const stat = fs.statSync;
      const read = fs.readFileSync;
      jest.spyOn(nodeFs, 'openSync').mockImplementation((file, ...args) => open(
        file === '/run/awf-cloud-hypervisor/pending-cleanup/primary.json' ? journal : file, ...args,
      ));
      jest.spyOn(nodeFs, 'statSync').mockImplementation(((file: fs.PathLike, ...args: unknown[]) =>
        String(file) === record.network.netnsPath ? namespace : stat(file, ...args as [])) as typeof fs.statSync);
      jest.spyOn(nodeFs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) =>
        String(file) === `/proc/${process.pid}/cgroup`
          ? `0::/awf-cloud-hypervisor/${runId}\n` : read(file, ...args as [])) as typeof fs.readFileSync);
      const observed = { ...primary, processes: [{ pid: String(vmm.pid), startTime: vmm.startTime }] };
      progress = { ...progress!, runId, stage: 'ready', state: 'ready' };
      const { validateRecord } = require('../../../dist/cloud-hypervisor/cleanup-identity');
      expect(() => validateRecord(record,
        '/run/awf-cloud-hypervisor/pending-cleanup/primary.json',
        '/run/awf-cloud-hypervisor/pending-cleanup')).not.toThrow();
      const { processMatches } = require('../../../dist/cloud-hypervisor/cleanup-process');
      await expect(processMatches(fs.promises, owner)).resolves.toBe(true);
      await expect(processMatches(fs.promises, vmm, record.processes.vmm)).resolves.toBe(true);
      await expect(harness.verifyPrimaryVmIdentity(progress, child, observed)).resolves.toBe('verified');
      for (const changed of [
        { ...record, owner: { ...owner, pid: owner.pid + 1 } },
        { ...record, owner: { ...owner, startTime: '1' } },
        { ...record, workload: { kind: 'agent-enclave', ownerId: 'primary-agent', invocationId: 'a'.repeat(32) } },
        { ...record, identities: { ...record.identities, cgroup: { device: '1', inode: '790' } } },
        { ...record, identities: { ...record.identities, netns: { device: '1', inode: '2' } } },
        { ...record, processes: { vmm: { ...record.processes.vmm, socketPath: '/unrelated/socket' } } },
      ]) {
        fs.writeFileSync(journal, JSON.stringify(changed));
        await expect(harness.verifyPrimaryVmIdentity(progress, child, observed)).resolves.toBe('mismatch');
      }
    });

    it('uses the same gate for the initial, recovery, and single-executor harness launches', () => {
      const liveSource = implementationSource('runner', 'scenarios');
      const probeSource = fs.readFileSync(path.join(root,
        'scripts/ci/cloud-hypervisor-enclave-environment-probe.js'), 'utf8');
      expect(liveSource.match(/waitForPrimaryVmReadiness\(\s*(?:context\.)?awf,/g)).toHaveLength(3);
      expect(liveSource).toContain(
        "context.primaryVmResidue = await acceptanceCheck(context.failureContext, 'crash-recovery', 'primary-readiness',",
      );
      expect(probeSource).toContain('primaryVmResidue = await live.waitForPrimaryVmReadiness(');
      expect(liveSource).not.toContain('capturePrimaryVmResidue');
      expect(probeSource).not.toContain('capturePrimaryVmResidue');
      expect(probeSource.indexOf('live.waitForPrimaryVmReadiness(')).toBeLessThan(probeSource.indexOf("'tools/call'"));
    });
  });

  it('identifies the Copilot token prerequisite with its fixed stage label', () => {
    const originalExitCode = process.exitCode;
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.exitCode = 0;
      harness.reportFailure(new Error(sentinel), 'COPILOT_GITHUB_TOKEN prerequisite');
      expect(output).toHaveBeenCalledWith(expected('COPILOT_GITHUB_TOKEN prerequisite'));
      expect(JSON.stringify(output.mock.calls)).not.toContain(sentinel);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = originalExitCode;
    }
  });

  it('falls back to a constant label for unrecognized stages', () => {
    const originalExitCode = process.exitCode;
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.exitCode = 0;
      harness.reportFailure(new Error('failure'), sentinel);
      expect(output).toHaveBeenCalledWith(expected('unknown stage'));
      expect(JSON.stringify(output.mock.calls)).not.toContain(sentinel);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = originalExitCode;
    }
  });
});

describe('intermediate Cloud Hypervisor cleanup with a live primary VM', () => {
  const primary = {
    namespaces: ['awfvm-primary'],
    processes: [{ pid: '123', startTime: '456' }],
    cgroups: [{ name: 'primary', device: 1, inode: 789 }],
  };

  it('accepts the exact still-live primary and rejects added enclave residue', () => {
    expect(() => harness.assertNoVmResidue(primary, primary)).not.toThrow();
    for (const observed of [
      { ...primary, namespaces: [...primary.namespaces, 'awfvm-enclave'] },
      { ...primary, processes: [...primary.processes, { pid: '124', startTime: '457' }] },
      { ...primary, cgroups: [...primary.cgroups, { name: 'enclave', device: 1, inode: 790 }] },
    ]) {
      expect(() => harness.assertNoVmResidue(primary, observed))
        .toThrow('Cloud Hypervisor enclave resource residue remains');
    }
  });

  it('requires exactly one primary VM identity before allowing intermediate residue', () => {
    expect(() => harness.assertNoVmResidue({
      ...primary, processes: [...primary.processes, { pid: '124', startTime: '457' }],
    }, primary)).toThrow('Could not verify the live Cloud Hypervisor primary VM');
  });
});
