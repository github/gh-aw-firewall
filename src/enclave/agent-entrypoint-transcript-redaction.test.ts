import { events, providerEnv, runHarness } from './agent-entrypoint-harness.test-utils';

describe('enclave agent entrypoint transcript redaction and deadlines', () => {
  it.each(['codex', 'claude'])('redacts %s capabilities even in trusted raw diagnostics', engine => {
    const result = runHarness('provider-debug', {
      ...providerEnv(engine),
      AWF_ENCLAVE_AGENT_DEBUG_RAW_SESSION_LOGS: 'true',
    });
    expect(result.exitCode).toBe(0);
    if (engine === 'claude') {
      expect(result.transcript).not.toContain('protected conversational output');
      expect(result.transcript).not.toContain('Authorization');
    } else {
      expect(result.transcript).toContain('protected conversational output');
      expect(result.transcript).toContain('[REDACTED]');
    }
    expect(result.transcript).not.toContain('model-budget-capability-sentinel');
    expect(result.transcript).not.toContain('test-secret-token-value');
  });

  it.each(['codex', 'claude'])('enforces the existing deadline for %s', engine => {
    const result = runHarness('timeout', providerEnv(engine));
    expect(result.exitCode).toBe(20);
    expect(result.transcript).toContain('deadline-exceeded');
    expect(result.output).toBe('');
    if (engine === 'claude') {
      expect(events(result)).toContainEqual(expect.objectContaining({
        stage: 'claude-stream-summary', stdoutObserved: false, stderrObserved: false, outputState: 'empty',
      }));
    }
  });

  it('preserves boolean-like environment values while redacting ordinary secrets', () => {
    const result = runHarness('boolean-secrets');

    expect(result.transcript).toBe('true false 0 1 [REDACTED]');
    expect(result.transcript).not.toContain('ordinary-secret');
  });

  it.each(['stat', 'open', 'write', 'close'])(
    'reports session-log %s failures through safe stderr without recursion',
    operation => {
      const result = runHarness(`session-log-${operation}`);
      expect(events(result)).toContainEqual(expect.objectContaining({
        event: 'operation-error', operation: `session-log-${operation}`, category: 'no-space', fatal: false,
      }));
      expect(result.transcript).not.toContain('test-secret-token-value');
      expect(result.transcript).not.toContain('/private/repository/secret-path');
    },
  );

  it('preserves the original operation failure when writing its diagnostic also fails', () => {
    const result = runHarness('session-log-write-operation');
    expect(events(result)).toEqual([
      expect.objectContaining({ operation: 'session-log-write', category: 'no-space', fatal: false }),
      { event: 'operation-error', operation: 'output-read-open',
        category: 'permission-denied', errno: 13, fatal: true },
    ]);
    expect(result.transcript).not.toContain('test-secret-token-value');
    expect(result.transcript).not.toContain('/private/repository/secret-path');
  });

  it('preserves the result failure category when writing its diagnostic also fails', () => {
    const result = runHarness('session-log-write-failure');
    expect(events(result)).toEqual([
      expect.objectContaining({ operation: 'session-log-write', category: 'no-space', fatal: false }),
      { event: 'failure', category: 'result-empty' },
    ]);
  });

  it('preserves the operation failure when closing the transcript inside an exception handler fails', () => {
    const result = runHarness('session-log-close-from-except');
    expect(events(result)).toEqual([
      expect.objectContaining({ operation: 'session-log-close', category: 'no-space', fatal: false }),
      { event: 'operation-error', operation: 'output-read-open',
        category: 'no-space', errno: 28, fatal: true },
    ]);
    expect(result.transcript).not.toContain('test-secret-token-value');
    expect(result.transcript).not.toContain('/private/repository/secret-path');
  });
  it('withholds raw engine stdout/stderr from the transcript by default', () => {
    const result = runHarness('success');
    const transcript = events(result);

    const engineResult = transcript.find((event) => event.event === 'engine-result');
    expect(engineResult).toBeDefined();
    expect(engineResult).toMatchObject({
      stdout: {
        bytes: expect.any(Number),
        sha256: expect.any(String),
        sensitivity: 'redacted',
      },
      stderr: {
        bytes: expect.any(Number),
        sha256: expect.any(String),
        sensitivity: 'redacted',
      },
    });
    expect((engineResult!.stdout as Record<string, unknown>).raw).toBeUndefined();
    expect((engineResult!.stderr as Record<string, unknown>).raw).toBeUndefined();
    expect(result.transcript).not.toContain('protected conversational output');
    expect(result.transcript).not.toContain('test-secret-token-value');
  });

  it('only restores raw redacted engine output under an explicit privileged debugging opt-in', () => {
    const result = runHarness('success', {
      AWF_ENCLAVE_AGENT_DEBUG_RAW_SESSION_LOGS: 'true',
    });
    const transcript = events(result);

    const engineResult = transcript.find((event) => event.event === 'engine-result');
    expect(engineResult).toBeDefined();
    expect(engineResult).toMatchObject({
      stdout: {
        sensitivity: 'raw-debug',
        raw: expect.stringContaining('protected conversational output'),
      },
      stderr: {
        sensitivity: 'raw-debug',
        raw: expect.stringContaining('[REDACTED]'),
      },
    });
    expect(result.transcript).not.toContain('test-secret-token-value');
  });

  it('kills the launched process group and records a bounded deadline failure', () => {
    const started = Date.now();
    const result = runHarness('timeout');
    const transcript = events(result);

    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.exitCode).toBe(20);
    expect(transcript).toContainEqual(expect.objectContaining({
      event: 'engine-result',
      exitCode: null,
    }));
    expect(transcript[transcript.length - 1])
      .toEqual({ event: 'failure', category: 'deadline-exceeded' });
  });

  it('keeps the protected transcript at its byte limit with valid JSONL', () => {
    const result = runHarness('bounds');

    const transcript = events(result);

    expect(result.transcriptBytes).toBeLessThanOrEqual(1024 * 1024);
    expect(transcript).toContainEqual(expect.objectContaining({
      event: 'engine-result',
      exitCode: 1,
    }));
  });
});
