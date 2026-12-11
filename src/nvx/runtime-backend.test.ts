import type { WrapperConfig } from '../types';
import type { MicrovmInfrastructureSnapshot } from '../microvm/infrastructure';
import type { NvxOneShotExecutionResult } from './one-shot-adapter';
import { withInputPreflight } from '../input-preflight';
import { shellSingleQuote } from '../cloud-hypervisor/backend-utils';
import {
  nvxRuntimeTestHelpers,
  type NvxRuntimeBackendDependencies,
} from './runtime-backend';

const originalPlatform = process.platform;
const originalArch = process.arch;

function nvxConfig(): WrapperConfig {
  return {
    containerRuntime: 'nvx',
    workDir: '/tmp/awf-work',
    agentCommand: 'echo hello',
    networkIsolation: true,
    legacySecurity: false,
    enableApiProxy: true,
    enableDind: false,
    enableHostAccess: false,
    tty: false,
    nvx: {
      previewEnabled: true,
      mountPolicy: 'workspace-only',
      layerPath: '/opt/nvx/distro.layer',
      artifactManifestPath: '/opt/nvx/manifest.json',
      artifactManifestBundlePath: '/opt/nvx/manifest.sigstore.jsonl',
      openvmmPath: '/opt/nvx/openvmm',
      kernelPath: '/opt/nvx/kernel',
      initramfsPath: '/opt/nvx/initramfs',
      memoryMib: 512,
      memoryMaxBytes: 512 * 1024 * 1024,
      pidsMax: 128,
    },
  } as WrapperConfig;
}

function infrastructureSnapshot(): MicrovmInfrastructureSnapshot {
  return {
    networkId: 'awf-nvx-net',
    bridgeName: 'awf-nvx0',
    subnet: '172.31.0.0/24',
    gateway: '172.31.0.1',
    squidIp: '172.31.0.10',
    apiProxyIp: '172.31.0.30',
    topologyPeerIps: {},
    revalidate: jest.fn().mockResolvedValue(undefined),
  };
}

function harness(overrides: Partial<NvxRuntimeBackendDependencies> = {}) {
  const executeMock = jest.fn<Promise<NvxOneShotExecutionResult>, []>().mockResolvedValue({
    exitCode: 0,
    category: 'success',
    signal: null,
    timedOut: false,
    rawStdoutTail: Buffer.alloc(0),
    rawStderrTail: Buffer.alloc(0),
  } as NvxOneShotExecutionResult);
  const manager = { execute: executeMock };
  const createManager = jest.fn().mockReturnValue(manager) as unknown as
    NvxRuntimeBackendDependencies['createManager'];

  const dependencies: NvxRuntimeBackendDependencies = {
    startInfrastructure: jest.fn().mockResolvedValue(undefined),
    resolveTrustedIpTool: jest.fn().mockResolvedValue('/usr/sbin/ip'),
    resolveInfrastructure: jest.fn().mockResolvedValue(infrastructureSnapshot()),
    createManager,
    identity: jest.fn().mockReturnValue({ uid: 1000, gid: 1000 }),
    resolveExports: jest.fn().mockResolvedValue([
      { tag: 'workspace', source: '/home/runner/work/repo', target: '/workspace', mode: 'rw' },
    ]),
    planLiveMounts: jest.fn().mockResolvedValue({
      mounts: [{
        tag: 'workspace',
        guestTarget: '/workspace',
        hostPath: '/home/runner/work/repo',
        mode: 'rw',
        deniedPaths: [],
        allowedPaths: [],
        writablePaths: [],
      }],
      writePlan: {},
    }),
    createGuestConfigLayer: jest.fn().mockReturnValue({
      stage: jest.fn().mockResolvedValue('/tmp/awf-work/nvx-guest-layer/custom-layer'),
      cleanup: jest.fn().mockResolvedValue(undefined),
    }) as unknown as NvxRuntimeBackendDependencies['createGuestConfigLayer'],
    isSelfHostedRunner: jest.fn().mockReturnValue(false),
    assertSelfHostedOperatorIdentity: jest.fn(),
    checkSelfHostedHost: jest.fn().mockResolvedValue(undefined),
    randomRunId: jest.fn().mockReturnValue('a'.repeat(32)),
    logger: {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
    },
    ...overrides,
  };

  return { dependencies, executeMock, createManager, manager };
}

