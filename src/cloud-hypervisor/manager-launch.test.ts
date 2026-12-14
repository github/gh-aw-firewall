import type { MicrovmNetworkLifecycle } from '../microvm/network';
import type { MicrovmVsockClient } from '../microvm/vsock-client';
import type { CloudHypervisorApiClient } from './api-client';
import type { CloudHypervisorCgroup } from './launcher';
import type { CloudHypervisorCleanupHandle } from './cleanup-registry';
import type { CloudHypervisorVmmIdentityManager } from './vmm-identity';
import { CloudHypervisorManager } from './manager';
import { buildSupervisorBootArgs } from './manager';
import { createScriptEnclaveCloudHypervisorProfile } from './workload-profile';

import {
  hostTools, virtiofsdManagerMock, config, processMock, networkConfig, guestConfig,
  enclaveExportPlan, createTestNetworkPlan, dependencies, vmmIdentityMock, cgroupMock,
  cleanupHandleMock,
} from './manager.test-utils';

  describe('launch and boot', () => {
  it.each([true, false])('registers server storage before staging and cleans up (stage success: %s)', async success => {
    const stageServerDisk = jest.fn(async () => {
      if (!success) throw new Error('export failed');
    });
    const deps = dependencies({ stageServerDisk });
    const manager = new CloudHypervisorManager(
      config({ memoryMib: 512, vcpuCount: 1 }), '/tmp/awf', deps, 'server-test', {
        kind: 'server-enclave', artifact: 'primary', rawOutput: 'discard',
        identity: { kind: 'server-enclave', ownerId: 'server', invocationId: 'test' },
        network: { mode: 'none' }, cpuQuotaMilli: 500,
      }, undefined, undefined, true,
    );
    if (success) {
      const client = await manager.start();
      await manager.startInstance();
      expect(client.vmBoot).toHaveBeenCalledTimes(1);
      expect(deps.createCgroup).toHaveBeenCalledWith(manager.paths.cgroupPath, {
        memoryMib: 512, vcpuCount: 1, cpuQuotaMilli: 500,
      });
      expect(deps.createVsockClient).not.toHaveBeenCalled();
      await manager.stop();
    } else {
      await expect(manager.start()).rejects.toThrow('export failed');
      expect(deps.launch).not.toHaveBeenCalled();
    }
    const record = await (deps.cleanupRegistry.createPending as jest.Mock).mock.results[0].value;
    expect(record.captureRunDirectory.mock.invocationCallOrder[0]).toBeLessThan(stageServerDisk.mock.invocationCallOrder[0]);
    expect(stageServerDisk).toHaveBeenCalledWith(`${manager.paths.runDirectory}/server.raw`);
    expect(deps.createEmptyNetworkNamespace).toHaveBeenCalledTimes(1);
    expect(deps.reserveNetwork).not.toHaveBeenCalled();
    expect(deps.createVirtiofsdManager).not.toHaveBeenCalled();
    expect(deps.rm).toHaveBeenCalledWith(manager.paths.runDirectory, { recursive: true, force: true });
    expect(record.complete).toHaveBeenCalledTimes(1);
  });

  it('orders durable network setup, staging, and confined launch before VM creation', async () => {
    const deps = dependencies();
    const manager = new CloudHypervisorManager(
      config(), '/tmp/awf', deps, 'stage-order', networkConfig(), guestConfig(),
    );
    const client = await manager.start();
    const cleanup = await (deps.cleanupRegistry.createPending as jest.Mock).mock.results[0].value;
    const identity = (deps.createVmmIdentity as jest.Mock).mock.results[0].value;
    const network = (deps.createNetwork as jest.Mock).mock.results[0].value;
    const rootfs = (deps.createRootfsPreparer as jest.Mock).mock.results[0].value;
    const cgroup = (deps.createCgroup as jest.Mock).mock.results[0].value;
    const virtiofsd = (deps.createVirtiofsdManager as jest.Mock).mock.results[0].value;
    const operations = [
      deps.preflight, deps.cleanupRegistry.reapPending, deps.resolveIdentity,
      deps.cleanupRegistry.createPending, cleanup.captureArtifactSnapshot,
      identity.allocate, deps.reserveNetwork, cleanup.captureNetworkPlan,
      network.setup, rootfs.prepare, deps.mkdir, cleanup.captureRunDirectory,
      cgroup.setup, cleanup.captureCgroup, deps.copyFile, deps.copySparseFile,
      identity.validateOwnedPaths, identity.validateTapOwnership, identity.withDeviceAccess,
      cleanup.prepareProcess, deps.launch, cgroup.assign, cleanup.captureProcess,
      deps.access, client.ping, deps.verifyConfinement, virtiofsd.start,
      cleanup.captureVirtiofsdResources, client.vmCreate,
    ];
    const order = operations.map((operation) => (operation as jest.Mock).mock.invocationCallOrder[0]);
    expect(order).not.toContain(undefined);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    await manager.stop();
  });

  it.each(['cgroup assignment', 'process capture'])(
    'revokes device access before partial-start cleanup when %s fails',
    async (stage) => {
      const order: string[] = [];
      const original = new Error(stage);
      const identity = vmmIdentityMock();
      (identity.withDeviceAccess as jest.Mock).mockImplementation(async (operation) => {
        try {
          return await operation();
        } finally {
          order.push('device-access-released');
        }
      });
      const cgroup = cgroupMock();
      const cleanup = cleanupHandleMock();
      const operation = stage === 'cgroup assignment' ? cgroup.assign : cleanup.captureProcess;
      (operation as jest.Mock).mockRejectedValue(original);
      const deps = dependencies({
        createVmmIdentity: jest.fn(() => identity),
        createCgroup: jest.fn(() => cgroup),
      });
      (deps.cleanupRegistry.createPending as jest.Mock).mockResolvedValue(cleanup);
      const manager = new CloudHypervisorManager(
        config(), '/tmp/awf', deps, 'launch-failure', networkConfig(),
      );
      const stop = jest.spyOn(manager, 'stop').mockImplementation(async () => {
        order.push('cleanup');
      });

      await expect(manager.start()).rejects.toBe(original);
      expect(order).toEqual(['device-access-released', 'cleanup']);
      expect(deps.createClient).not.toHaveBeenCalled();
      stop.mockRestore();
      await manager.stop();
    },
  );

  it('builds explicit supervisor boot cmdline with PCI-required root/interface naming', () => {
    const args = buildSupervisorBootArgs(createTestNetworkPlan({
      networkInterface: { iface_id: 'eth0', host_dev_name: 'tap' },
    }), guestConfig());
    expect(args).toContain('root=/dev/vda');
    expect(args).toContain('panic=0');
    expect(args).not.toContain('panic=1');
    expect(args).toContain('awf.guest-ip=100.64.0.2');
    expect(args).toContain('awf.guest-gateway=100.64.0.1');
    expect(args).not.toContain('awf.workspace-device=');
    expect(args).toContain('awf.virtiofs=workspace:L3dvcmtzcGFjZQ:rw');
    expect(args).toContain('net.ifnames=0');
    expect(args).not.toContain('pci=off');
    expect(args).not.toContain('8.8.8.8');
  });

  it('fails fast when Cloud Hypervisor exits by signal before API readiness', async () => {
    const child = processMock();
    Object.assign(child, { signalCode: 'SIGKILL', kill: jest.fn() });
    const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const deps = dependencies({
      launch: jest.fn().mockReturnValue(child),
      access: jest.fn().mockRejectedValue(missing),
      sleep: jest.fn().mockResolvedValue(undefined),
    });
    const manager = new CloudHypervisorManager(
      config({ apiTimeoutMs: 2000 }),
      '/tmp/awf',
      deps,
      'signal',
      networkConfig(),
    );

    await expect(manager.start()).rejects.toThrow(
      /exited before API readiness with code null and signal SIGKILL/,
    );
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it('launches via the secure launcher and creates/boots the VM over the API', async () => {
    const deps = dependencies();
    const manager = new CloudHypervisorManager(
      config(),
      '/tmp/awf',
      deps,
      'run-1',
      networkConfig(),
    );
    const client = await manager.start();

    expect(deps.launch).toHaveBeenCalledWith(
      '/usr/bin/ip',
      expect.arrayContaining([
        'netns', 'exec', expect.stringMatching(/^awfvm-/),
        '/usr/bin/setpriv',
        '--reuid=2001',
        '--regid=2002',
        '--clear-groups',
      ]),
      expect.objectContaining({
        reject: false,
        extendEnv: false,
        env: { PATH: expect.stringContaining('/bin') },
      }),
    );
    const launchEnv = (deps.launch as jest.Mock).mock.calls[0][2].env as NodeJS.ProcessEnv;
    expect(Object.keys(launchEnv)).toEqual(['PATH']);
    expect(client.vmCreate).toHaveBeenCalledWith(expect.objectContaining({
      cpus: { boot_vcpus: 2, max_vcpus: 2 },
      memory: { size: 512 * 1024 * 1024 },
      payload: expect.objectContaining({ kernel: expect.stringContaining('/kernel') }),
      landlock_enable: true,
    }));
    expect(client.vmCreate).not.toHaveBeenCalledWith(expect.objectContaining({ vsock: expect.anything() }));
    expect(client.ping).toHaveBeenCalledTimes(1);
    // Regression test: Cloud Hypervisor defaults all three offloads to
    // enabled, but this network path is a fully-software bridge/veth/tap
    // chain with no real NIC downstream to finish partially-offloaded
    // frames. Live-KVM validation showed guest-to-Squid forward traffic
    // being accepted by nftables (visible via its per-rule counters) but
    // the return path never matching the established/related accept
    // rule -- disabling all three offloads removes offload-related
    // packet malformation as a possible cause, explicitly rather than
    // relying on Cloud Hypervisor's own defaults.
    expect(client.vmCreate).toHaveBeenCalledWith(expect.objectContaining({
      net: [expect.objectContaining({
        offload_tso: false,
        offload_ufo: false,
        offload_csum: false,
      })],
    }));
    expect(deps.createCgroup).toHaveBeenCalledWith(
      expect.stringContaining('awf-cloud-hypervisor/run-1'),
      { memoryMib: 512, vcpuCount: 2 },
    );
    const cgroup = (deps.createCgroup as jest.Mock).mock.results[0].value as CloudHypervisorCgroup;
    expect(cgroup.setup).toHaveBeenCalledTimes(1);
    expect(cgroup.assign).toHaveBeenCalledWith(4242);
    const cleanupRecord = await (deps.cleanupRegistry.createPending as jest.Mock).mock.results[0].value as
      CloudHypervisorCleanupHandle;
    expect((cgroup.assign as jest.Mock).mock.invocationCallOrder[0])
      .toBeLessThan((cleanupRecord.captureProcess as jest.Mock).mock.invocationCallOrder[0]);
    expect(deps.verifyConfinement).toHaveBeenCalledWith(expect.objectContaining({
      pid: 4242,
      expectedExecutable: '/opt/cloud-hypervisor',
      identity: expect.objectContaining({ uid: 2001, gid: 2002 }),
      networkNamespace: expect.stringMatching(/^awfvm-/),
      cgroupPath: expect.stringContaining('awf-cloud-hypervisor/run-1'),
      cgroupLimits: {
        memoryMax: String(768 * 1024 * 1024),
        cpuMax: '300000 100000',
        pidsMax: '256',
      },
    }));
    expect((deps.verifyConfinement as jest.Mock).mock.invocationCallOrder[0])
      .toBeLessThan((client.vmCreate as jest.Mock).mock.invocationCallOrder[0]);
    // Private run directory: ancestor levels stay traversable-only (0711,
    // root-owned); only the leaf is chowned to the non-root identity.
    expect(deps.mkdir).toHaveBeenCalledWith('/run/awf-cloud-hypervisor', { recursive: true, mode: 0o711 });
    expect(deps.chmod).toHaveBeenCalledWith('/run/awf-cloud-hypervisor', 0o711);
    expect(deps.mkdir).toHaveBeenCalledWith('/run/awf-cloud-hypervisor/cloud-hypervisor', { recursive: true, mode: 0o711 });
    expect(deps.chmod).toHaveBeenCalledWith('/run/awf-cloud-hypervisor/cloud-hypervisor', 0o711);
    expect(deps.mkdir).toHaveBeenCalledWith(
      '/run/awf-cloud-hypervisor/cloud-hypervisor/run-1',
      { recursive: true, mode: 0o700 },
    );
    expect(deps.chown).toHaveBeenCalledWith(
      '/run/awf-cloud-hypervisor/cloud-hypervisor/run-1',
      2001,
      2002,
    );
    expect(deps.copySparseFile).toHaveBeenCalledWith(
      '/usr/bin/rsync',
      '/opt/rootfs.ext4',
      '/run/awf-cloud-hypervisor/cloud-hypervisor/run-1/rootfs.ext4',
    );
    expect(deps.createNetwork).toHaveBeenCalledWith(
      expect.objectContaining({
        infrastructureBridge: 'awfbr0',
        tapOwnerUid: 2001,
        tapOwnerGid: 2002,
        tapVnetHdr: true,
      }),
      hostTools,
      expect.objectContaining({ plan: expect.objectContaining({ runId: 'run-1' }) }),
      expect.any(Object),
    );
    const lifecycle = (deps.createNetwork as jest.Mock).mock.results[0]
      .value as MicrovmNetworkLifecycle;
    expect(lifecycle.setup).toHaveBeenCalledTimes(1);
    const vmmIdentity = (deps.createVmmIdentity as jest.Mock).mock.results[0]
      .value as CloudHypervisorVmmIdentityManager;
    expect(vmmIdentity.allocate).toHaveBeenCalledTimes(1);
    expect(vmmIdentity.validateTapOwnership).toHaveBeenCalledWith(
      '/usr/bin/ip',
      expect.stringMatching(/^awfvm-/),
      expect.stringMatching(/^vmt/),
    );
    expect(vmmIdentity.withDeviceAccess).toHaveBeenCalledTimes(1);
  });

  it('reuses a verified artifact snapshot instead of running preflight again', async () => {
    const deps = dependencies();
    const verified = await deps.preflight(config());
    (deps.preflight as jest.Mock).mockReset().mockRejectedValue(
      new Error('preflight must not rerun'),
    );
    const manager = new CloudHypervisorManager(
      config(),
      '/tmp/awf',
      deps,
      'verified-snapshot',
      networkConfig(),
      undefined,
      verified,
    );

    await expect(manager.start()).resolves.toBeDefined();
    expect(deps.preflight).not.toHaveBeenCalled();
    expect(deps.copySparseFile).toHaveBeenCalledWith(
      '/usr/bin/rsync',
      verified.rootfsPath,
      expect.stringContaining('/rootfs.ext4'),
    );
  });

  it('terminates the partial process and removes its run directory on readiness failure', async () => {
    const child = processMock();
    const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const deps = dependencies({
      launch: jest.fn().mockReturnValue(child),
      access: jest.fn().mockRejectedValue(missing),
      sleep: jest.fn(async () => new Promise((resolve) => setTimeout(resolve, 2))),
    });
    const manager = new CloudHypervisorManager(
      config({ apiTimeoutMs: 1 }),
      '/tmp/awf',
      deps,
      'partial',
      networkConfig(),
    );

    await expect(manager.start()).rejects.toThrow(/API socket was not ready/);
    expect(child.kill).toHaveBeenCalledWith(
      'SIGTERM',
      { forceKillAfterTimeout: 2_000 },
    );
    expect(deps.rm).toHaveBeenCalledWith(
      '/run/awf-cloud-hypervisor/cloud-hypervisor/partial',
      { recursive: true, force: true },
    );
    const lifecycle = (deps.createNetwork as jest.Mock).mock.results[0]
      .value as MicrovmNetworkLifecycle;
    expect(lifecycle.cleanup).toHaveBeenCalledTimes(1);
    const cgroup = (deps.createCgroup as jest.Mock).mock.results[0].value as CloudHypervisorCgroup;
    expect(cgroup.cleanup).toHaveBeenCalledTimes(1);
    const vmmIdentity = (deps.createVmmIdentity as jest.Mock).mock.results[0]
      .value as CloudHypervisorVmmIdentityManager;
    expect(vmmIdentity.cleanup).toHaveBeenCalledTimes(1);
  });

  it('fails closed and never creates a VM when runtime confinement verification fails', async () => {
    const child = processMock();
    const deps = dependencies({
      launch: jest.fn().mockReturnValue(child),
      verifyConfinement: jest.fn().mockRejectedValue(
        new Error('Cloud Hypervisor CapEff does not match launch policy'),
      ),
    });
    const manager = new CloudHypervisorManager(
      config(),
      '/tmp/awf',
      deps,
      'unconfined',
      networkConfig(),
    );

    await expect(manager.start()).rejects.toThrow(/CapEff does not match launch policy/);
    const client = (deps.createClient as jest.Mock).mock.results[0].value as CloudHypervisorApiClient;
    expect(client.ping).toHaveBeenCalledTimes(1);
    expect(client.vmCreate).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith(
      'SIGTERM',
      { forceKillAfterTimeout: 2_000 },
    );
  });

  it('refuses to launch without host-side network enforcement', async () => {
    const deps = dependencies();
    const manager = new CloudHypervisorManager(config(), '/tmp/awf', deps, 'unsafe');

    await expect(manager.start()).rejects.toThrow(/unfiltered microVM/);
    expect(deps.preflight).not.toHaveBeenCalled();
    expect(deps.launch).not.toHaveBeenCalled();
  });

  it('keeps script-enclave execution fail-closed before filesystem or VM side effects', async () => {
    const deps = dependencies();
    const manager = new CloudHypervisorManager(
      config(),
      '/tmp/awf',
      deps,
      'script-enclave',
      createScriptEnclaveCloudHypervisorProfile({
        enclaveId: 'script-entry',
        invocationId: 'b'.repeat(32),
        guest: {
          supervisorBinaryPath: '/opt/awf-supervisor',
          supervisorSha256: 'a'.repeat(64),
        },
        exportPlan: enclaveExportPlan('script'),
      }),
    );

    await expect(manager.start()).rejects.toThrow(
      /script-enclave execution is not implemented; refusing to fall back/,
    );
    expect(deps.preflight).not.toHaveBeenCalled();
    expect(deps.reserveNetwork).not.toHaveBeenCalled();
    expect(deps.createNetwork).not.toHaveBeenCalled();
    expect(deps.createEmptyNetworkNamespace).not.toHaveBeenCalled();
    expect(deps.cleanupRegistry.createPending).not.toHaveBeenCalled();
    expect(deps.createVirtiofsdManager).not.toHaveBeenCalled();
    expect(deps.launch).not.toHaveBeenCalled();
  });

  it('includes the closed storage budget only in the trusted enclave host cgroup', async () => {
    const deps = dependencies();
    const profile = createScriptEnclaveCloudHypervisorProfile({
      enclaveId: 'script-entry',
      invocationId: 'b'.repeat(32),
      guest: {
        supervisorBinaryPath: '/opt/awf-supervisor',
        supervisorSha256: 'a'.repeat(64),
      },
      exportPlan: enclaveExportPlan('script'),
    });
    const manager = new CloudHypervisorManager(
      config(), '/tmp/awf', deps, 'script-storage', profile, undefined, undefined, true,
    );
    const client = await manager.start();
    expect(deps.createCgroup).toHaveBeenCalledWith(
      expect.any(String),
      {
        memoryMib: 768, vcpuCount: 1, cpuQuotaMilli: 500,
        writableStorageBytes: 1024 * 1024 * 1024,
      },
    );
    expect(client.vmCreate).toHaveBeenCalledWith(expect.objectContaining({
      memory: expect.objectContaining({ size: 768 * 1024 * 1024 }),
    }));
    await manager.stop();
  });

  it.each([undefined, 96])('configures rootfs and virtio-fs with a legacy supervisor (scratch MiB=%s), then stops daemons after the VMM', async (scratchMib) => {
    const order: string[] = [];
    const child = processMock();
    const virtiofsd = virtiofsdManagerMock();
    (virtiofsd.stop as jest.Mock).mockImplementation(async () => {
      order.push('virtiofsd');
      expect(child.exitCode).toBe(0);
    });

    const guestClient = {
      connect: jest.fn().mockResolvedValue({
        version: 1,
        type: 'ready',
        requestId: 'control',
        capabilities: { stdin: true, tty: false, resize: false },
      }),
      execute: jest.fn().mockResolvedValue({
        requestId: 'command',
        exitCode: 0,
        signal: null,
        timedOut: false,
      }),
      shutdown: jest.fn().mockResolvedValue(undefined),
      destroy: jest.fn(),
    } as unknown as MicrovmVsockClient;
    const deps = dependencies({
      launch: jest.fn().mockReturnValue(child),
      createVirtiofsdManager: jest.fn().mockReturnValue(virtiofsd),
      createVsockClient: jest.fn().mockReturnValue(guestClient),
    });
    const manager = new CloudHypervisorManager(
      config({ scratchMib }),
      '/tmp/awf',
      deps,
      'guest',
      networkConfig({
        controlPeers: [{ ip: '172.30.0.60', ports: [8080] }],
        hostAliases: { 'awmg-mcpg': '172.30.0.60' },
      }),
      { ...guestConfig(), identity: { uid: 3001, gid: 3002 } },
    );

    const client = await manager.start();
    expect((deps.createRootfsPreparer as jest.Mock).mock.calls[0][0].scratchMib).toBe(scratchMib);
    expect((client.vmCreate as jest.Mock).mock.calls[0][0].payload.cmdline).toContain(
      scratchMib === undefined ? 'init=/usr/sbin/awf-supervisor' : 'init=/usr/sbin/awf-scratch-init',
    );
    expect(deps.createVirtiofsdManager).toHaveBeenCalledWith(
      '/opt/virtiofsd',
      '/run/awf-cloud-hypervisor/cloud-hypervisor/guest',
      '/run/awf-cloud-hypervisor/virtiofsd/guest',
      expect.objectContaining({ uid: 2001, gid: 2002 }),
      { uid: 3001, gid: 3002 },
      expect.anything(),
      expect.objectContaining({ mount: hostTools.mount, umount: hostTools.umount }),
      expect.anything(),
    );
    expect(deps.createRootfsPreparer).toHaveBeenCalledWith(
      expect.objectContaining({
        hostAliases: {
          'api-proxy': '172.30.0.30',
          'awmg-mcpg': '172.30.0.60',
        },
      }),
      hostTools,
      expect.any(Function),
    );
    const writableRootfsCopy = (deps.createRootfsPreparer as jest.Mock).mock.calls[0][2];
    await writableRootfsCopy(
      '/snapshot/rootfs.ext4',
      '/tmp/awf/cloud-hypervisor-rootfs/guest/rootfs.ext4',
    );
    expect(deps.copySparseFile).toHaveBeenCalledWith(
      '/usr/bin/rsync',
      '/snapshot/rootfs.ext4',
      '/tmp/awf/cloud-hypervisor-rootfs/guest/rootfs.ext4',
    );
    expect(deps.createNetwork).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedEndpoints: expect.arrayContaining([
          { name: 'control-peer', ip: '172.30.0.60', port: 8080 },
        ]),
      }),
      hostTools,
      expect.objectContaining({ plan: expect.objectContaining({ runId: 'guest' }) }),
      expect.any(Object),
    );
    expect(client.vmCreate).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({
        cmdline: expect.stringContaining(
          scratchMib === undefined ? 'init=/usr/sbin/awf-supervisor' : 'init=/usr/sbin/awf-scratch-init',
        ),
      }),
      memory: expect.objectContaining({ shared: true }),
      disks: [expect.objectContaining({ id: 'rootfs', image_type: 'Raw', readonly: false })],
      fs: [expect.objectContaining({
        tag: 'workspace',
        socket: '/run/virtiofs-0.sock',
        num_queues: 1,
        queue_size: 1024,
      })],
      vsock: expect.objectContaining({ cid: 3 }),
    }));
    const vmConfig = (client.vmCreate as jest.Mock).mock.calls[0][0];
    expect(vmConfig.landlock_rules).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '/workspace' }),
    ]));
    const vmmIdentity = (deps.createVmmIdentity as jest.Mock).mock.results[0]
      .value as CloudHypervisorVmmIdentityManager;
    expect(vmmIdentity.validateOwnedPaths).not.toHaveBeenCalledWith([
      '/run/awf-cloud-hypervisor/cloud-hypervisor/guest/awf-vsock.socket',
    ]);
    await manager.startInstance();
    expect(client.vmBoot).toHaveBeenCalledTimes(1);
    expect(vmmIdentity.validateOwnedPaths).toHaveBeenCalledWith([
      '/run/awf-cloud-hypervisor/cloud-hypervisor/guest/awf-vsock.socket',
    ]);
    const ownershipValidationOrder = (vmmIdentity.validateOwnedPaths as jest.Mock)
      .mock.invocationCallOrder;
    const vsockOwnershipValidationOrder =
      ownershipValidationOrder[ownershipValidationOrder.length - 1];
    expect(vsockOwnershipValidationOrder).toBeGreaterThan(
      (client.vmBoot as jest.Mock).mock.invocationCallOrder[0],
    );
    expect((deps.createVsockClient as jest.Mock).mock.invocationCallOrder[0])
      .toBeGreaterThan(vsockOwnershipValidationOrder);
    expect(deps.createVsockClient).toHaveBeenCalledWith(
      expect.stringContaining('/run/awf-cloud-hypervisor/cloud-hypervisor/guest/awf-vsock.socket'),
      52,
      5000,
    );
    await expect(manager.execute({
      requestId: 'command',
      argv: ['true'],
      env: {},
      cwd: '/workspace',
      uid: 1000,
      gid: 1000,
    })).resolves.toEqual(expect.objectContaining({ exitCode: 0 }));
    const forwardedRequest = (guestClient.execute as jest.Mock).mock.calls[0][0];
    await manager.execute({
      requestId: 'internal-probe',
      argv: ['true'],
      env: {},
      cwd: '/workspace',
      uid: 1000,
      gid: 1000,
      auditOutput: false,
    });
    const internalRequest = (guestClient.execute as jest.Mock).mock.calls[1][0];
    expect(internalRequest).not.toHaveProperty('auditOutput');
    expect(internalRequest).not.toHaveProperty('rawStdout');
    expect(internalRequest).not.toHaveProperty('rawStderr');
    const rawGuestStdout = Buffer.concat([
      Buffer.from('discarded prefix'),
      Buffer.alloc(1024 * 1024, 0x7a),
    ]);
    forwardedRequest.rawStdout.write(rawGuestStdout);
    forwardedRequest.rawStderr.write(Buffer.from([0xff, 0x00, 0xfe]));
    await manager.collectDiagnostics('/tmp/diagnostics');
    expect(deps.writeFile).toHaveBeenCalledWith(
      '/tmp/diagnostics/guest-stdout.raw.log',
      Buffer.alloc(1024 * 1024, 0x7a),
      { mode: 0o600 },
    );
    expect(deps.writeFile).toHaveBeenCalledWith(
      '/tmp/diagnostics/guest-stderr.raw.log',
      Buffer.from([0xff, 0x00, 0xfe]),
      { mode: 0o600 },
    );
    await manager.collectGuestOutputAudit('/tmp/audit/cloud-hypervisor');
    expect(deps.writeFile).toHaveBeenCalledWith(
      '/tmp/audit/cloud-hypervisor/guest-stdout.raw.log',
      Buffer.alloc(1024 * 1024, 0x7a),
      { mode: 0o600 },
    );
    await manager.stop();

    expect(guestClient.shutdown).toHaveBeenCalledTimes(1);
    expect(client.vmShutdown).toHaveBeenCalledTimes(1);
    expect(client.vmmShutdown).toHaveBeenCalledTimes(1);
    expect(virtiofsd.stop).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['virtiofsd']);
  });
  });
