import { PassThrough } from 'stream';
import type { WrapperConfig } from '../types';
import { config, createBackend, harness, useHostEligibilityMock } from './runtime-backend.test-utils';

async function startNestedKvmProbeCase() {
  const { manager, deps } = harness();
  manager.execute.mockReset().mockResolvedValueOnce({
    requestId: 'network-ready', exitCode: 0, signal: null, timedOut: false,
  }).mockResolvedValueOnce({
    requestId: 'probe', exitCode: 0, signal: null, timedOut: false,
  }).mockResolvedValueOnce({
    requestId: 'agent', exitCode: 0, signal: null, timedOut: false,
  });
  const backend = createBackend(
    config({ enableApiProxy: true } as Partial<WrapperConfig>),
    deps,
  );

  await backend.start('/tmp/awf', ['github.com']);

  const probeCall = manager.execute.mock.calls[1][0];
  return { probeCall, script: probeCall.argv[2] as string };
}

describe('Cloud Hypervisor runtime backend', () => {
  useHostEligibilityMock();

  describe('readiness probing', () => {
    it('captures a bounded version probe in the ready guest with the actual command identity and environment', async () => {
      const { manager, deps } = harness();
      const backend = createBackend(config(), deps);
      await expect(backend.probeHarness!('probe')).rejects.toThrow('not ready');
      await backend.start('/tmp/awf', ['github.com']);
      manager.execute.mockReset().mockImplementationOnce(async request => {
        request.stdout.write('/guest/copilot\n1.2.3\n');
        request.stderr.write('Bearer discarded');
        return { requestId: request.requestId, exitCode: 0, signal: null, timedOut: false };
      }).mockResolvedValueOnce({ requestId: 'agent', exitCode: 23, signal: null, timedOut: false });
      expect(await backend.probeHarness!('probe')).toMatchObject({
        stdout: '/guest/copilot\n1.2.3\n', exitCode: 0, timedOut: false, overflow: false,
      });
      await backend.exec('/tmp/awf', []);
      const probe = manager.execute.mock.calls[0][0];
      const execution = manager.execute.mock.calls[1][0];
      expect(probe).toMatchObject({
        argv: ['/bin/sh', '-lc', 'probe'], timeoutMs: 10_000,
        cwd: execution.cwd, uid: execution.uid, gid: execution.gid, tty: false,
        auditOutput: false,
      });
      expect(probe.env).toBe(execution.env);
      expect((deps.stderr as PassThrough).read()).toBeNull();
      await backend.stop();
      await expect(backend.probeHarness!('probe')).rejects.toThrow('not ready');
    });

    it('classifies guest probe timeout and output overflow without retaining stderr', async () => {
      const { manager, deps } = harness();
      const backend = createBackend(config(), deps);
      await backend.start('/tmp/awf', []);
      manager.execute.mockReset().mockImplementation(async request => {
        request.stdout.write('x'.repeat(100_000));
        request.stderr.write('secret');
        return { requestId: request.requestId, exitCode: 124, signal: null, timedOut: true };
      });
      const result = await backend.probeHarness!('probe');
      expect(result).toMatchObject({ timedOut: true, overflow: true, exitCode: 124 });
      expect(Buffer.byteLength(result.stdout)).toBe(4097);
      await backend.stop();
    });

    it('stops the partial VM when readiness probing fails', async () => {
      const { manager, deps } = harness();
      manager.execute.mockReset().mockImplementation(async (request) => ({
        requestId: request.requestId,
        exitCode: request.requestId.startsWith('probe-network-ready-') ? 0 : 41,
        signal: null,
        timedOut: false,
      }));
      const backend = createBackend(config(), deps);

      await expect(backend.start('/tmp/awf', ['github.com']))
        .rejects.toThrow(/connectivity probe failed/);
      expect(manager.stop).toHaveBeenCalledTimes(3);
      expect(deps.createManager).toHaveBeenCalledTimes(3);
      expect(deps.sleep).toHaveBeenNthCalledWith(1, 5_000);
      expect(deps.sleep).toHaveBeenNthCalledWith(2, 10_000);
    });

    it('waits with bounded backoff for the complete guest data plane before probing connectivity', async () => {
      const { manager, deps } = harness();
      const backend = createBackend(config(), deps);

      await backend.start('/tmp/awf', ['github.com']);

      const networkReadyCall = manager.execute.mock.calls[0][0];
      expect(networkReadyCall.argv.slice(0, 2)).toEqual(['/bin/sh', '-c']);
      expect(networkReadyCall.argv[2]).toContain('ip link show dev lo');
      expect(networkReadyCall.argv[2]).toContain("ip -4 addr show dev lo");
      expect(networkReadyCall.argv[2]).toContain("127.0.0.1/8");
      expect(networkReadyCall.argv[2]).toContain("interface='eth0'");
      expect(networkReadyCall.argv[2]).toContain("address='100.64.0.2/30'");
      expect(networkReadyCall.argv[2]).toContain("gateway='100.64.0.1'");
      expect(networkReadyCall.argv[2]).toContain('state UP');
      expect(networkReadyCall.argv[2]).toContain('ip route show default');
      expect(networkReadyCall.argv[2]).toContain('while [ "$attempt" -le 10 ]');
      expect(networkReadyCall.argv[2]).toContain('delay=$((delay * 2))');
      expect(networkReadyCall.timeoutMs).toBe(90_000);
      expect(manager.execute.mock.calls[1][0].argv[2]).toContain('nc -v -z');
      expect(manager.execute.mock.invocationCallOrder[0])
        .toBeLessThan(manager.execute.mock.invocationCallOrder[1]);
    });

    it('retries the boot and fails with structured diagnostics when the data plane stays down', async () => {
      const { manager, deps } = harness();
      manager.execute.mockReset().mockResolvedValue({
        requestId: 'network-ready',
        exitCode: 1,
        signal: null,
        timedOut: false,
      });
      const backend = createBackend(config(), deps);

      await expect(backend.start('/tmp/awf', ['github.com'])).rejects.toMatchObject({
        code: 'CLOUD_HYPERVISOR_RETRYABLE_READINESS',
        stage: 'guest-network-readiness',
        bootAttempt: 3,
        diagnosticDirectories: [
          '/tmp/awf/diagnostics/cloud-hypervisor/boot-attempt-1',
          '/tmp/awf/diagnostics/cloud-hypervisor/boot-attempt-2',
          '/tmp/awf/diagnostics/cloud-hypervisor/boot-attempt-3',
        ],
      });
      expect(manager.execute).toHaveBeenCalledTimes(3);
      expect(manager.stop).toHaveBeenCalledTimes(3);
      expect(deps.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('stage=guest-network-readiness status=failed boot-attempt=3/3'),
      );
    });

    it('includes captured guest stdout/stderr in the readiness probe failure message', async () => {
      // Regression test: a bare exit code alone doesn't say which leg of the
      // compound nc-then-wget probe command failed or why. Capture (bounded)
      // stdout/stderr from the probe execution and surface it in the thrown
      // error for faster live-KVM triage.
      const { manager, deps } = harness();
      manager.execute.mockReset().mockImplementation(async (request) => {
        if (request.requestId.startsWith('probe-network-ready-')) {
          return { requestId: request.requestId, exitCode: 0, signal: null, timedOut: false };
        }
        if (request.requestId.startsWith('probe-netdiag-')) {
          return { requestId: request.requestId, exitCode: 0, signal: null, timedOut: false };
        }
        if (request.requestId.startsWith('probe-')) {
          request.stderr?.write('wget: can\'t connect to remote host: Connection refused\n');
          return { requestId: request.requestId, exitCode: 1, signal: null, timedOut: false };
        }
        throw new Error(`unexpected request ${request.requestId}`);
      });
      const backend = createBackend(config(), deps);

      await expect(backend.start('/tmp/awf', ['github.com'])).rejects.toThrow(
        /connectivity probe failed with exit code 1 \(stderr: wget: can't connect to remote host: Connection refused\)/,
      );
    });

    it('includes captured guest network state (ip addr/route) in the readiness probe failure message', async () => {
      // Regression test: a probe failure with empty stdout/stderr (BusyBox
      // nc/wget are often silent on connection failure) still needs enough
      // context to diagnose live-KVM guest networking issues. A best-effort
      // follow-up `ip addr show; ip route show` call is issued only after
      // the main probe fails, and its output is folded into the error.
      const { manager, deps } = harness();
      manager.execute.mockReset().mockImplementation(async (request) => {
        if (request.requestId.startsWith('probe-network-ready-')) {
          return { requestId: request.requestId, exitCode: 0, signal: null, timedOut: false };
        }
        if (request.requestId.startsWith('probe-netdiag-')) {
          request.stdout?.write('1: lo: <LOOPBACK,UP>\n---\ndefault via 100.115.75.109 dev eth0\n');
          return { requestId: request.requestId, exitCode: 0, signal: null, timedOut: false };
        }
        return { requestId: request.requestId, exitCode: 1, signal: null, timedOut: false };
      });
      const backend = createBackend(config(), deps);

      await expect(backend.start('/tmp/awf', ['github.com'])).rejects.toThrow(
        /guest network state: 1: lo: <LOOPBACK,UP>/,
      );
      expect(manager.execute).toHaveBeenCalledTimes(9);
      const netDiagCall = manager.execute.mock.calls[2][0];
      expect(netDiagCall.argv).toEqual(['/bin/sh', '-c', 'ip addr show; echo ---; ip route show; echo ---; ip neigh show']);
    });

    it('probes guest connectivity with the ARC build-tools baseline nc/wget commands', async () => {
      // Keep this regression coverage independent of curl-specific HTTP
      // behavior. The original BusyBox guest exposed the issue after every
      // boot reached vsock readiness but the connectivity probe exited 127.
      const { probeCall, script } = await startNestedKvmProbeCase();
      expect(probeCall.argv[0]).toBe('/bin/sh');
      expect(probeCall.argv[1]).toBe('-c');
      expect(script).not.toContain('curl');
      expect(script).toContain('nc -v -z');
      expect(script).toContain('wget');
      // The API proxy request must bypass the guest's HTTP(S)_PROXY env vars
      // (it targets the sidecar directly, not through Squid) and must only
      // run if the Squid reachability check already succeeded.
      expect(script).toContain("probe_leg 'squid' 'nc -v -z");
      expect(script).toContain("probe_leg 'api-proxy' 'unset HTTP_PROXY");
      expect(script).toContain("|| exit $?");
      expect(script).toContain('wget -q -T 20');
      expect(script).toContain('if [ "$attempt" -ge 3 ]');
      expect(script).toContain('connectivity leg=$leg exhausted attempts=$attempt');
      expect(script).toContain('permanent-command-failure');
      expect(script).toContain('sleep "$delay"');
      expect(script).toContain('delay=$((delay * 2))');
    });

    it('uses bounded API proxy retries and an overall probe budget tolerant of nested-KVM scheduling delays', async () => {
      // Regression test: live-KVM validation confirmed (via captured host
      // network diagnostics) that the tap/nftables/vnet_hdr path was fully
      // correct -- Squid's response packets reached the host-side veth --
      // yet the probe still timed out, because the guest's own vCPU was
      // scheduled so rarely under nested virtualization on GitHub-hosted
      // runners that a short-lived `nc -z -w 5` couldn't get enough real
      // CPU time to complete its connect() within that 5-second budget.
      // Raised both the per-command timeouts and the overall exec budget
      // to match the same generous, nested-KVM-tolerant convention used for
      // guest boot readiness (see CLOUD_HYPERVISOR_GUEST_READY_MAX_WAIT_MS).
      const { probeCall, script } = await startNestedKvmProbeCase();
      expect(script).toContain('nc -v -z -w 60');
      expect(script).toContain('wget -q -T 20');
      expect(script).toContain('attempt=1');
      expect(script).toContain('delay=2');
      expect(script).toContain('if [ "$attempt" -ge 3 ]');
      expect(probeCall.timeoutMs).toBe(282_000);
    });

    it('recovers in the same invocation by recreating a VM after a classified readiness failure', async () => {
      const { manager, deps } = harness();
      let readinessCalls = 0;
      manager.execute.mockReset().mockImplementation(async (request) => {
        if (request.requestId.startsWith('probe-network-ready-')) {
          readinessCalls += 1;
          return {
            requestId: request.requestId,
            exitCode: readinessCalls === 1 ? 1 : 0,
            signal: null,
            timedOut: false,
          };
        }
        return { requestId: request.requestId, exitCode: 0, signal: null, timedOut: false };
      });
      const backend = createBackend(config(), deps);

      await expect(backend.start('/tmp/awf', ['github.com'])).resolves.toBeUndefined();

      expect(deps.createManager).toHaveBeenCalledTimes(2);
      expect(manager.stop).toHaveBeenCalledTimes(1);
      expect(deps.sleep).toHaveBeenCalledWith(5_000);
      expect(manager.collectDiagnostics).toHaveBeenCalledWith(
        '/tmp/awf/diagnostics/cloud-hypervisor/boot-attempt-1',
      );
    });

    it('fails fast without boot recovery for a permanent connectivity configuration error', async () => {
      const { manager, deps } = harness();
      manager.execute.mockReset().mockImplementation(async (request) => ({
        requestId: request.requestId,
        exitCode: request.requestId.startsWith('probe-network-ready-') ? 0 : 127,
        signal: null,
        timedOut: false,
      }));
      const backend = createBackend(config(), deps);

      await expect(backend.start('/tmp/awf', ['github.com']))
        .rejects.toThrow(/connectivity configuration is invalid/);
      expect(deps.createManager).toHaveBeenCalledTimes(1);
      expect(deps.sleep).not.toHaveBeenCalled();
      expect(manager.stop).toHaveBeenCalledTimes(1);
    });

  });
});