describe('NvxRuntimeBackend', () => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    Object.defineProperty(process, 'arch', { value: 'x64' });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    Object.defineProperty(process, 'arch', { value: originalArch });
  });

  it('includes declared input checks in the privilege-dropped guest run script', async () => {
    const config = { ...nvxConfig(), inputDirs: ['/workspace/inputs'] };
    const { dependencies } = harness();
    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(config, dependencies);
    await backend.start(config.workDir, ['example.com']);
    await backend.exec(config.workDir, ['example.com']);
    expect(dependencies.createGuestConfigLayer).toHaveBeenCalledWith(expect.objectContaining({
      runScript: expect.stringContaining(shellSingleQuote(withInputPreflight(config.agentCommand, config.inputDirs))),
    }));
  });

  it('starts host infrastructure and resolves microVM infrastructure using a trusted ip tool before executing', async () => {
    const { dependencies } = harness();
    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(nvxConfig(), dependencies);

    const onNetworkReady = jest.fn();
    const onInfrastructureReady = jest.fn();
    await backend.start(
      '/tmp/awf-work',
      ['example.com'],
      '/tmp/awf-work/logs',
      false,
      onNetworkReady,
      onInfrastructureReady,
    );

    expect(dependencies.startInfrastructure).toHaveBeenCalledWith(
      '/tmp/awf-work',
      ['example.com'],
      '/tmp/awf-work/logs',
      false,
      onNetworkReady,
      onInfrastructureReady,
    );
    expect(dependencies.resolveTrustedIpTool).toHaveBeenCalled();
    expect(dependencies.resolveInfrastructure).toHaveBeenCalledWith(true, '/usr/sbin/ip', undefined);
  });


  it('rejects preflight when the preview flag is not set, without falling back', async () => {
    const { dependencies } = harness();
    const config = nvxConfig();
    config.nvx = { ...config.nvx!, previewEnabled: false };
    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(config, dependencies);

    await expect(backend.preflight()).rejects.toThrow(/explicit --nvx-preview opt-in/);
    expect(dependencies.startInfrastructure).not.toHaveBeenCalled();
  });

  it('runs self-hosted host checks only on self-hosted runners, before infrastructure starts', async () => {
    const hosted = harness();
    await nvxRuntimeTestHelpers.createBackendWithDependencies(nvxConfig(), hosted.dependencies)
      .start('/tmp/awf-work', ['example.com']);
    expect(hosted.dependencies.checkSelfHostedHost).not.toHaveBeenCalled();

    const failure = new Error('Self-hosted NVX requires Ubuntu 24.04');
    const selfHosted = harness({
      isSelfHostedRunner: jest.fn().mockReturnValue(true),
      checkSelfHostedHost: jest.fn().mockRejectedValue(failure),
    });

    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(nvxConfig(), selfHosted.dependencies);
    await expect(backend.start('/tmp/awf-work', ['example.com'])).rejects.toBe(failure);
    expect(selfHosted.dependencies.startInfrastructure).not.toHaveBeenCalled();
  });

  it('rejects a remapped self-hosted operator before starting infrastructure', async () => {
    const selfHosted = harness({
      isSelfHostedRunner: jest.fn().mockReturnValue(true),
      assertSelfHostedOperatorIdentity: jest.fn(() => { throw new Error('remapped identity'); }),
    });
    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(nvxConfig(), selfHosted.dependencies);
    await expect(backend.start('/tmp/awf-work', ['example.com'])).rejects.toThrow('remapped identity');
    expect(selfHosted.dependencies.startInfrastructure).not.toHaveBeenCalled();
    expect(selfHosted.dependencies.checkSelfHostedHost).not.toHaveBeenCalled();
  });

  it.each<[string | undefined, string | undefined, boolean]>([
    ['1000', '1000', false],
    ['999', '1000', true],
    ['1000', '999', true],
    [undefined, undefined, true],
  ])('checks the actual sudo identity %s:%s for remapping', (uid, gid, rejected) => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env, SUDO_UID: uid, SUDO_GID: gid,
    });
    const getuid = jest.spyOn(process, 'getuid').mockReturnValue(0);
    const getgid = jest.spyOn(process, 'getgid').mockReturnValue(0);
    try {
      const check = nvxRuntimeTestHelpers.defaultDependencies(jest.fn()).assertSelfHostedOperatorIdentity;
      if (rejected) expect(check).toThrow(/not remapped/);
      else expect(check).not.toThrow();
    } finally {
      getuid.mockRestore();
      getgid.mockRestore();
      environment.restore();
    }
  });

  it('rejects an agent timeout beyond the supported maximum', async () => {
    const { dependencies } = harness();
    const config = nvxConfig();
    config.agentTimeout = 60 * 24 * 2; // two days, in minutes
    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(config, dependencies);

    await expect(backend.preflight()).rejects.toThrow(/--agent-timeout values up to/);
  });

  it('constructs the NvxManager with preserved command, identity, and limits, and returns the exit code unchanged', async () => {
    const { dependencies, createManager, executeMock } = harness();
    const createGuestConfigLayer = dependencies.createGuestConfigLayer as unknown as jest.Mock;
    const snapshot = infrastructureSnapshot();
    (snapshot as { topologyPeerIps: Record<string, string> }).topologyPeerIps = {
      gateway: '172.31.0.40',
    };
    (dependencies.resolveInfrastructure as jest.Mock).mockResolvedValue(snapshot);
    executeMock.mockResolvedValue({
      exitCode: 42,
      category: 'success',
      signal: null,
      timedOut: false,
      rawStdoutTail: Buffer.alloc(0),
      rawStderrTail: Buffer.alloc(0),
    } as NvxOneShotExecutionResult);
    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(nvxConfig(), dependencies);

    await backend.start('/tmp/awf-work', ['example.com'], '/tmp/awf-work/logs', false, jest.fn(), jest.fn());
    const result = await backend.exec('/tmp/awf-work', ['example.com'], '/tmp/awf-work/logs', 10);

    expect(result).toEqual({ exitCode: 42, outcome: 'exited' });
    expect(snapshot.revalidate).toHaveBeenCalled();
    expect(createManager).toHaveBeenCalledTimes(1);
    const [managerConfig] = (createManager as unknown as jest.Mock).mock.calls[0];
    expect(managerConfig.execution.entrypoint).toBe('/etc/awf/nvx-run.sh');
    expect(managerConfig.execution.args).toEqual([]);
    expect(managerConfig.execution.workloadUid).toBe(1000);
    expect(managerConfig.execution.workloadGid).toBe(1000);
    expect(managerConfig.execution.memoryMib).toBe(512);
    expect(managerConfig.execution.memoryMaxBytes).toBe(512 * 1024 * 1024);
    expect(managerConfig.execution.pidsMax).toBe(128);
    expect(managerConfig.execution.mounts).toEqual([
      expect.objectContaining({
        guestTarget: '/workspace',
        hostPath: '/home/runner/work/repo',
        mode: 'rw',
      }),
    ]);
    expect(managerConfig.execution.timeoutMs).toBe(10 * 60_000);
    expect(managerConfig.filesystem.layers).toEqual([
      { role: 'distro', sourcePath: '/opt/nvx/distro.layer' },
    ]);
    expect(managerConfig.filesystem.scratchUid).toBe(1000);
    expect(managerConfig.filesystem.scratchGid).toBe(1000);
    expect(managerConfig.filesystem.maxScratchBytes).toBeUndefined();
    expect(managerConfig.preflight.manifestPath).toBe('/opt/nvx/manifest.json');
    expect(managerConfig.network.infrastructureBridge).toBe('awf-nvx0');
    expect(managerConfig.network.controlPeers).toEqual([
      { ip: '172.31.0.40', ports: [8080] },
    ]);
    expect(createGuestConfigLayer).toHaveBeenCalledWith(expect.objectContaining({
      hostAliases: {
        'api-proxy': '172.31.0.30',
        gateway: '172.31.0.40',
      },
    }));
  });

  it('rejects TTY execution before touching any resources', async () => {
    const { dependencies } = harness();
    const config = nvxConfig();
    config.tty = true;
    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(config, dependencies);

    await expect(
      backend.start('/tmp/awf-work', ['example.com'], '/tmp/awf-work/logs', false, jest.fn(), jest.fn()),
    ).rejects.toThrow(/does not support --tty/);
    expect(dependencies.startInfrastructure).not.toHaveBeenCalled();
  });

  it('aborts an in-flight execution on stop() and does not throw', async () => {
    const { dependencies, executeMock } = harness();
    let capturedSignal: AbortSignal | undefined;
    executeMock.mockImplementation(() => new Promise((resolve, reject) => {
      // Simulate the manager reacting to abort by rejecting.
      const check = () => {
        if (capturedSignal?.aborted) {
          reject(new Error('aborted'));
        }
      };
      capturedSignal?.addEventListener('abort', check);
    }));
    const createManager = jest.fn((cfg: { execution: { abortSignal?: AbortSignal } }) => {
      capturedSignal = cfg.execution.abortSignal;
      return { execute: executeMock };
    }) as unknown as NvxRuntimeBackendDependencies['createManager'];
    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(
      nvxConfig(),
      { ...dependencies, createManager },
    );

    await backend.start('/tmp/awf-work', ['example.com'], '/tmp/awf-work/logs', false, jest.fn(), jest.fn());
    const execPromise = backend.exec('/tmp/awf-work', ['example.com'], '/tmp/awf-work/logs', undefined);
    // The adapter resolves exports and plans the workspace write policy before
    // it constructs the manager, so yield until the abort signal is captured.
    while (!capturedSignal) await new Promise((resolve) => setImmediate(resolve));
    await expect(backend.stop()).resolves.toBeUndefined();
    await expect(execPromise).rejects.toThrow('aborted');
  });

  it('does not launch when stop occurs while live mounts are being planned', async () => {
    let releasePlanning!: () => void;
    const planning = new Promise<void>((resolve) => {
      releasePlanning = resolve;
    });
    const { dependencies, createManager } = harness({
      planLiveMounts: jest.fn(async () => {
        await planning;
        return {
          mounts: [],
          writePlan: {},
        } as never;
      }),
    });
    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(
      nvxConfig(),
      dependencies,
    );

    await backend.start(
      '/tmp/awf-work',
      ['example.com'],
      '/tmp/awf-work/logs',
      false,
      jest.fn(),
      jest.fn(),
    );
    const execution = backend.exec(
      '/tmp/awf-work',
      ['example.com'],
      '/tmp/awf-work/logs',
      undefined,
    );
    await new Promise((resolve) => setImmediate(resolve));
    await expect(backend.stop()).resolves.toBeUndefined();
    releasePlanning();

    await expect(execution).rejects.toThrow(/aborted by shutdown/);
    expect(createManager).not.toHaveBeenCalled();
  });

  it('is a no-op diagnostics collector since NvxManager owns durable cleanup', async () => {
    const { dependencies } = harness();
    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(nvxConfig(), dependencies);
    await expect(backend.collectDiagnostics()).resolves.toBeUndefined();
  });

  it('refuses to launch a new microVM if stop() was already called', async () => {
    const { dependencies, createManager } = harness();
    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(nvxConfig(), dependencies);

    await backend.start('/tmp/awf-work', ['example.com'], '/tmp/awf-work/logs', false, jest.fn(), jest.fn());
    await backend.stop();

    await expect(backend.exec('/tmp/awf-work', ['example.com'], '/tmp/awf-work/logs', undefined))
      .rejects.toThrow(/aborted by shutdown/);
    expect(createManager).not.toHaveBeenCalled();
  });

  it('threads configured topology peers into infrastructure discovery', async () => {
    const { dependencies } = harness();
    const config = nvxConfig();
    config.topologyAttach = ['awf-enclave-github-mcp'];
    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(config, dependencies);

    await backend.start('/tmp/awf-work', ['example.com'], '/tmp/awf-work/logs', false, jest.fn(), jest.fn());

    expect(dependencies.resolveInfrastructure).toHaveBeenCalledWith(
      true,
      '/usr/sbin/ip',
      ['awf-enclave-github-mcp'],
    );
  });

  it.each([
    {
      name: 'propagates timed_out on host timeout',
      timeoutMinutes: 10,
      execResult: { exitCode: 124, category: 'timeout' as const, timedOut: true },
      expected: { exitCode: 124, outcome: 'timed_out' },
    },
    {
      name: 'propagates cancelled on host cancellation',
      timeoutMinutes: 10,
      execResult: { exitCode: 130, category: 'cancelled' as const, timedOut: false },
      expected: { exitCode: 130, outcome: 'cancelled' },
    },
    {
      name: 'records exited when guest exits 124 without host timeout',
      timeoutMinutes: 10,
      execResult: { exitCode: 124, category: 'exit' as const, timedOut: false },
      expected: { exitCode: 124, outcome: 'exited' },
    },
  ])('$name', async ({ timeoutMinutes, execResult, expected }) => {
    const { dependencies, executeMock } = harness();
    executeMock.mockResolvedValueOnce({
      ...execResult,
      signal: null,
      rawStdoutTail: Buffer.alloc(0),
      rawStderrTail: Buffer.alloc(0),
    } as NvxOneShotExecutionResult);
    const backend = nvxRuntimeTestHelpers.createBackendWithDependencies(nvxConfig(), dependencies);
    await backend.start('/tmp/awf-work', ['example.com'], '/tmp/awf-work/logs', false, jest.fn(), jest.fn());

    await expect(
      backend.exec('/tmp/awf-work', ['example.com'], '/tmp/awf-work/logs', timeoutMinutes),
    ).resolves.toEqual(expected);
  });
});
