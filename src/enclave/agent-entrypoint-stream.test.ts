import { events, providerEnv, runHarness } from './agent-entrypoint-harness.test-utils';

describe('enclave agent entrypoint stream and progress diagnostics', () => {
  it.each([
    ["error: option '--permission-prompts <target>' argument 'auto' is invalid. Allowed choices are host, none.", 'invalid-option-value'],
    ["error: unknown option '--private-option'", 'unknown-option'],
    ["error: option '--model <model>' argument missing", 'missing-option-value'],
    ['Invalid settings: PRIVATE_CONFIGURATION', 'invalid-settings'],
    ['Error: Settings file not found: PRIVATE_CONFIGURATION', 'invalid-settings'],
    ['Error parsing MCP config: PRIVATE_CONFIGURATION', 'invalid-mcp-config'],
    ['Error: Invalid MCP configuration:\nPRIVATE_CONFIGURATION', 'invalid-mcp-config'],
    ['arbitrary PRIVATE_EXCEPTION', 'unknown'],
  ])('classifies pre-initialization failure without retaining stderr: %s', (stderr, classification) => {
    const result = runHarness('claude-startup-error', {
      ...providerEnv('claude'), STARTUP_STDERR: `${stderr}\nPRIVATE_TOKEN PRIVATE_PROMPT`,
      AWF_ENCLAVE_AGENT_DEBUG_RAW_SESSION_LOGS: 'true',
    });
    expect(result.exitCode).toBe(24);
    expect(result.output).toBe('');
    expect(events(result)).toContainEqual(expect.objectContaining({
      stage: 'claude-startup-failure', classification,
    }));
    expect(events(result)).toContainEqual({ event: 'failure', category: 'engine-failed' });
    expect(result.transcript).not.toContain(stderr);
    expect(result.transcript).not.toContain('PRIVATE_');
    expect(result.transcriptBytes).toBeLessThan(16 * 1024);
  });

  it.each([
    ['claude-error-after-init', '1', 24],
    ['claude-startup-error', '0', 33],
  ])('does not classify an initialized or successful engine as a startup failure: %s', (scenario, nativeExit, exitCode) => {
    const result = runHarness(String(scenario), {
      ...providerEnv('claude'), STARTUP_STDERR: "error: unknown option 'PRIVATE_OPTION'",
      NATIVE_EXIT: String(nativeExit),
    });
    expect(result.exitCode).toBe(exitCode);
    expect(events(result).some(event => event.stage === 'claude-startup-failure')).toBe(false);
    expect(result.transcript).not.toContain('PRIVATE_');
  });

  it('bounds startup classification input without retaining oversized stderr', () => {
    const result = runHarness('claude-startup-error-flood', {
      ...providerEnv('claude'), STARTUP_STDERR: "\nerror: unknown option 'PRIVATE_OPTION'",
    });
    expect(result.exitCode).toBe(24);
    expect(events(result)).toContainEqual(expect.objectContaining({
      stage: 'claude-startup-failure', classification: 'unknown',
    }));
    expect(events(result)).toContainEqual(expect.objectContaining({
      stage: 'claude-stream-summary', captureTruncated: true,
    }));
    expect(result.transcriptBytes).toBeLessThan(16 * 1024);
    expect(result.transcript).not.toContain('PRIVATE_');
  });

  it('projects Claude lifecycle events without retaining any engine content, even with raw debugging enabled', () => {
    const result = runHarness('claude-stream', {
      ...providerEnv('claude'), AWF_ENCLAVE_AGENT_DEBUG_RAW_SESSION_LOGS: 'true',
    });
    const progress = events(result).filter(event => String(event.stage).startsWith('claude-'));
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe('true');
    for (const stage of ['claude-initialized', 'claude-response', 'claude-tool-requested',
      'claude-api-retry', 'claude-permission-denied', 'claude-result']) {
      expect(progress.filter(event => event.stage === stage)).toHaveLength(1);
    }
    expect(progress).toContainEqual(expect.objectContaining({
      stage: 'claude-initialized', permissionMode: 'unknown', shellAvailable: true,
    }));
    expect(progress).toContainEqual(expect.objectContaining({ stage: 'claude-api-retry', httpStatus: 529 }));
    expect(progress.filter(event => event.stage === 'claude-tool-completed')).toEqual([
      expect.objectContaining({ toolError: false }),
      expect.objectContaining({ toolError: true }),
    ]);
    expect(events(result)).toContainEqual({
      event: 'output-normalization', inputState: 'within-limit', stdoutState: 'present',
    });
    expect(result.transcript).not.toContain('PRIVATE_');
    expect(result.transcript).not.toContain('tool_input');
    expect(result.transcript).not.toContain('raw');
  });

  it('retains Claude progress at the deadline without accepting an empty output', () => {
    const result = runHarness('claude-stream-timeout', {
      ...providerEnv('claude'), AWF_ENCLAVE_AGENT_DEADLINE_SECONDS: '10',
    });
    expect(result.exitCode).toBe(20);
    expect(result.output).toBe('');
    expect(events(result)).toContainEqual(expect.objectContaining({
      stage: 'claude-stream-summary', stdoutObserved: true, outputState: 'empty',
    }));
    const transcript = events(result);
    expect(transcript[transcript.length - 1]).toEqual({ event: 'failure', category: 'deadline-exceeded' });
    expect(result.transcript).not.toContain('PRIVATE_');
  });

  it('bounds Claude stream capture and resumes projection after an oversized line', () => {
    const result = runHarness('claude-stream-flood', providerEnv('claude'));
    expect(result.exitCode).toBe(0);
    expect(events(result)).toContainEqual(expect.objectContaining({
      stage: 'claude-stream-summary', captureTruncated: true,
    }));
    expect(events(result)).toContainEqual(expect.objectContaining({ stage: 'claude-result' }));
    expect(result.transcriptBytes).toBeLessThan(16 * 1024);
    expect(result.transcript).not.toContain('PRIVATE_');
  });

  it.each([
    ['Bash', {}, 'shell'],
    ['Read', {}, 'file-read'],
    ['Write', {}, 'file-write'],
    ['Edit', {}, 'file-write'],
    ['Glob', {}, 'search'],
    ['Grep', {}, 'search'],
    ['PRIVATE_TOOL', { command: 'PRIVATE_COMMAND' }, 'unknown'],
    [['PRIVATE_TOOL'], {}, 'unknown'],
  ])('classifies denied tools without retaining payloads: %j', (tool, input, toolClass) => {
    const result = runHarness('claude-stream-no-output', {
      ...providerEnv('claude'),
      CLAUDE_EVENTS: JSON.stringify([
        { type: 'system', subtype: 'init', tools: ['Bash'] },
        { type: 'system', subtype: 'permission_denied', tool_name: tool, tool_input: input },
        { type: 'result', is_error: false, permission_denials: [
          { tool_name: tool, tool_input: input }, null,
        ] },
      ]),
    });
    expect(result.exitCode).toBe(33);
    expect(result.output).toBe('');
    expect(events(result)).toContainEqual(expect.objectContaining({
      stage: 'claude-permission-denied', toolClass,
    }));
    expect(events(result)).toContainEqual({ event: 'failure', category: 'result-empty' });
    expect(events(result)).toContainEqual(expect.objectContaining({
      event: 'engine-result', exitCode: 0,
    }));
    expect(result.transcript).not.toContain('PRIVATE_');
  });

  it('distinguishes an output-file tool error from native tool refusal', () => {
    const result = runHarness('claude-stream-no-output', {
      ...providerEnv('claude'),
      CLAUDE_EVENTS: JSON.stringify([
        { type: 'assistant', message: { content: [
          { type: 'tool_use', id: 'output', name: 'Write', input: { file_path: '/awf/out' } },
        ] } },
        { type: 'user', message: { content: [
          { type: 'tool_result', tool_use_id: 'output', is_error: true, content: 'PRIVATE_ERROR' },
        ] } },
        { type: 'result', is_error: false },
      ]),
    });
    expect(result.exitCode).toBe(33);
    expect(events(result)).toContainEqual(expect.objectContaining({
      stage: 'claude-tool-completed', toolError: true, toolClass: 'output-write',
    }));
    expect(events(result).some(event => event.stage === 'claude-permission-denied')).toBe(false);
    expect(result.transcript).not.toContain('PRIVATE_');
  });

  it('retains final denial and result milestones after the cumulative stream byte budget', () => {
    const result = runHarness('claude-stream-budget', providerEnv('claude'));
    expect(result.exitCode).toBe(0);
    expect(events(result)).toContainEqual(expect.objectContaining({
      stage: 'claude-stream-summary', captureTruncated: true, outputState: 'present',
    }));
    expect(events(result)).toContainEqual(expect.objectContaining({
      stage: 'claude-permission-denied', toolClass: 'shell',
    }));
    expect(events(result)).toContainEqual(expect.objectContaining({ stage: 'claude-result' }));
    expect(result.transcriptBytes).toBeLessThan(16 * 1024);
    expect(result.transcript).not.toContain('PRIVATE_');
  });

  it('does not turn a silent successful Claude exit into a result', () => {
    const result = runHarness('silent-success', providerEnv('claude'));
    expect(result.exitCode).toBe(33);
    expect(result.output).toBe('');
    expect(events(result)).toContainEqual({
      event: 'output-normalization', inputState: 'empty', stdoutState: 'empty',
    });
    const transcript = events(result);
    expect(transcript[transcript.length - 1]).toEqual({ event: 'failure', category: 'result-empty' });
  });

  it.each([
    ['claude-crash-after-output', 0], ['claude-startup-crash', 2],
  ])('preserves startup retry semantics for %s without exposing streams', (scenario, retries) => {
    const result = runHarness(String(scenario), providerEnv('claude'));
    expect(result.exitCode).toBe(24);
    expect(events(result).filter(event => event.event === 'engine-retry')).toHaveLength(Number(retries));
    expect(result.transcript).not.toContain('protected engine output');
  });

  it('records the successful milestone sequence without duplicating private input', () => {
    const result = runHarness('success');
    const transcript = events(result);
    const stages = transcript
      .filter((event) => event.event === 'progress')
      .map((event) => event.stage);

    expect(result.exitCode).toBe(0);
    expect(result.output).toBe('true');
    expect(stages).toEqual([
      'configuration-accepted',
      'input-accepted',
      'runtime-paths-ready',
      'preflight-completed',
      'engine-launch-attempt',
      'engine-started',
      'engine-completed',
      'output-normalization-started',
      'output-normalized',
      'output-write-attempt',
      'output-written',
    ]);
    expect(transcript).toContainEqual(expect.objectContaining({
      event: 'resource-snapshot',
      stage: 'before-engine',
      filesystems: expect.arrayContaining([
        expect.objectContaining({
          path: 'agent-directory',
          capacityBytes: expect.any(Number),
          availableBytes: expect.any(Number),
        }),
        expect.objectContaining({
          path: 'shared-memory',
          capacityBytes: expect.any(Number),
          availableBytes: expect.any(Number),
        }),
      ]),
      directories: expect.arrayContaining([
        expect.objectContaining({
          path: 'agent-directory',
          entries: expect.any(Number),
          bytes: expect.any(Number),
          largestFileBytes: expect.any(Number),
          truncated: false,
        }),
      ]),
      memory: expect.any(Object),
    }));
    expect(transcript).toContainEqual(expect.objectContaining({
      event: 'resource-snapshot',
      stage: 'after-engine',
    }));
    expect(result.transcript).not.toContain('private prompt sentinel');
    expect(result.transcript).not.toContain('test-secret-token-value');
  });

  it('rejects conversational stdout when the finite result channel is empty', () => {
    const result = runHarness('stdout-only');
    const transcript = events(result);

    expect(result.exitCode).toBe(33);
    expect(result.output).toBe('');
    expect(transcript).toContainEqual({
      event: 'failure',
      category: 'result-empty',
    });
    expect(result.transcript).not.toContain('test-model');
    expect(transcript).toContainEqual(expect.objectContaining({
      event: 'engine-result',
      exitCode: 0,
      stdout: expect.objectContaining({
        bytes: 4,
        sha256: expect.any(String),
        sensitivity: 'redacted',
      }),
      stderr: expect.objectContaining({
        bytes: 0,
        sha256: expect.any(String),
        sensitivity: 'redacted',
      }),
    }));
    expect(transcript[transcript.length - 1]).toEqual({
      event: 'failure',
      category: 'result-empty',
    });
    expect(transcript).toContainEqual({
      event: 'output-normalization', inputState: 'empty', stdoutState: 'present',
    });
    expect(transcript).toContainEqual({ event: 'storage-probe', status: 'missing', milestones: [] });
  });
});
