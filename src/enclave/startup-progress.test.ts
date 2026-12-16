import type { WrapperConfig } from '../types';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import { schema } from '../cloud-hypervisor/host-preflight-schema';
import { HostPreflightReporter, type HostPreflightCheck } from '../cloud-hypervisor/host-preflight-progress';
import {
  assertEnclaveStartupChecklistComplete, getEnclaveStartupProgress,
  initializeEnclaveStartupProgress, resetEnclaveStartupChecklist, updateEnclaveStartupProgress,
} from './startup-progress';
import { createStoragePropagationEvidence } from '../cloud-hypervisor/mount-topology';

function config(): WrapperConfig {
  return { enclaves: normalizeEnclavesConfig([{ script: {}, repos: [] }]) } as WrapperConfig;
}

describe('standard enclave startup checklist', () => {
  it.each([
    ...(['artifact-snapshot', 'storage-mount-capture', 'storage-verification'] as const).flatMap((scope) =>
      Object.keys(schema.scopes[scope]).filter((id) => id !== 'sealed-snapshot')
        .map((id) => ({ scope, id: id as HostPreflightCheck }))),
    ...(['bounded-runtime', 'bounded-artifacts'] as const).flatMap((scope) =>
      (['storage-propagation-set', 'storage-propagation'] as const).map((id) => ({ scope, id }))),
  ])(
    'blocks primary-agent readiness while $scope/$id is failed or unattempted', async ({ scope, id }) => {
      const wrapper = config();
      const publish = (hostPreflight: Parameters<typeof updateEnclaveStartupProgress>[1]['hostPreflight']) =>
        updateEnclaveStartupProgress(wrapper, { hostPreflight });
      const startup = new HostPreflightReporter('startup', publish);
      const snapshot = new HostPreflightReporter(scope, publish);
      for (const check of Object.keys(schema.scopes.startup) as HostPreflightCheck[]) {
        if (check !== 'readiness') await startup.check(check, () => undefined);
      }
      for (const check of Object.keys(schema.scopes[scope]) as HostPreflightCheck[]) {
        if (check !== id) await snapshot.check(check, () => undefined);
      }
      expect(() => assertEnclaveStartupChecklistComplete(wrapper)).toThrow(/incomplete required checks/);
      snapshot.fail(id, Object.assign(new Error('private'), { code: 'EIO' }));
      await expect(startup.check('readiness', () => assertEnclaveStartupChecklistComplete(wrapper, true)))
        .rejects.toThrow(/incomplete required checks/);
      expect(getEnclaveStartupProgress(wrapper)?.startupChecks?.ready).toBe(false);
      expect(() => snapshot.notRequired(scope === 'artifact-snapshot' ? 'readonly-exec' :
        scope === 'storage-mount-capture' ? 'canonical-path' :
          scope === 'storage-verification' ? 'allocation-root' : 'storage-propagation'))
        .toThrow(/cannot be skipped/);
      await snapshot.check(id, () => undefined);
      await startup.check('readiness', () => assertEnclaveStartupChecklistComplete(wrapper, true));
      expect(getEnclaveStartupProgress(wrapper)?.startupChecks?.ready).toBe(true);
    },
  );

  it('retains topology after scope changes, copies observations, and clears them for a new startup', () => {
    const wrapper = config();
    const report = new HostPreflightReporter('artifact-snapshot', (hostPreflight) =>
      updateEnclaveStartupProgress(wrapper, { hostPreflight }));
    const value = { schemaVersion: 1 as const, bindCalls: 'one' as const, before: null, after: null };
    report.topology(value);
    new HostPreflightReporter('bounded-cleanup', (hostPreflight) =>
      updateEnclaveStartupProgress(wrapper, { hostPreflight }));
    expect(getEnclaveStartupProgress(wrapper)?.mountTopology).toEqual(value);
    const exposed = getEnclaveStartupProgress(wrapper)!;
    exposed.mountTopology!.bindCalls = 'multiple';
    expect(getEnclaveStartupProgress(wrapper)?.mountTopology?.bindCalls).toBe('one');
    resetEnclaveStartupChecklist(wrapper);
    expect(getEnclaveStartupProgress(wrapper)?.mountTopology).toBeUndefined();
  });

  it('retains storage propagation after cleanup, deep copies tuples, and resets all earlier evidence', () => {
    const wrapper = config();
    const publish = (hostPreflight: Parameters<typeof updateEnclaveStartupProgress>[1]['hostPreflight']) =>
      updateEnclaveStartupProgress(wrapper, { hostPreflight });
    const report = new HostPreflightReporter('storage-verification', publish);
    const value = createStoragePropagationEvidence('/SECRET/root', '/SECRET/invocation');
    value.mounts.invocationVerified = [1, 1, 1, 0];
    report.propagation(value);
    value.mounts.invocationVerified[1] = 0;
    expect(getEnclaveStartupProgress(wrapper)?.storagePropagation?.mounts.invocationVerified?.[1]).toBe(1);
    const exposed = getEnclaveStartupProgress(wrapper)!;
    exposed.storagePropagation!.mounts.invocationVerified![1] = 2;
    exposed.hostPreflight!.storagePropagation!.mounts.invocationVerified![1] = 2;
    new HostPreflightReporter('bounded-cleanup', publish);
    expect(getEnclaveStartupProgress(wrapper)?.storagePropagation?.mounts.invocationVerified?.[1]).toBe(1);
    resetEnclaveStartupChecklist(wrapper);
    expect(getEnclaveStartupProgress(wrapper)?.storagePropagation).toBeUndefined();
  });

  it('retains earlier storage evidence when actual connectivity checks begin and blocks readiness on either failure', async () => {
    const wrapper = config();
    const publish = (hostPreflight: Parameters<typeof updateEnclaveStartupProgress>[1]['hostPreflight']) =>
      updateEnclaveStartupProgress(wrapper, { hostPreflight });
    const startup = new HostPreflightReporter('startup', publish);
    const storage = new HostPreflightReporter('storage-admission', publish);
    await storage.check('root', () => undefined);
    const gateway = new HostPreflightReporter('gateway-handshake', publish);
    await gateway.check('contract', () => undefined);
    await expect(gateway.check('initialize', () => {
      throw Object.assign(new Error('/private/SECRET'), { code: 'connection-refused' });
    })).rejects.toThrow();
    const record = getEnclaveStartupProgress(wrapper)!;
    expect(record.startupChecks).toMatchObject({
      ready: false, checks: {
        'storage-admission/root': ['passed', 'none'],
        'storage-admission/kvm-open': ['not-attempted', 'none'],
        'gateway-handshake/initialize': ['failed', 'connection-refused'],
        'gateway-handshake/tools-list': ['not-attempted', 'none'],
        'startup/readiness': ['not-attempted', 'none'],
      },
    });
    expect(() => assertEnclaveStartupChecklistComplete(wrapper)).toThrow(/incomplete required checks/);
    await expect(startup.check('readiness', () => assertEnclaveStartupChecklistComplete(wrapper))).rejects.toThrow();
    expect(getEnclaveStartupProgress(wrapper)!.startupChecks!.ready).toBe(false);
    expect(JSON.stringify(record)).not.toContain('SECRET');
  });

  it('permits only explicitly optional checks to be not required and sets readiness after the complete list', async () => {
    const wrapper = config();
    const startup = new HostPreflightReporter('startup', (hostPreflight) =>
      updateEnclaveStartupProgress(wrapper, { hostPreflight }));
    expect(() => startup.notRequired('network-enforcement')).toThrow(
      'Required startup check "startup/network-enforcement" cannot be skipped',
    );
    startup.notRequired('github-attachment');
    startup.notRequired('github-ready');
    startup.notRequired('delegation');
    for (const id of Object.keys(schema.scopes.startup) as HostPreflightCheck[]) {
      if (id === 'readiness' || ['github-attachment', 'github-ready', 'delegation'].includes(id)) continue;
      await startup.check(id, () => undefined);
    }
    expect(getEnclaveStartupProgress(wrapper)!.startupChecks!.ready).toBe(false);
    expect(() => assertEnclaveStartupChecklistComplete(wrapper)).toThrow(/incomplete required checks/);
    await startup.check('readiness', () => assertEnclaveStartupChecklistComplete(wrapper, true));
    expect(getEnclaveStartupProgress(wrapper)!.startupChecks!.ready).toBe(true);
    expect(() => assertEnclaveStartupChecklistComplete(wrapper)).not.toThrow();
  });

  it.each([
    ['startup', 'gateway-attachment'],
    ['startup', 'gateway-ready'],
    ['enclave-storage', 'capability-staging'],
  ] as const)('only permits skipping %s/%s for Testcontainers-only startup', async (scope, skipped) => {
    for (const entry of [{ script: {}, repos: [] }, { testcontainers: {} }]) {
      const wrapper = { ...config(), enclaves: normalizeEnclavesConfig([entry]) };
      const publish = (hostPreflight: Parameters<typeof updateEnclaveStartupProgress>[1]['hostPreflight']) =>
        updateEnclaveStartupProgress(wrapper, { hostPreflight });
      const startup = new HostPreflightReporter('startup', publish);
      const checks = scope === 'startup' ? startup : new HostPreflightReporter(scope, publish);
      for (const reporter of new Set([startup, checks])) {
        for (const id of Object.keys(schema.scopes[reporter.scope]) as HostPreflightCheck[]) {
          if (id === skipped && reporter === checks) reporter.notRequired(id);
          else if (id !== 'readiness') await reporter.check(id, () => undefined);
        }
      }

      const readiness = startup.check('readiness', () => assertEnclaveStartupChecklistComplete(wrapper, true));
      if (entry.testcontainers) await expect(readiness).resolves.toBeUndefined();
      else await expect(readiness).rejects.toThrow(/incomplete required checks/);
      expect(getEnclaveStartupProgress(wrapper)?.startupChecks?.ready).toBe(Boolean(entry.testcontainers));
    }
  });

  it('rejects skipping the required enclave primary runtime check with its allowlisted scope and ID', () => {
    const runtime = new HostPreflightReporter('enclave-runtime');
    expect(() => runtime.notRequired('primary-runtime')).toThrow(
      'Required startup check "enclave-runtime/primary-runtime" cannot be skipped',
    );
    expect(() => runtime.notRequired('/private/path' as HostPreflightCheck))
      .toThrow('Unknown host preflight check');
  });

  it('permits a disabled executor runtime to be marked not required', () => {
    const wrapper = config();
    const runtime = new HostPreflightReporter('enclave-runtime', (hostPreflight) =>
      updateEnclaveStartupProgress(wrapper, { hostPreflight }));
    runtime.notRequired('agent-runtime');
    expect(getEnclaveStartupProgress(wrapper)!.startupChecks!.checks['enclave-runtime/agent-runtime'])
      .toEqual(['not-required', 'none']);
  });

  it('resets every startup rather than inheriting previous passed checks or readiness', async () => {
    const wrapper = config();
    const events = jest.fn();
    initializeEnclaveStartupProgress(wrapper, events);
    const report = new HostPreflightReporter('startup', (hostPreflight) =>
      updateEnclaveStartupProgress(wrapper, { hostPreflight }));
    await report.check('configuration', () => undefined);
    resetEnclaveStartupChecklist(wrapper);
    expect(getEnclaveStartupProgress(wrapper)).toMatchObject({ readiness: 'not-attempted', attempts: 0, code: 'none' });
    expect(getEnclaveStartupProgress(wrapper)!.startupChecks).toBeUndefined();
    expect(() => assertEnclaveStartupChecklistComplete(wrapper)).toThrow();
    new HostPreflightReporter('startup', (hostPreflight) => updateEnclaveStartupProgress(wrapper, { hostPreflight }));
    expect(getEnclaveStartupProgress(wrapper)!.startupChecks!.checks['startup/configuration'])
      .toEqual(['not-attempted', 'none']);
    expect(events).toHaveBeenCalled();
    events.mock.calls[events.mock.calls.length - 1][0].startupChecks.checks['startup/configuration'][0] = 'passed';
    expect(getEnclaveStartupProgress(wrapper)!.startupChecks!.checks['startup/configuration'][0]).toBe('not-attempted');
  });
});
