import type { ExecaChildProcess } from 'execa';
import type { MicrovmNetworkLifecycle } from '../microvm/network';
import { createMicrovmNetworkPlan } from '../microvm/network';
import type { CloudHypervisorApiClient } from './api-client';
import type { CloudHypervisorCgroup } from './launcher';
import type { CloudHypervisorCleanupRegistry } from './cleanup-registry';
import type { CloudHypervisorVmmIdentityManager } from './vmm-identity';
import { CloudHypervisorManager } from './manager';
import { createCloudHypervisorRunPaths } from './manager-types';

import {
  virtiofsdManagerMock, config, processMock, guestClientMock, networkConfig, guestConfig, cleanupHandleMock, vmmIdentityMock, dependencies,
} from './manager.test-utils';

  describe('stop and cleanup', () => {
  it.each([false, true])(
    'releases a reservation before cleanup when network-plan capture fails (release fails: %s)',
    async (releaseFails) => {
      const original = new Error('network-plan capture failed');
      const cleanup = cleanupHandleMock();
      (cleanup.captureNetworkPlan as jest.Mock).mockRejectedValue(original);
      const release = jest.fn().mockImplementation(async () => {
        if (releaseFails) throw new Error('reservation release failed');
      });
      const deps = dependencies({
        reserveNetwork: jest.fn(async (runId, options) => ({
          plan: createMicrovmNetworkPlan(runId, options), release,
        })),
      });
      (deps.cleanupRegistry.createPending as jest.Mock).mockResolvedValue(cleanup);
      const manager = new CloudHypervisorManager(
        config(), '/tmp/awf', deps, 'network-capture-failure', networkConfig(),
      );
      const stop = jest.spyOn(manager, 'stop');

      if (releaseFails) {
        await expect(manager.start()).rejects.toThrow(
          'Creating the durable cleanup record failed: network-plan capture failed; ' +
          'releasing the network reservation also failed: reservation release failed',
        );
      } else {
        await expect(manager.start()).rejects.toBe(original);
      }
      expect(release).toHaveBeenCalledTimes(1);
      expect(release.mock.invocationCallOrder[0]).toBeLessThan(stop.mock.invocationCallOrder[0]);
      expect(deps.createNetwork).not.toHaveBeenCalled();
      expect(deps.createRootfsPreparer).not.toHaveBeenCalled();
      expect(deps.launch).not.toHaveBeenCalled();
      stop.mockRestore();
    },
  );

  it('removes the invocation-derived short run path before releasing the VMM identity', async () => {
    const runId = 'a'.repeat(32);
    const root = `/run/awf-cloud-hypervisor/enclave-storage/${runId}`;
    const removed: string[] = [];
    const identity = vmmIdentityMock();
    (identity.cleanup as jest.Mock).mockImplementation(async () => {
      expect(removed).toContain(`${root}/runs/vm`);
    });
    const deps = dependencies({
      createRunPaths: (binary, id, workload) => createCloudHypervisorRunPaths(binary, id, workload, root),
      createVmmIdentity: jest.fn(() => identity),
      rm: jest.fn(async (directory) => { removed.push(directory); }),
    });
    const manager = new CloudHypervisorManager(config(), root, deps, runId, networkConfig());
    await manager.start();
    await manager.stop();
    expect(deps.rm).toHaveBeenCalledWith(`${root}/runs/vm`, { recursive: true, force: true });
    expect(removed).not.toContain(`${root}/runs/cloud-hypervisor/${runId}`);
    expect(identity.cleanup).toHaveBeenCalledTimes(1);
  });

  it('cleans up the network and cgroup before removing the run directory', async () => {
    const order: string[] = [];
    const deps = dependencies({
      createNetwork: jest.fn((plan) => ({
        plan,
        setup: jest.fn().mockResolvedValue(plan),
        cleanup: jest.fn(async () => {
          order.push('network');
        }),
      })),
      createCgroup: jest.fn(() => ({
        cgroupPath: '/sys/fs/cgroup/awf-cloud-hypervisor/cleanup',
        setup: jest.fn().mockResolvedValue(undefined),
        assign: jest.fn().mockResolvedValue(undefined),
        expectedLimits: jest.fn().mockReturnValue({
          memoryMax: String(768 * 1024 * 1024),
          cpuMax: '300000 100000',
          pidsMax: '256',
        }),
        cleanup: jest.fn(async () => {
          order.push('cgroup');
        }),
      } as unknown as CloudHypervisorCgroup)),
      rm: jest.fn(async () => {
        order.push('run-directory');
      }),
      createVmmIdentity: jest.fn(() => ({
        ...vmmIdentityMock(),
        cleanup: jest.fn(async () => {
          order.push('vmm-identity');
        }),
      } as unknown as CloudHypervisorVmmIdentityManager)),
    });
    const manager = new CloudHypervisorManager(
      config(),
      '/tmp/awf',
      deps,
      'cleanup',
      networkConfig(),
    );

    await manager.start();
    await manager.stop();

    expect(order).toEqual(['network', 'cgroup', 'run-directory', 'vmm-identity']);
  });

  it('commits cleanup intent before resources and removes it only after teardown', async () => {
    const order: string[] = [];
    const handle = cleanupHandleMock();
    (handle.complete as jest.Mock).mockImplementation(async () => { order.push('record-complete'); });
    const registry: CloudHypervisorCleanupRegistry = {
      hasPendingRecord: jest.fn().mockResolvedValue(false),
      reapPending: jest.fn(async () => { order.push('reap'); }),
      createPending: jest.fn(async () => {
        order.push('record-create');
        return handle;
      }),
      create: jest.fn().mockResolvedValue(handle),
    };
    const deps = dependencies({
      cleanupRegistry: registry,
      createNetwork: jest.fn((plan) => ({
        plan,
        setup: jest.fn(async () => {
          order.push('network-setup');
          return plan;
        }),
        cleanup: jest.fn(async () => { order.push('network-cleanup'); }),
      })),
      rm: jest.fn(async () => { order.push('run-directory'); }),
    });
    const manager = new CloudHypervisorManager(
      config(), '/tmp/awf', deps, 'durable-order', networkConfig(),
    );

    await manager.start();
    await manager.stop();

    expect(order.indexOf('reap')).toBeLessThan(order.indexOf('record-create'));
    expect(order.indexOf('record-create')).toBeLessThan(order.indexOf('network-setup'));
    expect(order.slice(-3)).toEqual(['network-cleanup', 'run-directory', 'record-complete']);
  });

  it('creates no network reservation when durable cleanup record creation fails', async () => {
    const release = jest.fn().mockResolvedValue(undefined);
    const deps = dependencies({
      reserveNetwork: jest.fn(async (runId, options) => ({
        plan: createMicrovmNetworkPlan(runId, options),
        release,
      })),
      cleanupRegistry: {
        hasPendingRecord: jest.fn().mockResolvedValue(false),
        reapPending: jest.fn().mockResolvedValue(undefined),
        createPending: jest.fn().mockRejectedValue(new Error('registry unavailable')),
        create: jest.fn().mockRejectedValue(new Error('registry unavailable')),
      },
    });
    const manager = new CloudHypervisorManager(
      config(),
      '/tmp/awf',
      deps,
      'record-failure',
      networkConfig(),
    );

    await expect(manager.start()).rejects.toThrow('registry unavailable');
    expect(release).not.toHaveBeenCalled();
    expect(deps.createNetwork).not.toHaveBeenCalled();
  });

  async function startGuestManager(runId: string, child = processMock()) {
    const virtiofsd = virtiofsdManagerMock();
    const deps = dependencies({
      launch: jest.fn().mockReturnValue(child),
      createVirtiofsdManager: jest.fn().mockReturnValue(virtiofsd),
      createVsockClient: jest.fn().mockReturnValue(guestClientMock()),
    });
    const manager = new CloudHypervisorManager(
      config(),
      '/tmp/awf',
      deps,
      runId,
      networkConfig(),
      guestConfig(),
    );
    await manager.start();
    await manager.startInstance();
    return { manager, deps, virtiofsd };
  }

  it('retries rootfs removal before completing the cleanup record', async () => {
    const { manager, deps } = await startGuestManager('rootfs-retry');
    const handle = await jest.mocked(deps.cleanupRegistry.createPending).mock.results[0].value;
    const removeRootfs = jest.fn()
      .mockRejectedValueOnce(new Error('rootfs removal failed'))
      .mockRejectedValueOnce(new Error('rootfs removal failed'))
      .mockResolvedValue(undefined);
    jest.mocked(deps.rm).mockImplementation(async (directory) => {
      if (directory === '/prepared') await removeRootfs();
    });

    for (let attempt = 1; attempt <= 2; attempt++) {
      await expect(manager.stop()).rejects.toThrow('rootfs removal failed');
      expect(removeRootfs).toHaveBeenCalledTimes(attempt);
      expect(handle.complete).not.toHaveBeenCalled();
      expect(manager.networkNamespace).toBeUndefined();
    }

    await manager.stop();
    expect(removeRootfs).toHaveBeenCalledTimes(3);
    expect(handle.complete).toHaveBeenCalledTimes(1);
  });

  it('quiesces and stops virtiofsd while preserving the run directory and network in keep mode', async () => {
    const { manager, deps, virtiofsd } = await startGuestManager('keep');
    const namespace = manager.networkNamespace;
    expect(namespace).toBeDefined();
    await manager.stop({ preserve: true });
    expect(manager.networkNamespace).toBe(namespace);

    const lifecycle = (deps.createNetwork as jest.Mock).mock.results[0]
      .value as MicrovmNetworkLifecycle;
    expect(virtiofsd.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.cleanup).not.toHaveBeenCalled();
    expect(deps.rm).toHaveBeenCalledWith(
      '/prepared',
      { recursive: true, force: true },
    );
    expect(deps.rm).not.toHaveBeenCalledWith(
      expect.stringContaining('/run/awf-cloud-hypervisor/'),
      expect.anything(),
    );
    const cgroup = (deps.createCgroup as jest.Mock).mock.results[0].value as CloudHypervisorCgroup;
    expect(cgroup.cleanup).toHaveBeenCalledTimes(1);
    await manager.stop();
    expect(lifecycle.cleanup).toHaveBeenCalledTimes(1);
    expect(manager.networkNamespace).toBeUndefined();
    expect(cgroup.cleanup).toHaveBeenCalledTimes(1);
  });

  async function createStartedManager() {
    const child = processMock();
    const deps = dependencies({
      launch: jest.fn().mockReturnValue(child),
    });
    const manager = new CloudHypervisorManager(
      config(),
      '/tmp/awf',
      deps,
      'keep',
      networkConfig(),
      guestConfig(),
    );
    await manager.start();
    return { manager, deps, child };
  }

  it('invokes a beforeCleanup hook after process termination but before run-directory removal', async () => {
    // Regression test: Cloud Hypervisor does not flush buffered guest
    // serial console output until its process actually exits, so
    // diagnostics collection must happen after process termination is
    // confirmed but before stop() removes the run directory those
    // diagnostic files live in. Discovered via live-KVM validation: a
    // guest boot failure produced a completely empty serial console log
    // when diagnostics were collected any earlier (e.g. before
    // vmm.shutdown()/process termination).
    const { manager, deps } = await createStartedManager();

    const beforeCleanup = jest.fn(async () => {});

    await manager.stop({ beforeCleanup });

    expect(beforeCleanup).toHaveBeenCalledTimes(1);
    expect(deps.rm).toHaveBeenCalledWith(
      expect.stringContaining('/run/awf-cloud-hypervisor/'),
      { recursive: true, force: true },
    );
    // beforeCleanup must run strictly before the run-directory removal
    // call (deps.rm), i.e. after process termination is confirmed but
    // before diagnostic files are deleted.
    const runRmIndex = (deps.rm as jest.Mock).mock.calls.findIndex(
      ([target]) => String(target).startsWith('/run/awf-cloud-hypervisor/'),
    );
    const rmCallOrder = (deps.rm as jest.Mock).mock.invocationCallOrder[runRmIndex];
    expect(beforeCleanup.mock.invocationCallOrder[0]).toBeLessThan(rmCallOrder);
  });

  it('propagates a beforeCleanup hook failure alongside other stop() errors', async () => {
    const { manager, deps } = await createStartedManager();

    await expect(
      manager.stop({
        beforeCleanup: async () => {
          throw new Error('diagnostics write failed');
        },
      }),
    ).rejects.toThrow(/diagnostics write failed/);
    // Run-directory removal must still proceed even if beforeCleanup fails.
    expect(deps.rm).toHaveBeenCalledWith(
      expect.stringContaining('/run/awf-cloud-hypervisor/'),
      { recursive: true, force: true },
    );
    const vmmIdentity = (deps.createVmmIdentity as jest.Mock).mock.results[0]
      .value as CloudHypervisorVmmIdentityManager;
    expect(vmmIdentity.cleanup).toHaveBeenCalledTimes(1);
  });

  it('retains virtiofsd and network until process termination is confirmed', async () => {
    const child = Promise.resolve({ exitCode: null }) as unknown as ExecaChildProcess<string>;
    Object.assign(child, {
      exitCode: null,
      signalCode: null,
      killed: false,
      pid: 9,
      kill: jest.fn(() => {
        Object.assign(child, { killed: true });
        return true;
      }),
    });
    const { manager, deps, virtiofsd } = await startGuestManager('termination', child);

    await expect(manager.stop()).rejects.toThrow(/stopped before network\/run-directory removal/);
    const lifecycle = (deps.createNetwork as jest.Mock).mock.results[0]
      .value as MicrovmNetworkLifecycle;
    expect(lifecycle.cleanup).not.toHaveBeenCalled();
    expect(virtiofsd.stop).toHaveBeenCalledTimes(1);
    expect(deps.rm).not.toHaveBeenCalled();

    Object.assign(child, { exitCode: 0 });
    await expect(manager.stop()).resolves.toBeUndefined();
    expect(virtiofsd.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.cleanup).toHaveBeenCalledTimes(1);
  });

  it('waits briefly for natural VM exit after guest shutdown before sending SIGTERM', async () => {
    const child = processMock();
    let sleepCalls = 0;
    const deps = dependencies({
      launch: jest.fn().mockReturnValue(child),
      createVsockClient: jest.fn().mockReturnValue(guestClientMock()),
      sleep: jest.fn(async () => {
        sleepCalls += 1;
        if (sleepCalls === 3) Object.assign(child, { exitCode: 0 });
      }),
    });
    const manager = new CloudHypervisorManager(
      config(),
      '/tmp/awf',
      deps,
      'natural-exit',
      networkConfig(),
      guestConfig(),
    );
    await manager.start();
    await manager.startInstance();
    await manager.stop();
    expect(child.kill).not.toHaveBeenCalled();
    expect(sleepCalls).toBeGreaterThan(0);
  });

  it('rolls back the network and cgroup when vm.create fails', async () => {
    const client = {
      ping: jest.fn().mockResolvedValue({ version: '53.0' }),
      vmCreate: jest.fn().mockRejectedValue(new Error('invalid disk path')),
      vmBoot: jest.fn().mockResolvedValue(undefined),
      vmInfo: jest.fn().mockResolvedValue({ state: 'Created' }),
      vmCounters: jest.fn().mockResolvedValue({}),
      vmShutdown: jest.fn().mockResolvedValue(undefined),
      vmmShutdown: jest.fn().mockResolvedValue(undefined),
    } as unknown as CloudHypervisorApiClient;
    const deps = dependencies({
      createClient: jest.fn().mockReturnValue(client),
    });
    const manager = new CloudHypervisorManager(
      config(),
      '/tmp/awf',
      deps,
      'create-failure',
      networkConfig(),
    );

    await expect(manager.start()).rejects.toThrow('invalid disk path');

    const lifecycle = (deps.createNetwork as jest.Mock).mock.results[0]
      .value as MicrovmNetworkLifecycle;
    expect(lifecycle.cleanup).toHaveBeenCalledTimes(1);
    expect(deps.rm).toHaveBeenCalled();
    const cgroup = (deps.createCgroup as jest.Mock).mock.results[0].value as CloudHypervisorCgroup;
    expect(cgroup.cleanup).toHaveBeenCalledTimes(1);
  });

  });
