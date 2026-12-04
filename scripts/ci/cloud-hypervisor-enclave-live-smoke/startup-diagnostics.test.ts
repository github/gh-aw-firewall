import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import type { EnclaveStartupProgress } from '../../../src/enclave/startup-progress';
import {
  HostPreflightReporter, type HostPreflightCheck, type HostPreflightScope,
} from '../../../src/cloud-hypervisor/host-preflight-progress';
import { schema as hostPreflightSchema } from '../../../src/cloud-hypervisor/host-preflight-schema';
import {
  observeMountTopology, type MountTopologyEvidence, createStoragePropagationEvidence,
} from '../../../src/cloud-hypervisor/mount-topology';
import {
  PRIMARY_READINESS_DIRECTORY, PRIMARY_READINESS_FILENAME,
} from '../../../src/cloud-hypervisor/primary-readiness';
import { harness, harnessPath, implementationSource, workflowPath } from './fixtures';

describe('sanitized host startup diagnostics', () => {
  let directory: string;
  let stderrFile: string;
  const child = { exitCode: 1, signalCode: null };
  const known = 'The Docker primary-agent runtime is unavailable; enclaves never fall back';
  const sentinel = 'AWF_ENCLAVE_LIVE_OUTPUT_SENTINEL_repository_secret_/private/path';
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-startup-diagnostic-'));
    stderrFile = path.join(directory, 'awf.stderr.log');
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const diagnose = (file: string) => harness.startupDiagnostic(child, 'exit', 'initial', file);
  const progress = (update: Partial<EnclaveStartupProgress> = {}): EnclaveStartupProgress => ({
    schemaVersion: 1, perspective: 'awf-host', stage: 'initialize',
    readiness: 'attempted', code: 'dns-not-found', attempts: 1, httpStatus: null, ...update,
  });
  const publish = (value: unknown, message = sentinel, phase = 'startup') => {
    const file = path.join(directory, 'awf-startup-error.json');
    fs.writeFileSync(file, JSON.stringify({
      timestamp: sentinel, phase, message, enclaveStartup: value,
    }));
    return file;
  };
  const standardChecklist = (): NonNullable<EnclaveStartupProgress['startupChecks']> => ({
    schemaVersion: 1, ready: false,
    checks: Object.fromEntries(Object.keys(hostPreflightSchema.scopes.startup)
      .map((id) => [`startup/${id}`, ['not-attempted', 'none']])),
  });

  const topology = (): MountTopologyEvidence => {
    const observation = observeMountTopology(
      '100 1 0:1 / /PRIVATE rw shared:1 - tmpfs SECRET rw\n' +
      '101 100 0:1 /artifacts /PRIVATE/artifacts rw shared:1 - tmpfs SECRET rw\n' +
      '102 101 0:1 /artifacts/run-secret /PRIVATE/artifacts/run-secret rw - tmpfs SECRET rw\n' +
      '103 102 0:1 /artifacts/run-secret /PRIVATE/artifacts/run-secret rw - tmpfs SECRET rw\n',
      '/PRIVATE', '/PRIVATE/artifacts', '/PRIVATE/artifacts/run-secret',
    );
    return { schemaVersion: 1, bindCalls: 'one', before: { ...observation, snapshotEntries: 'zero',
      snapshotIds: 'none', snapshotParentStack: 'absent' }, after: observation };
  };
  it.each([false, true])('preserves topology after cleanup and duplicate scope omission (%s)', (active) => {
    const mountTopology = topology();
    const value = progress({
      mountTopology, startupChecks: standardChecklist(),
      ...(active ? { hostPreflight: {
        schemaVersion: 1 as const, scope: 'artifact-snapshot' as const, mountTopology,
        checks: Object.keys(hostPreflightSchema.scopes['artifact-snapshot']).map((id) => ({
          id: id as HostPreflightCheck, result: 'not-attempted' as const, reason: 'none' as const,
        })),
      } } : {}),
    });
    const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, publish(value));
    expect(result.enclaveStartup?.mountTopology).toEqual(mountTopology);
    if (active) expect(result.enclaveStartup?.hostPreflight?.mountTopology).toEqual(mountTopology);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|SECRET|run-secret/);
  });

  const storageEvidence = () => {
    const evidence = createStoragePropagationEvidence('/PRIVATE/root', '/PRIVATE/invocation');
    evidence.sourceBeforeBind = 'private';
    evidence.destinationBeforeBind = 'shared';
    evidence.mounts.invocationAfterBind = [1, 1, 1, 0];
    evidence.mounts.invocationVerified = [1, 1, 1, 0];
    return evidence;
  };
  it.each([false, true])('preserves storage evidence after cleanup or active scope omission (%s)', (active) => {
    const storagePropagation = storageEvidence();
    const value = progress({
      storagePropagation, startupChecks: standardChecklist(),
      ...(active ? { hostPreflight: {
        schemaVersion: 1 as const, scope: 'storage-verification' as const, storagePropagation,
        checks: Object.keys(hostPreflightSchema.scopes['storage-verification']).map((id) => ({
          id: id as HostPreflightCheck, result: 'not-attempted' as const, reason: 'none' as const,
        })),
      } } : {}),
    });
    const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, publish(value));
    expect(result.enclaveStartup?.storagePropagation).toEqual(storagePropagation);
    if (active) expect(result.enclaveStartup?.hostPreflight?.storagePropagation).toEqual(storagePropagation);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|SECRET|run-secret/);
  });

  it.each([
    { ...storageEvidence(), path: sentinel },
    { ...storageEvidence(), invocationLocation: sentinel },
    { ...storageEvidence(), sourceBeforeBind: sentinel },
    { ...storageEvidence(), destinationBeforeBind: sentinel },
    { ...storageEvidence(), schemaVersion: 2 },
    { ...storageEvidence(), mounts: {} },
    { ...storageEvidence(), mounts: { ...storageEvidence().mounts, path: sentinel } },
    { ...storageEvidence(), mounts: { ...storageEvidence().mounts, rootVerified: [1, sentinel, 1, 0] } },
    { ...storageEvidence(), mounts: { ...storageEvidence().mounts, rootVerified: [1, 0, 1] } },
  ])('rejects unsafe storage evidence at both publication surfaces', (storagePropagation) => {
    for (const nested of [false, true]) {
      const value = nested ? {
        ...progress(), hostPreflight: {
          schemaVersion: 1, scope: 'storage-verification', storagePropagation,
          checks: Object.keys(hostPreflightSchema.scopes['storage-verification']).map((id) => ({
            id, result: 'not-attempted', reason: 'none',
          })),
        },
      } : { ...progress(), storagePropagation };
      const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, publish(value));
      expect(result.enclaveStartup).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(sentinel);
    }
  });
  it.each([
    { ...topology(), path: sentinel },
    { ...topology(), bindCalls: sentinel },
    { ...topology(), before: { ...topology().before, path: sentinel } },
    { ...topology(), after: { ...topology().after, snapshotIds: sentinel } },
    { ...topology(), after: {} },
    { ...topology(), schemaVersion: 2 },
  ])('rejects unsafe or incomplete topology instead of echoing it', (mountTopology) => {
    const value = { ...progress(), mountTopology };
    const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, publish(value));
    expect(result.enclaveStartup).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  it('retains the standard cumulative checklist without exporting messages or private metadata', () => {
    const startupChecks = standardChecklist();
    startupChecks.checks['startup/enclave-preparation'] = ['failed', 'EPERM'];
    const value = progress({
      stage: 'host-preflight', code: 'none', readiness: 'not-attempted', attempts: 0, startupChecks,
    });
    const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, publish(value));
    expect(result.enclaveStartup?.startupChecks).toEqual(startupChecks);
    expect(JSON.stringify(result)).not.toContain(sentinel);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(16 * 1024);
  });

  it.each([false, true])(
    'retains the full snapshot failure after cleanup, including when the duplicate active scope is omitted (%s)', (active) => {
      const startupChecks: NonNullable<EnclaveStartupProgress['startupChecks']> = {
        schemaVersion: 1, ready: false,
        checks: Object.fromEntries(Object.entries(hostPreflightSchema.scopes).flatMap(([scope, checks]) =>
          Object.keys(checks).map((id) => [`${scope}/${id}`, ['not-attempted', 'none']]))),
      };
      startupChecks.checks['artifact-snapshot/rootfs-copy'] = ['failed', 'rsync-partial-transfer'];
      startupChecks.checks['bounded-runtime/artifact-snapshot'] = ['failed', 'rsync-partial-transfer'];
      for (const id of Object.keys(hostPreflightSchema.scopes['bounded-cleanup'])) {
        startupChecks.checks[`bounded-cleanup/${id}`] = ['passed', 'none'];
      }
      const value = progress({
        stage: 'host-preflight', code: 'none', readiness: 'not-attempted', attempts: 0, startupChecks,
        ...(active ? { hostPreflight: {
          schemaVersion: 1, scope: 'bounded-cleanup',
          checks: Object.keys(hostPreflightSchema.scopes['bounded-cleanup']).map((id) => ({
            id: id as HostPreflightCheck, result: 'passed' as const, reason: 'none' as const,
          })),
        } } : {}),
      });
      const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, publish(value));
      expect(result.category).toBe('host-preflight');
      expect(result.enclaveStartup?.startupChecks).toEqual(startupChecks);
      expect(result.enclaveStartup?.readiness).toBe('not-attempted');
      expect(JSON.stringify(result)).not.toContain(sentinel);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(16 * 1024);
    },
  );

  it.each([
    { ...standardChecklist(), ready: true },
    { ...standardChecklist(), path: sentinel },
    { ...standardChecklist(), checks: { 'startup/readiness': ['passed', 'none'] } },
    { ...standardChecklist(), checks: { ...standardChecklist().checks, [sentinel]: ['failed', 'EPERM'] } },
    { ...standardChecklist(), checks: { ...standardChecklist().checks, 'startup/configuration': ['not-required', 'none'] } },
    { ...standardChecklist(), checks: { ...standardChecklist().checks, 'startup/configuration': ['failed', sentinel] } },
    { ...standardChecklist(), checks: { ...standardChecklist().checks, 'startup/configuration': ['passed', 'none', sentinel] } },
  ])('rejects malformed, partial, unsafe or falsely-ready cumulative checklists', (startupChecks) => {
    const value = progress({ startupChecks: startupChecks as NonNullable<EnclaveStartupProgress['startupChecks']> });
    const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, publish(value));
    expect(result.enclaveStartup).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  it('does not claim hosting readiness from a handshake while required storage checks remain incomplete', async () => {
    const file = publish(progress({
      stage: 'tools-list', readiness: 'ready', code: 'ready', attempts: 2,
      startupChecks: standardChecklist(),
    }), 'Enclave startup in progress', 'enclave-startup-progress');
    const output = jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(harness.waitForHostGatewayReadiness(
      { exitCode: null, signalCode: null }, Date.now() + 5,
      { stage: 'initial', stderrFile, startupErrorFile: file },
    )).rejects.toThrow(/actual AWF host gateway readiness/);
    expect(output).not.toHaveBeenCalled();
  });

  it.each(Object.keys(hostPreflightSchema.scopes) as HostPreflightScope[])(
    'exports only the exact actual-host check plan for %s with readiness still not attempted', async (scope) => {
      const publishCheck = jest.fn();
      const reporter = new HostPreflightReporter(scope, publishCheck);
      const first = Object.keys(hostPreflightSchema.scopes[scope])[0] as 'root' | 'configured-role';
      await expect(reporter.check(first, () => {
        throw Object.assign(new Error(sentinel), { code: 'EPERM' });
      })).rejects.toThrow(sentinel);
      const hostPreflight = publishCheck.mock.calls[publishCheck.mock.calls.length - 1][0];
      const value = progress({
        stage: 'host-preflight', code: 'none', readiness: 'not-attempted', attempts: 0, hostPreflight,
      });
      const file = publish(value);
      const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, file);
      expect(result).toMatchObject({
        schemaVersion: 2, phase: 'host-startup', category: 'host-preflight', enclaveStartup: value,
      });
      expect(Buffer.byteLength(`AWF_HOST_STARTUP_DIAGNOSTIC ${JSON.stringify(result)}\n`)).toBeLessThan(8192);
      expect(JSON.stringify(result)).not.toContain(sentinel);
    },
  );

  it.each([
    ['preflight', 'common'], ['execution', 'primary'],
    ['cleanup', 'script'], ['persistence', 'agent'],
  ] as const)('preserves closed v2 host preflight context %s/%s', (phase, profile) => {
    const publishCheck = jest.fn();
    new HostPreflightReporter('storage-admission', publishCheck, undefined, { phase, profile });
    const hostPreflight = publishCheck.mock.calls[0][0];
    expect(hostPreflight.schemaVersion).toBe(2);
    const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile,
      publish(progress({ hostPreflight })));
    expect(result.enclaveStartup?.hostPreflight).toEqual(hostPreflight);
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  it.each([
    (value: Record<string, unknown>) => { const { phase, ...rest } = value; void phase; return rest; },
    (value: Record<string, unknown>) => { const { profile, ...rest } = value; void profile; return rest; },
    (value: Record<string, unknown>) => ({ ...value, phase: 'secret' }),
    (value: Record<string, unknown>) => ({ ...value, profile: sentinel }),
    (value: Record<string, unknown>) => ({ ...value, schemaVersion: 1 }),
    (value: Record<string, unknown>) => ({ ...value, extra: sentinel }),
  ])('rejects incomplete, unsafe, or misversioned v2 host preflight context', (mutate) => {
    const publishCheck = jest.fn();
    new HostPreflightReporter('storage-admission', publishCheck, undefined, {
      phase: 'preflight', profile: 'common',
    });
    const hostPreflight = mutate(publishCheck.mock.calls[0][0]);
    const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile,
      publish(progress({ hostPreflight: hostPreflight as EnclaveStartupProgress['hostPreflight'] })));
    expect(result.enclaveStartup).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  it.each([
    (value: Record<string, unknown>) => ({ ...value, scope: sentinel }),
    (value: Record<string, unknown>) => ({ ...value, schemaVersion: 99 }),
    (value: Record<string, unknown>) => ({ ...value, path: sentinel }),
    (value: Record<string, unknown>) => ({ ...value, checks: [] }),
    (value: Record<string, unknown>) => ({ ...value, checks: new Array(1000).fill({ id: sentinel, result: 'passed', reason: 'none' }) }),
    (value: Record<string, unknown>) => ({ ...value, checks: [{ id: 'root', result: 'failed', reason: 'none' }] }),
    (value: Record<string, unknown>) => ({ ...value, checks: [{ id: 'root', result: 'passed', reason: 'EPERM' }] }),
  ])('rejects malformed or arbitrary subcheck records without exposing them', (mutate) => {
    const publishCheck = jest.fn();
    new HostPreflightReporter('storage-admission', publishCheck);
    const hostPreflight = mutate(publishCheck.mock.calls[0][0]);
    const value = progress({ hostPreflight: hostPreflight as EnclaveStartupProgress['hostPreflight'] });
    const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, publish(value));
    expect(result.enclaveStartup).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  it.each([
    { id: sentinel }, { result: sentinel }, { reason: sentinel }, { rawError: sentinel },
    { reason: 'none', result: 'failed' }, { reason: 'EPERM', result: 'passed' },
  ])('validates every nested check field and does not forward unknown fields: %p', (update) => {
    const publishCheck = jest.fn();
    new HostPreflightReporter('storage-admission', publishCheck);
    const hostPreflight = publishCheck.mock.calls[0][0];
    hostPreflight.checks[0] = { ...hostPreflight.checks[0], ...update };
    const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile,
      publish(progress({ hostPreflight })));
    expect(result.enclaveStartup).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  it.each([
    ['dns-not-found', 'dns'], ['dns-temporary', 'dns'],
    ['connection-refused', 'connectivity'], ['connection-timeout', 'connectivity'],
    ['request-timeout', 'connectivity'], ['network-unreachable', 'connectivity'],
    ['host-unreachable', 'connectivity'], ['connection-reset', 'connectivity'],
    ['transport-other', 'other'], ['http-auth', 'gateway-auth'],
    ['http-status', 'gateway-protocol'], ['malformed-json', 'gateway-protocol'],
    ['malformed-protocol', 'gateway-protocol'], ['rpc-error', 'gateway-protocol'],
    ['identity-mismatch', 'gateway-protocol'], ['tools-mismatch', 'gateway-protocol'],
    ['response-too-large', 'gateway-protocol'], ['backend-unavailable', 'gateway-readiness'],
    ['readiness-deadline', 'gateway-readiness'], ['unknown', 'unknown'],
  ])('exports only the allowlisted actual-host diagnostic code %s', (code, category) => {
    const value = progress({ code: code as EnclaveStartupProgress['code'], httpStatus: 503 });
    const file = publish(value);
    const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, file);
    expect(result).toEqual({
      schemaVersion: 2, phase: 'host-startup', stage: 'initial', reason: 'exit',
      category, exitCode: 1, signal: null, logInspection: 'structured', enclaveStartup: value,
    });
    const line = `AWF_HOST_STARTUP_DIAGNOSTIC ${JSON.stringify(result)}\n`;
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(640);
    expect(line).not.toContain(sentinel);
  });

  it('distinguishes an earlier host failure from an attempted but unclassified request', () => {
    const value = progress({
      stage: 'enclave-preflight', readiness: 'not-attempted', code: 'none', attempts: 0,
    });
    const file = publish(value);
    expect(harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, file))
      .toMatchObject({ category: 'unknown', enclaveStartup: value });
  });

  it('bounds schema-2 output at maximum allowed numeric and fixed-string metadata', () => {
    const file = publish(progress({
      stage: 'artifact-preflight', code: 'readiness-deadline', attempts: 1200, httpStatus: 599,
    }));
    const result = harness.startupDiagnostic(
      { exitCode: 255, signalCode: 'SIGSEGV' }, 'timeout', 'recovery', stderrFile, file,
    );
    expect(Buffer.byteLength(`AWF_HOST_STARTUP_DIAGNOSTIC ${JSON.stringify(result)}\n`))
      .toBeLessThanOrEqual(640);
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  it.each([
    { stage: sentinel }, { code: sentinel }, { perspective: 'harness' },
    { hostname: sentinel }, { attempts: 1201 }, { attempts: -1 },
    { httpStatus: sentinel }, { httpStatus: 600 }, { readiness: sentinel },
    { readiness: 'not-attempted' }, { readiness: 'ready' }, { schemaVersion: 99 },
  ])('rejects arbitrary progress metadata without disclosing it: %s', (update) => {
    const file = publish({ ...progress(), ...update });
    const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, file);
    expect(result.enclaveStartup).toBeUndefined();
    expect(result.category).toBe('unknown');
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  it('does not mistake a harness handshake or broker health for actual AWF readiness', async () => {
    const file = publish(progress(), 'Enclave startup in progress', 'enclave-startup-progress');
    const output = jest.spyOn(console, 'log').mockImplementation(() => {});
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(harness.waitForHostGatewayReadiness(
      { exitCode: null, signalCode: null }, Date.now() + 5,
      { stage: 'initial', stderrFile, startupErrorFile: file },
    )).rejects.toThrow(/actual AWF host gateway readiness/);
    expect(output).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('"readiness":"attempted"'));
  });

  it('emits successful actual-host proof only after the full handshake', async () => {
    const value = progress({
      stage: 'tools-list', readiness: 'ready', code: 'ready', attempts: 2,
    });
    const file = publish(value, 'Enclave startup in progress', 'enclave-startup-progress');
    const output = jest.spyOn(console, 'log').mockImplementation(() => {});
    await harness.waitForHostGatewayReadiness(
      { exitCode: null, signalCode: null }, Date.now() + 1000,
      { stage: 'initial', stderrFile, startupErrorFile: file },
    );
    expect(output).toHaveBeenCalledWith(`AWF_HOST_GATEWAY_READINESS ${JSON.stringify(value)}`);
    expect(JSON.stringify(output.mock.calls)).not.toContain(sentinel);
  });

  it('preserves a real AWF exit even if a ready record remains', async () => {
    const file = publish(progress({
      stage: 'tools-list', readiness: 'ready', code: 'ready',
    }), 'Enclave startup in progress', 'enclave-startup-progress');
    const output = jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(harness.waitForHostGatewayReadiness(child, Date.now() + 1000, {
      stage: 'initial', stderrFile, startupErrorFile: file,
    })).rejects.toThrow(/AWF exited/);
    expect(output).not.toHaveBeenCalled();
  });

  it.each([
    [known, 'container-runtime'],
    ['Cloud Hypervisor enclave runtime configuration is missing', 'configuration'],
    ['Preflight storage requires root-owned trusted directories', 'host-preflight'],
    ['Bounded enclave preflight requires trusted host tool "mount"', 'host-preflight'],
    ['Trusted enclave artifact has invalid content size', 'artifact'],
    ['agent enclave rootfs does not match its trusted manifest digest and size', 'artifact'],
    ['Cloud Hypervisor enclave host service could not start', 'host-service'],
    ['Trusted enclave MCP gateway container is unavailable', 'broker'],
    ['Unsafe Cloud Hypervisor enclave recovery directory; private state is preserved', 'recovery-state'],
  ])('classifies the exact host fatal header: %s', (message, category) => {
    fs.writeFileSync(stderrFile, `[ERROR] Fatal error: Error: ${message}\n    at ${sentinel}\n`);
    const diagnostic = diagnose(stderrFile);
    expect(diagnostic).toEqual({
      schemaVersion: 1, phase: 'pre-broker', stage: 'initial', reason: 'exit',
      category, exitCode: 1, signal: null, logInspection: 'bounded',
    });
    expect(JSON.stringify(diagnostic)).not.toContain(sentinel);
    expect(Buffer.byteLength(JSON.stringify(diagnostic))).toBeLessThanOrEqual(256);
  });

  it.each([
    sentinel,
    `{"message":"${known}","secret":"${sentinel}"}`,
    `[ERROR] Fatal error: Error: ${known} ${sentinel}`,
    `[ERROR] Fatal error: Error: ${sentinel}\n[ERROR] Fatal error: Error: ${known}`,
    `[ERROR] Fatal error: Error: ${sentinel}\n${known}`,
    `[WARN] ${known}\n${sentinel}`,
    `\u001b[31m[ERROR] Fatal error: Error: ${known}\u001b[39m`,
  ])('does not infer a category from arbitrary content', (input) => {
    fs.writeFileSync(stderrFile, input);
    expect(diagnose(stderrFile).category).toBe('unknown');
    expect(JSON.stringify(diagnose(stderrFile))).not.toContain(sentinel);
  });

  it('uses the fixed unsupported-host type without exporting its variable message or cause', () => {
    fs.writeFileSync(stderrFile, `[ERROR] Fatal error: CloudHypervisorUnsupportedHostError: ${sentinel}\n`);
    expect(diagnose(stderrFile).category).toBe('unsupported-host');
    expect(JSON.stringify(diagnose(stderrFile))).not.toContain(sentinel);
  });
  it.each([
    ['configuration', 'configuration-rejected', 'configuration'],
    ['validation', 'validation-rejected', 'configuration'],
    ['backend-selection', 'backend-selection-rejected', 'container-runtime'],
    ['backend-selection', 'cloud-hypervisor-enclave-admission', 'configuration'],
    ...['workflow-source', 'configuration-profile', 'token-acquisition', 'signature', 'claims']
      .map(reason => ['backend-selection', `cloud-hypervisor-enclave-admission-${reason}`, 'configuration']),
  ])('retains the finite early fatal reason without a startup record (%s/%s)', (phase, reason, category) => {
    const earlyFailure = { schemaVersion: 1, phase, reason };
    fs.writeFileSync(stderrFile, `${sentinel}\nAWF_EARLY_STARTUP_FAILURE ${JSON.stringify(earlyFailure)}\n`);
    const diagnostic = diagnose(stderrFile);
    expect(diagnostic).toMatchObject({ phase: 'pre-broker', category, earlyFailure });
    expect(JSON.stringify(diagnostic)).not.toContain(sentinel);
  });

  it.each([
    { schemaVersion: 1, phase: 'configuration', reason: 'PRIVATE_SECRET' },
    { schemaVersion: 1, phase: 'PRIVATE_SECRET', reason: 'configuration-rejected' },
    { schemaVersion: 1, phase: 'configuration', reason: 'configuration-rejected', secret: 'PRIVATE_SECRET' },
    { schemaVersion: 2, phase: 'configuration', reason: 'configuration-rejected' },
    { schemaVersion: 1, phase: ['configuration'], reason: 'configuration-rejected' },
    { schemaVersion: 1, phase: 'configuration', reason: '__proto__' },
  ])('rejects unknown or malformed early markers without leaking them (%#)', value => {
    fs.writeFileSync(stderrFile, `AWF_EARLY_STARTUP_FAILURE ${JSON.stringify(value)}\n`);
    expect(diagnose(stderrFile)).not.toHaveProperty('earlyFailure');
    expect(diagnose(stderrFile).category).toBe('unknown');
    expect(JSON.stringify(diagnose(stderrFile))).not.toContain('PRIVATE_SECRET');
  });

  it('prefers the existing structured host startup record, matching the entire message', () => {
    const startupErrorFile = path.join(directory, 'awf-startup-error.json');
    fs.writeFileSync(stderrFile, `[ERROR] Fatal error: Error: ${known}`);
    for (const message of [
      'Trusted enclave artifact has invalid content size',
      `${known}\n${sentinel}`,
      sentinel,
    ]) {
      fs.writeFileSync(startupErrorFile, JSON.stringify({
        timestamp: sentinel, phase: 'startup', message,
      }));
      const diagnostic = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, startupErrorFile);
      expect(diagnostic).toEqual({
        schemaVersion: 1, phase: 'pre-broker', stage: 'initial', reason: 'exit',
        category: message === 'Trusted enclave artifact has invalid content size' ? 'artifact' : 'unknown',
        exitCode: 1, signal: null, logInspection: 'structured',
      });
      expect(JSON.stringify(diagnostic)).not.toContain(sentinel);
    }
  });

  it('falls back to bounded stderr when a structured record is missing, invalid, oversized or a symlink', () => {
    const startupErrorFile = path.join(directory, 'awf-startup-error.json');
    const record = JSON.stringify({ timestamp: 'test', phase: 'startup', message: known });
    fs.writeFileSync(stderrFile, sentinel);
    const assertUnknown = () => expect(harness.startupDiagnostic(
      child, 'exit', 'initial', stderrFile, startupErrorFile,
    )).toMatchObject({ category: 'unknown', logInspection: 'bounded' });
    assertUnknown();
    for (const content of [sentinel, record.replace('"startup"', '"workload"'), 'x'.repeat(16385)]) {
      fs.writeFileSync(startupErrorFile, content);
      assertUnknown();
    }
    fs.unlinkSync(startupErrorFile);
    const target = path.join(directory, 'structured-private');
    fs.writeFileSync(target, record);
    fs.symlinkSync(target, startupErrorFile);
    assertUnknown();
  });

  it('rejects missing, oversized, symlink and non-regular diagnostics without echoing errors', () => {
    const assertUnavailable = () => expect(diagnose(stderrFile)).toMatchObject({
      category: 'unknown', logInspection: 'unavailable',
    });
    assertUnavailable();
    const target = path.join(directory, 'private');
    fs.writeFileSync(target, `[ERROR] Fatal error: Error: ${known}`);
    fs.symlinkSync(target, stderrFile);
    assertUnavailable();
    fs.unlinkSync(stderrFile);
    fs.mkdirSync(stderrFile);
    assertUnavailable();
  });

  it('rejects an in-place change during the descriptor-bounded read and closes the descriptor', () => {
    const content = `[ERROR] Fatal error: Error: ${known}`;
    fs.writeFileSync(stderrFile, content);
    const nodeFs = require('fs') as typeof fs;
    const originalRead = fs.readSync;
    const read = jest.spyOn(nodeFs, 'readSync').mockImplementation((...args) => {
      const result = originalRead(...args);
      fs.writeFileSync(stderrFile, 'x'.repeat(Buffer.byteLength(content)));
      fs.utimesSync(stderrFile, 0, 1000);
      return result;
    });
    const close = jest.spyOn(nodeFs, 'closeSync');
    expect(diagnose(stderrFile)).toMatchObject({ category: 'unknown', logInspection: 'unavailable' });
    expect(close).toHaveBeenCalledWith(read.mock.calls[0][0]);
  });

  it('does not follow a pathname replaced after opening', () => {
    fs.writeFileSync(stderrFile, sentinel);
    const nodeFs = require('fs') as typeof fs;
    const originalFstat = fs.fstatSync;
    let replaced = false;
    jest.spyOn(nodeFs, 'fstatSync').mockImplementation((...args) => {
      const result = originalFstat(...args);
      if (!replaced) {
        replaced = true;
        fs.renameSync(stderrFile, path.join(directory, 'original'));
        fs.writeFileSync(stderrFile, `[ERROR] Fatal error: Error: ${known}`);
      }
      return result;
    });
    expect(diagnose(stderrFile).category).toBe('unknown');
  });

  it.each([
    [{ exitCode: 1, signalCode: null }, 'exit'],
    [{ exitCode: null, signalCode: 'SIGKILL' }, 'signal'],
    [{ exitCode: null, signalCode: null }, 'timeout'],
    [{ exitCode: null, signalCode: null }, 'spawn-failure'],
  ])('emits before cleanup and preserves failure for %s / %s', async (status, reason) => {
    fs.writeFileSync(stderrFile, `[ERROR] Fatal error: Error: ${known}`);
    const stdoutFile = path.join(directory, 'awf.stdout.log');
    fs.writeFileSync(stdoutFile, sentinel);
    if (reason === 'spawn-failure') harness.failedSpawns.add(status);
    const records: string[] = [];
    jest.spyOn(console, 'error').mockImplementation((record) => {
      expect(fs.existsSync(stderrFile)).toBe(true);
      records.push(record);
    });
    try {
      await expect(harness.waitForBroker(status, 'unused', reason === 'timeout' ? 0 : Date.now() + 1000, {
        stage: 'recovery', stderrFile,
      })).rejects.toThrow(/AWF|Timed out/);
    } finally {
      harness.removePrivateAwfLogs(stdoutFile, stderrFile);
    }
    expect(records).toHaveLength(2);
    expect(records[0]).toMatch(/^AWF_HOST_STARTUP_DIAGNOSTIC /);
    expect(records[1]).toMatch(/^AWF_HOST_STARTUP_EVIDENCE /);
    expect(records[1]).not.toContain(sentinel);
    expect(JSON.parse(records[1].slice('AWF_HOST_STARTUP_EVIDENCE '.length)).stderr.inspection)
      .toBe(reason === 'spawn-failure' ? 'not-attempted' : 'ok');
    const record = JSON.parse(records[0].slice('AWF_HOST_STARTUP_DIAGNOSTIC '.length));
    expect(record).toEqual({
      schemaVersion: 1, phase: 'pre-broker', stage: 'recovery', reason,
      category: reason === 'spawn-failure' ? 'unknown' : 'container-runtime',
      exitCode: status.exitCode, signal: status.signalCode,
      logInspection: reason === 'spawn-failure' ? 'unavailable' : 'bounded',
    });
    expect(records[0]).not.toContain(sentinel);
    expect(Buffer.byteLength(`${records[0]}\n`)).toBeLessThanOrEqual(256);
    expect(fs.existsSync(stderrFile)).toBe(false);
    expect(fs.existsSync(stdoutFile)).toBe(false);
  });

  const exitMarker = (update: Record<string, unknown> = {}) => `AWF_STARTUP_EXIT ${JSON.stringify({
    schemaVersion: 1, path: 'fatal', exitCode: 1, stage: 'containers',
    failedCheck: 'startup/infrastructure', containersStarted: true, agentStarted: false,
    recordWrite: 'written', lastProgressWrite: 'written', progressWriteFailures: 0,
    cleanup: 'completed', recordAfterCleanup: 'missing', elapsed: '<10m', ...update,
  })}`;

  it('scans the stable tail of very large stderr for the fatal header and exit marker', () => {
    const fd = fs.openSync(stderrFile, 'w');
    fs.writeSync(fd, `[ERROR] Fatal error: Error: ${sentinel}\n`);
    fs.writeSync(fd, 'x'.repeat(8 * 1024 * 1024));
    fs.writeSync(fd, `\n${exitMarker()}\n[ERROR] Fatal error: Error: ${known}\n`);
    fs.closeSync(fd);
    const evidence = harness.startupEvidence(child, 'exit', 'initial', stderrFile);
    expect(evidence.stderr).toEqual({ inspection: 'tail', size: '>8MiB', attempts: 1 });
    expect(evidence.awfExit).toMatchObject({ path: 'fatal', stage: 'containers', recordAfterCleanup: 'missing' });
    expect(diagnose(stderrFile)).toMatchObject({ category: 'container-runtime', logInspection: 'bounded' });
    expect(JSON.stringify(evidence)).not.toContain(sentinel);
  });

  it('reads stderr above the former 64 KiB bound in full', () => {
    fs.writeFileSync(stderrFile, `${'x'.repeat(64 * 1024)}\n[ERROR] Fatal error: Error: ${known}\n`);
    expect(harness.startupEvidence(child, 'exit', 'initial', stderrFile).stderr)
      .toEqual({ inspection: 'ok', size: '<=1MiB', attempts: 1 });
    expect(diagnose(stderrFile).category).toBe('container-runtime');
  });

  it('snapshots each launch with its own stage, profile, exit and stderr evidence', () => {
    fs.writeFileSync(stderrFile, `[ERROR] Fatal error: Error: ${known}\n`);
    const recovery = harness.startupSnapshot(
      { exitCode: null, signalCode: 'SIGKILL' }, 'signal', 'recovery', 'combined', stderrFile,
    );
    fs.writeFileSync(stderrFile, 'later launch output\n');
    const profile = harness.startupSnapshot(
      { exitCode: 1, signalCode: null }, 'exit', 'script-only', 'script-only', stderrFile,
    );
    expect(recovery).toMatchObject({
      stage: 'recovery', profile: 'combined',
      diagnostic: { stage: 'recovery', reason: 'signal', signal: 'SIGKILL', category: 'container-runtime' },
      evidence: { stderr: { inspection: 'ok' } },
    });
    expect(profile).toMatchObject({
      stage: 'script-only', profile: 'script-only',
      diagnostic: { stage: 'initial', reason: 'exit', exitCode: 1, category: 'unknown' },
      evidence: { stderr: { inspection: 'ok' } },
    });
  });

  it('retries a changing stderr file on the same inode and reports instability', () => {
    fs.writeFileSync(stderrFile, `[ERROR] Fatal error: Error: ${known}`);
    const nodeFs = require('fs') as typeof fs;
    const originalRead = fs.readSync;
    let reads = 0;
    jest.spyOn(nodeFs, 'readSync').mockImplementation((...args) => {
      const result = originalRead(...args);
      reads += 1;
      if (reads <= 2) fs.appendFileSync(stderrFile, 'x');
      return result;
    });
    const evidence = harness.startupEvidence(child, 'exit', 'initial', stderrFile);
    expect(evidence.stderr.inspection).toBe('ok');
    expect(evidence.stderr.attempts).toBeGreaterThan(1);
  });

  it('reports a replaced pathname during retries without reading it', () => {
    fs.writeFileSync(stderrFile, sentinel);
    const nodeFs = require('fs') as typeof fs;
    const originalRead = fs.readSync;
    let first = true;
    jest.spyOn(nodeFs, 'readSync').mockImplementation((...args) => {
      const result = originalRead(...args);
      if (first) {
        first = false;
        fs.appendFileSync(stderrFile, 'x');
        fs.renameSync(stderrFile, path.join(directory, 'original'));
        fs.writeFileSync(stderrFile, `[ERROR] Fatal error: Error: ${known}`);
      }
      return result;
    });
    expect(harness.startupEvidence(child, 'exit', 'initial', stderrFile).stderr.inspection).toBe('replaced');
  });

  it.each([
    { path: sentinel }, { stage: sentinel }, { failedCheck: sentinel }, { failedCheck: 'startup/unknown' },
    { failedCheck: 'constructor/name' }, { failedCheck: 'constructor/prototype' },
    { recordWrite: sentinel }, { cleanup: sentinel }, { elapsed: sentinel }, { exitCode: 999 },
    { message: sentinel }, { progressWriteFailures: -1 },
  ])('rejects malformed or unsafe exit markers: %p', (update) => {
    fs.writeFileSync(stderrFile, `${exitMarker(update)}\n`);
    const evidence = harness.startupEvidence(child, 'exit', 'initial', stderrFile);
    expect(evidence.awfExit).toBeNull();
    expect(evidence.awfExitMarkers).toBe(1);
    expect(JSON.stringify(evidence)).not.toContain(sentinel);
  });

  it('uses the last valid exit marker so post-cleanup state wins', () => {
    fs.writeFileSync(stderrFile, `${exitMarker({ cleanup: 'pending', recordAfterCleanup: 'unknown' })}\n`
      + `${exitMarker()}\n`);
    expect(harness.startupEvidence(child, 'exit', 'initial', stderrFile).awfExit)
      .toMatchObject({ cleanup: 'completed', recordAfterCleanup: 'missing' });
  });

  it('accepts structured records above the former 16 KiB bound', () => {
    const startupChecks: NonNullable<EnclaveStartupProgress['startupChecks']> = {
      schemaVersion: 1, ready: false,
      checks: Object.fromEntries(Object.entries(hostPreflightSchema.scopes).flatMap(([scope, checks]) =>
        Object.keys(checks).map((id) => [`${scope}/${id}`, ['not-attempted', 'none']]))),
    };
    const file = path.join(directory, 'awf-startup-error.json');
    fs.writeFileSync(file, JSON.stringify({
      timestamp: 'x'.repeat(16 * 1024), phase: 'startup', message: sentinel,
      enclaveStartup: progress({ startupChecks }),
    }));
    const result = harness.startupDiagnostic(child, 'exit', 'initial', stderrFile, file);
    expect(result.logInspection).toBe('structured');
    expect(harness.startupEvidence(child, 'exit', 'initial', stderrFile, file).record)
      .toMatchObject({ final: 'valid', size: '<=64KiB', source: 'final' });
  });

  it('recovers the last validated record after AWF cleanup removes it', async () => {
    const value = progress({ stage: 'containers', readiness: 'not-attempted', code: 'none', attempts: 0 });
    const file = publish(value, 'Enclave startup in progress', 'enclave-startup-progress');
    fs.writeFileSync(stderrFile, `[ERROR] Fatal error: Error: ${known}\n`);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const running = { exitCode: null as number | null, signalCode: null };
    const inspect = jest.fn(() => {
      fs.rmSync(file);
      running.exitCode = 1;
      return { status: 1, stdout: '' };
    });
    jest.doMock('child_process', () => ({
      ...jest.requireActual('child_process'),
      spawnSync: inspect,
    }));
    try {
      let isolatedHarness!: typeof harness;
      jest.isolateModules(() => { isolatedHarness = require(harnessPath); });
      await expect(isolatedHarness.waitForBroker(running, 'awf-test-missing-container', Date.now() + 10_000, {
        stage: 'initial', stderrFile, startupErrorFile: file,
      })).rejects.toThrow(/AWF exited/);
      expect(inspect).toHaveBeenCalledTimes(1);
      const evidence = isolatedHarness.startupEvidence(running, 'exit', 'initial', stderrFile, file);
      expect(evidence.record).toMatchObject({ final: 'missing', source: 'cached' });
      expect(evidence.record.cachedPolls).toBeGreaterThan(0);
      expect(isolatedHarness.startupDiagnostic(running, 'exit', 'initial', stderrFile, file))
        .toMatchObject({ category: 'container-runtime', logInspection: 'structured', enclaveStartup: value });
    } finally {
      jest.dontMock('child_process');
    }
  });

  it('bounds all metadata even for malformed child state', () => {
    expect(harness.startupDiagnostic({
      exitCode: 9999, signalCode: sentinel,
    }, sentinel, sentinel, stderrFile)).toEqual({
      schemaVersion: 1, phase: 'pre-broker', stage: 'initial', reason: 'unknown',
      category: 'unknown', exitCode: null, signal: null, logInspection: 'unavailable',
    });
  });

  it('does not emit startup diagnostics once the broker has become ready', async () => {
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    let isolatedHarness!: typeof harness;
    const inspect = jest.fn(() => ({ status: 0, stdout: 'healthy\n' }));
    jest.doMock('child_process', () => ({
      ...jest.requireActual('child_process'),
      spawnSync: inspect,
    }));
    try {
      jest.isolateModules(() => { isolatedHarness = require(harnessPath); });
      const running = { exitCode: null, signalCode: null };
      await expect(isolatedHarness.waitForBroker(running, 'broker', Date.now() + 1000, {
        stage: 'initial', stderrFile,
      })).resolves.toBeUndefined();
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(inspect.mock.calls[0]).toEqual([
        'docker',
        ['inspect', '--format', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', 'broker'],
        expect.objectContaining({ timeout: expect.any(Number), killSignal: 'SIGKILL' }),
      ]);
      expect(output).not.toHaveBeenCalled();
    } finally {
      jest.dontMock('child_process');
    }
  });

  it.each(['exit', 'signal', 'spawn-failure'])('handles an actual child %s without disclosing a subprocess error', async (reason) => {
    fs.writeFileSync(stderrFile, sentinel);
    const childProcess = harness.trackAwfChild(reason === 'spawn-failure'
      ? spawn(path.join(directory, 'missing-private-executable'))
      : spawn(process.execPath, ['-e', reason === 'exit'
        ? 'process.exit(1)' : 'process.kill(process.pid, "SIGTERM")']));
    await new Promise<void>((resolve) => childProcess.once('close', () => resolve()));
    const output = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(harness.waitForBroker(childProcess, 'unused', Date.now() + 1000, {
      stage: 'initial', stderrFile,
    })).rejects.toThrow(/AWF/);
    const record = String(output.mock.calls[0][0]);
    expect(JSON.parse(record.slice('AWF_HOST_STARTUP_DIAGNOSTIC '.length)))
      .toMatchObject({ reason, category: 'unknown', phase: 'pre-broker' });
    expect(record).not.toContain(directory);
    expect(record).not.toContain(sentinel);
  });

  it('attempts removal of every raw file despite a cleanup error without exposing it', () => {
    const stdoutFile = path.join(directory, 'awf.stdout.log');
    const startupErrorFile = path.join(directory, 'awf-startup-error.json');
    const primaryFile = path.join(directory, PRIMARY_READINESS_DIRECTORY, PRIMARY_READINESS_FILENAME);
    fs.mkdirSync(path.dirname(primaryFile), { recursive: true });
    for (const file of [stdoutFile, stderrFile, startupErrorFile, primaryFile]) fs.writeFileSync(file, sentinel);
    const nodeFs = require('fs') as typeof fs;
    const originalRemove = fs.rmSync;
    const remove = jest.spyOn(nodeFs, 'rmSync').mockImplementation((...args) => {
      if (args[0] === stdoutFile) throw new Error(sentinel);
      originalRemove(...args);
    });
    expect(() => harness.removePrivateAwfLogs(stdoutFile, stderrFile, [startupErrorFile]))
      .toThrow('Could not remove live enclave private diagnostic files');
    expect(remove).toHaveBeenCalledTimes(4);
    expect(fs.existsSync(stderrFile)).toBe(false);
    expect(fs.existsSync(startupErrorFile)).toBe(false);
    expect(fs.existsSync(primaryFile)).toBe(false);
  });

  it('bounds cleanup after startup timeout and clears timers after normal exit', async () => {
    jest.useFakeTimers();
    try {
      const stuck = Object.assign(new EventEmitter(), { kill: jest.fn() });
      const pending = harness.stopAwf(stuck, 60_000, 5000);
      const rejection = expect(pending).rejects.toThrow('AWF did not exit within the live fixture cleanup deadline');
      jest.advanceTimersByTime(60_000);
      expect(stuck.kill).toHaveBeenCalledWith('SIGTERM');
      jest.advanceTimersByTime(5000);
      await rejection;
      expect(stuck.kill).toHaveBeenCalledWith('SIGKILL');
      expect(stuck.listenerCount('exit')).toBe(0);
      const normal = Object.assign(new EventEmitter(), { kill: jest.fn() });
      const stopped = harness.stopAwf(normal, 60_000, 5000);
      normal.emit('exit', 0);
      await expect(stopped).resolves.toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(normal.kill).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('retains projections before raw-log cleanup, including retained recovery state', () => {
    const source = implementationSource('runner', 'fixtures', 'scenarios');
    expect(source).toContain("stage: 'initial', stderrFile: awfErr");
    expect(source).toContain("stage: 'recovery', stderrFile: context.awfErr");
    expect(source).toContain("NO_COLOR: '1', FORCE_COLOR: '0'");
    expect(source.indexOf('removePrivateAwfLogs(awfOut, awfErr,'))
      .toBeLessThan(source.indexOf('if (keepArtifacts) {'));
    expect(source.indexOf('conformanceDiagnostics.collect('))
      .toBeLessThan(source.indexOf('removePrivateAwfLogs(awfOut, awfErr,'));
    expect(fs.readFileSync(workflowPath, 'utf8')).toContain('/live/upload/*.json');
  });
});
