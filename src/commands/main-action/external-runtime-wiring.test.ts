import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createWorkflowDependencies, registerRuntimeSignalHandlers } from './external-runtime-wiring';
import { MAIN_ACTION_STUB_CONFIG } from '../main-action.test-utils';
import type { MainActionLifecycleState } from './exit-handling';
import type { ExternalAgentRuntimeBackend } from '../../external-runtime-backend';
import type { ProtectedCommandOutputCapture } from '../../protected-command-output-capture';
import { createAgentRuntimeOutcomeFinalizer } from '../../agent-runtime-start';
import { runAgentCommand, collectDiagnosticLogs, fastKillAgentContainer, startContainers } from '../../docker-manager';
import { createDockerHarnessObservation } from '../../docker-harness-observation';
import { prepareEnclaves } from '../../enclave/manager';
import { registerSignalHandlers } from '../signal-handler';
import { emitStartupExitMarker } from '../main-action-startup-diagnostics';

jest.mock('../../docker-manager');
jest.mock('../../docker-harness-observation');
jest.mock('../../harness-observation');
jest.mock('../../enclave/manager');
jest.mock('../signal-handler');
jest.mock('../main-action-startup-diagnostics');

describe('main action runtime wiring', () => {
  let state: MainActionLifecycleState;
  let config: typeof MAIN_ACTION_STUB_CONFIG;

  beforeEach(() => {
    jest.resetAllMocks();
    config = { ...MAIN_ACTION_STUB_CONFIG };
    state = {
      exitCode: 0,
      containersStarted: false,
      agentCommandStarted: false,
      hostIptablesSetup: false,
      cloudHypervisorPrimaryPreflightPassed: false,
      performCleanup: jest.fn().mockResolvedValue(undefined),
      startupExitState: { startedAt: 0, lastProgressWrite: 'not-attempted', progressWriteFailures: 0 },
    };
  });

  function addBackend(): ExternalAgentRuntimeBackend {
    const backend: ExternalAgentRuntimeBackend = {
      runtime: 'cloud-hypervisor',
      preflight: jest.fn().mockResolvedValue(undefined),
      start: jest.fn().mockResolvedValue(undefined),
      exec: jest.fn().mockResolvedValue({ exitCode: 0 }),
      collectDiagnostics: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
    };
    state.externalRuntimeBackend = backend;
    return backend;
  }

  it('selects Docker harness dependencies and preserves optional capture arguments', async () => {
    config = { ...config, dockerHostPathPrefix: '/tmp' };
    const probeHarness = jest.fn();
    const releaseHarness = jest.fn();
    jest.mocked(createDockerHarnessObservation).mockReturnValue({ probeHarness, releaseHarness });
    jest.mocked(runAgentCommand).mockResolvedValue({ exitCode: 0, outcome: 'exited', blockedDomains: [] });
    const dependencies = createWorkflowDependencies(config, state);
    expect(dependencies.probeHarness).toBe(probeHarness);
    expect(dependencies.releaseHarness).toBe(releaseHarness);
    expect(dependencies.startContainers).toBe(startContainers);
    await dependencies.runAgentCommand(config.workDir, config.allowedDomains);
    expect(runAgentCommand).toHaveBeenLastCalledWith(
      config.workDir, config.allowedDomains, undefined, undefined, config.containerRuntime, undefined, '/tmp',
    );
    const capture = {} as ProtectedCommandOutputCapture;
    await dependencies.runAgentCommand(config.workDir, config.allowedDomains, '/logs', 3, capture);
    expect(runAgentCommand).toHaveBeenLastCalledWith(
      config.workDir, config.allowedDomains, '/logs', 3, config.containerRuntime, capture, '/tmp',
    );
  });

  it('binds the external backend and tracks command start before execution and a nonzero marker', async () => {
    const backend = addBackend();
    jest.mocked(backend.exec).mockImplementation(async function (this: ExternalAgentRuntimeBackend) {
      expect(this).toBe(backend);
      expect(state.agentCommandStarted).toBe(true);
      return { exitCode: 7 };
    });
    const dependencies = createWorkflowDependencies(config, state);
    state.containersStarted = true;
    expect(createDockerHarnessObservation).not.toHaveBeenCalled();
    expect(dependencies.releaseHarness).toBeUndefined();
    await dependencies.runAgentCommand(config.workDir, config.allowedDomains);
    expect(backend.exec).toHaveBeenCalledWith(config.workDir, config.allowedDomains, undefined, undefined);
    expect(emitStartupExitMarker).toHaveBeenCalledWith(config, state.startupExitState, expect.objectContaining({
      exitCode: 7, agentStarted: true, containersStarted: true, cleanup: 'pending',
    }));
  });

  it('attempts both diagnostic collectors and aggregates their failures', async () => {
    const backend = addBackend();
    jest.mocked(backend.collectDiagnostics).mockRejectedValue(new Error('runtime diagnostics'));
    jest.mocked(collectDiagnosticLogs).mockRejectedValue('compose diagnostics');
    const dependencies = createWorkflowDependencies(config, state);
    await expect(dependencies.collectDiagnosticLogs!(config.workDir))
      .rejects.toThrow('runtime diagnostics; compose diagnostics');
    expect(backend.collectDiagnostics).toHaveBeenCalledTimes(1);
    expect(collectDiagnosticLogs).toHaveBeenCalledWith(config.workDir);
  });

  it('requires same-run primary preflight evidence before enclave preparation', async () => {
    addBackend();
    config.containerRuntime = 'cloud-hypervisor';
    config.enclaves = { enabled: true } as NonNullable<typeof config.enclaves>;
    jest.mocked(prepareEnclaves).mockImplementation(async (candidate, dependencies) => {
      await dependencies!.assertCloudHypervisorPrimaryPreflight!(candidate);
    });
    const dependencies = createWorkflowDependencies(config, state);
    await expect(dependencies.prepareEnclaves!({ ...config })).rejects.toThrow('preflight evidence');
    await expect(dependencies.prepareEnclaves!(config)).rejects.toThrow('preflight evidence');
    state.cloudHypervisorPrimaryPreflightPassed = true;
    await expect(dependencies.prepareEnclaves!(config)).resolves.toBeUndefined();
    state.externalRuntimeBackend = undefined;
    await expect(dependencies.prepareEnclaves!(config)).rejects.toThrow('preflight evidence');
  });

  it('reads the effective runtime and cleanup at signal time after fallback', async () => {
    const backend = addBackend();
    registerRuntimeSignalHandlers(config, state);
    const signals = jest.mocked(registerSignalHandlers).mock.calls[0][0];
    state.externalRuntimeBackend = undefined;
    state.containersStarted = true;
    const cleanup = jest.fn().mockResolvedValue(undefined);
    state.performCleanup = cleanup;
    expect(signals.getContainersStarted()).toBe(true);
    await signals.fastKillAgentContainer();
    await signals.performCleanup('SIGTERM');
    expect(backend.stop).not.toHaveBeenCalled();
    expect(fastKillAgentContainer).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledWith('SIGTERM');
  });

  it('persists normal and timeout outcomes and prevents normal completion from overwriting signal cancellation', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-wiring-outcome-'));
    try {
      const outcomePath = path.join(tempDir, 'api-proxy-logs', 'agent-runtime', 'host-outcome.json');
      config = { ...config, workDir: tempDir, agentTimeout: 15 };
      state.runtimeOutcome = createAgentRuntimeOutcomeFinalizer(config, 'inv-timeout');
      jest.mocked(runAgentCommand).mockResolvedValueOnce({
        exitCode: 124,
        outcome: 'timed_out',
        blockedDomains: [],
      });

      const deps = createWorkflowDependencies(config, state);
      await deps.runAgentCommand(tempDir, config.allowedDomains, undefined, 15);
      expect(JSON.parse(fs.readFileSync(outcomePath, 'utf8'))).toMatchObject({
        invocationId: 'inv-timeout',
        outcome: 'timed_out',
        exitCode: 124,
        agentTimeoutMinutes: 15,
      });

      // Second invocation: clear prior, then simulate SIGTERM arriving before runAgentCommand returns timed_out.
      state.runtimeOutcome = createAgentRuntimeOutcomeFinalizer(config, 'inv-cancel');
      state.runtimeOutcome.clearPrior();
      expect(fs.existsSync(outcomePath)).toBe(false);

      registerRuntimeSignalHandlers(config, state);
      const signals = jest.mocked(registerSignalHandlers).mock.calls[0][0];
      let resolveAgent!: (value: { exitCode: number; outcome: 'timed_out'; blockedDomains: string[] }) => void;
      jest.mocked(runAgentCommand).mockImplementationOnce(() => new Promise(resolve => {
        resolveAgent = resolve;
      }));
      const deps2 = createWorkflowDependencies(config, state);
      const running = deps2.runAgentCommand(tempDir, config.allowedDomains, undefined, 15);
      signals.onSignal?.('SIGTERM', 143);
      resolveAgent({ exitCode: 124, outcome: 'timed_out', blockedDomains: [] });
      await running;

      expect(JSON.parse(fs.readFileSync(outcomePath, 'utf8'))).toMatchObject({
        invocationId: 'inv-cancel',
        outcome: 'cancelled',
        exitCode: 143,
        agentTimeoutMinutes: 15,
      });

      // Third invocation: SIGTERM arrives after backend returns timed_out but before teardown finishes.
      state.runtimeOutcome = createAgentRuntimeOutcomeFinalizer(config, 'inv-late-sigterm');
      state.runtimeOutcome.clearPrior();
      registerRuntimeSignalHandlers(config, state);
      const lateSignals = jest.mocked(registerSignalHandlers).mock.calls[1][0];
      jest.mocked(runAgentCommand).mockResolvedValueOnce({
        exitCode: 124,
        outcome: 'timed_out',
        blockedDomains: [],
      });
      const deps3 = createWorkflowDependencies(config, state);
      await deps3.runAgentCommand(tempDir, config.allowedDomains, undefined, 15);
      lateSignals.onSignal?.('SIGTERM', 143);
      expect(JSON.parse(fs.readFileSync(outcomePath, 'utf8'))).toMatchObject({
        invocationId: 'inv-late-sigterm',
        outcome: 'cancelled',
        exitCode: 143,
        agentTimeoutMinutes: 15,
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not infer timed_out when an external backend omits outcome on exit code 124', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-wiring-no-outcome-'));
    try {
      const outcomePath = path.join(tempDir, 'api-proxy-logs', 'agent-runtime', 'host-outcome.json');
      config = { ...config, workDir: tempDir, agentTimeout: 10 };
      state.runtimeOutcome = createAgentRuntimeOutcomeFinalizer(config, 'inv-ext');
      const backend = addBackend();
      jest.mocked(backend.exec).mockResolvedValueOnce({ exitCode: 124 });

      const deps = createWorkflowDependencies(config, state);
      await deps.runAgentCommand(tempDir, config.allowedDomains, undefined, 10);

      expect(fs.existsSync(outcomePath)).toBe(false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
