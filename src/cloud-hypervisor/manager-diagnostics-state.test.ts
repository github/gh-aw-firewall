import { createEnclaveDebugCollector, publicDiagnosticEvidence } from './manager-diagnostics';
import { CloudHypervisorRuntimeState } from './manager-state';

describe('manager diagnostics state', () => {
  const dependencies = { enclaveDebugArtifactDirectory: '/evidence' };
  const profile = { kind: 'script-enclave', rawOutput: 'capture' } as const;

  it('only enables automatic collection for a capturing enclave with a debug destination', () => {
    const state = new CloudHypervisorRuntimeState();
    const collect = jest.fn();
    expect(createEnclaveDebugCollector(state, {}, profile, collect)).toBeUndefined();
    expect(createEnclaveDebugCollector(state, dependencies,
      { ...profile, rawOutput: 'discard' }, collect)).toBeUndefined();
    expect(createEnclaveDebugCollector(state, dependencies,
      { ...profile, kind: 'primary-agent' }, collect)).toBeUndefined();
    expect(collect).not.toHaveBeenCalled();
  });

  it('shares in-flight debug collection, retries a failure, and skips completed collection', async () => {
    const state = new CloudHypervisorRuntimeState();
    const failure = new Error('debug artifact write failed');
    const collect = jest.fn<Promise<void>, [string]>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(undefined);

    // Concurrent stop calls create separate hooks for the same runtime.
    const run = () => createEnclaveDebugCollector(state, dependencies, profile, collect)!();
    const attempts = await Promise.allSettled([run(), run()]);
    expect(attempts).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'rejected', reason: failure },
    ]);
    expect(collect).toHaveBeenCalledTimes(1);

    await run();
    await run();
    expect(collect).toHaveBeenCalledTimes(2);
    expect(collect).toHaveBeenLastCalledWith('/evidence');
  });

  it('exposes only the availability of the saved counters as public evidence', () => {
    const state = new CloudHypervisorRuntimeState();
    state.guestStdoutCapture.append('private guest output');
    expect(publicDiagnosticEvidence(state)).toEqual({ vmCountersAvailable: false });

    state.lastVmCounters = { net: { rx_bytes: 123 } };
    expect(publicDiagnosticEvidence(state)).toEqual({ vmCountersAvailable: true });
  });
});
