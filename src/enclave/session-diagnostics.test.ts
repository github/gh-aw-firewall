import { projectEnclaveSessionDiagnostics } from '../cloud-hypervisor/enclave-session-diagnostics';

function project(...events: unknown[]) {
  return projectEnclaveSessionDiagnostics(Buffer.from(events.map(event => JSON.stringify(event)).join('\n')));
}

describe('session diagnostics projection', () => {
  it('rejects malformed records and unknown event names without coercion', () => {
    const bytes = Buffer.from('\n{\nnull\n[]\n{"event":"constructor"}\n{"event":["success"]}\n');
    expect(projectEnclaveSessionDiagnostics(bytes)).toEqual({
      status: 'invalid', bytes: bytes.length, events: [], rejected: 5, dropped: 0,
    });
    expect(projectEnclaveSessionDiagnostics(Buffer.from([0xff]))).toEqual({ status: 'invalid', bytes: 1 });
    expect(projectEnclaveSessionDiagnostics(Buffer.alloc(0))).toEqual({ status: 'empty', bytes: 0 });
    expect(projectEnclaveSessionDiagnostics(Buffer.alloc(1024 * 1024 + 1))).toEqual({ status: 'oversized' });
  });

  it('drops all storage milestones if any one is invalid', () => {
    const milestone = { stage: 'started', symlink: false, operation: 'direct-read', errno: 4095 };
    const probe = { event: 'storage-probe', status: 'captured', milestones: [{ ...milestone, text: 'private' }] };
    expect(project(probe).storageProbe).toEqual({ status: 'captured', milestones: [milestone] });
    expect(project({ ...probe, milestones: [milestone, { ...milestone, errno: 4096 }] })).toMatchObject({
      status: 'captured', storageProbe: { status: 'invalid', milestones: [] }, rejected: 0, events: [],
    });
  });

  it('keeps the latest verification per stage and only valid normalization states', () => {
    const before = { event: 'output-verification', stage: 'before-engine' };
    const normalization = { inputState: 'within-limit', stdoutState: 'present' };
    const result = project(before, { ...before, stage: 'after-engine' },
      { ...before, directState: 'empty', aliasState: 'private', contentsMatch: false },
      { event: 'output-normalization', ...normalization, text: 'private' },
      { event: 'output-normalization', ...normalization, stdoutState: 'private' });
    expect(result.outputVerification).toEqual([
      { stage: 'after-engine' }, { stage: 'before-engine', directState: 'empty', contentsMatch: false },
    ]);
    expect(result.normalization).toEqual(normalization);
    expect(result.rejected).toBe(1);
  });

  it('limits output paths and masks nonstandard identities', () => {
    expect(project({ event: 'output-snapshot', stage: 'after-engine', uid: 123, gid: 0, paths: [
      { path: 'private', type: 'file' },
      { path: 'output-file', type: 'file', uid: 65534, gid: 123, mode: 0o10000, size: 'empty' },
      { path: 'output-link', type: 'unavailable', uid: 0 },
    ] }).output).toEqual({
      stage: 'after-engine', uid: 'other', gid: 0, paths: [
        { path: 'output-link', type: 'unavailable' },
        { path: 'output-file', type: 'file', uid: 65534, gid: 'other', size: 'empty' },
      ],
    });
  });

  it('retains only safe resource counters and known filesystems', () => {
    const fs = { path: 'shared-memory', capacityBytes: 20, availableBytes: 0 };
    expect(project({ event: 'resource-snapshot', stage: 'before-engine',
      memory: { currentBytes: 3, peakBytes: -1, events: { oom: 1, high: 1e20 } },
      filesystems: [fs, { ...fs, path: 'private' }],
    }).resources).toEqual({ stage: 'before-engine', memory: { currentBytes: 3, oom: 1 }, filesystems: [fs] });
  });

  it('tracks sanitized Claude summaries, failures and latest errors by tool beyond the event cap', () => {
    const denied = { event: 'progress', stage: 'claude-permission-denied', toolClass: 'shell' };
    const error = { ...denied, stage: 'claude-tool-completed', toolError: true };
    const summary = { event: 'progress', stage: 'claude-stream-summary', stdoutObserved: true };
    const startup = { event: 'progress', stage: 'claude-startup-failure', classification: 'unknown-option' };
    const result = { event: 'progress', stage: 'claude-result', httpStatus: 429 };
    const session = project(...Array(32).fill({ event: 'success' }), { ...denied, valid: false }, denied,
      error, { ...error, valid: true }, { ...error, toolError: false },
      { ...summary, classification: 'unknown-option', httpStatus: 200 }, startup, { ...result, text: 'private' });
    expect(session.events).toHaveLength(32);
    expect(session).toMatchObject({ dropped: 8, lastEvent: result, claudeResult: result,
      claudeStartupFailure: startup, claudePermissionDenials: [denied], claudeToolErrors: [{ ...error, valid: true }] });
    expect(session.claudeStreamSummary).toEqual(summary);
    expect(JSON.stringify(session)).not.toContain('private');
  });

  it('keeps the first fatal failure and only the last 16 operation errors', () => {
    const operation = { event: 'operation-error', operation: 'output-write', category: 'io-error' };
    const errors = Array.from({ length: 16 }, (_, errno) => ({ ...operation, errno }));
    const session = project({ ...operation, fatal: false }, ...errors, { event: 'failure', category: 'engine-failed' });
    expect(session.failure).toEqual(errors[0]);
    expect(session.operationErrors).toEqual(errors);
  });
});
