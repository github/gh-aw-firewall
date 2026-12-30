import { events, providerEnv, runHarness } from './agent-entrypoint-harness.test-utils';

describe('enclave agent entrypoint engine policy and launch', () => {
  it.each(['codex', 'claude'])('runs %s with private writable state and a read-only seed cwd', engine => {
    const result = runHarness('model-limits', providerEnv(engine));
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe('true');
    expect(result.cwd).toMatch(/\/seed$/);
    expect(result.environment).toMatch(/HOME=.*\/agent\/home\n/);
    expect(result.environment).toContain(engine === 'codex'
      ? 'OPENAI_BASE_URL=http://172.31.0.30:10000/v1\n'
      : 'ANTHROPIC_BASE_URL=http://172.31.0.30:10001');
    expect(result.environment).toMatch(engine === 'codex'
      ? /CODEX_HOME=.*\/agent\/codex\n/
      : /CLAUDE_CONFIG_DIR=.*\/agent\/claude\n/);
    expect(result.environment).toContain(engine === 'codex'
      ? 'OPENAI_API_KEY=model-budget-capability-sentinel'
      : 'ANTHROPIC_AUTH_TOKEN=model-budget-capability-sentinel');
    expect(result.transcript).not.toContain('model-budget-capability-sentinel');
    expect(result.arguments).toContain(`native ${engine === 'codex' ? 'Codex CLI' : 'Claude Code CLI'}`);
    expect(result.arguments).toContain('Your conversational response is not the result channel');
    expect(result.arguments).not.toContain('--max-model-requests');
    expect(result.arguments).not.toContain('--max-model-tokens');
    if (engine === 'codex') {
      expect(result.arguments.split('\n')).not.toContain('--dangerously-bypass-approvals-and-sandbox');
      expect(result.arguments).not.toContain('--approve-for-me');
      expect(result.arguments).toContain('model_providers.awf.env_key="OPENAI_API_KEY"');
      expect(result.arguments).toContain('--ephemeral');
    } else {
      expect(result.arguments).toContain('--print');
      expect(result.arguments).toContain('--bare');
      expect(result.arguments).not.toContain('--dangerously-skip-permissions');
      expect(result.arguments).toContain('--permission-mode\ndefault\n');
      expect(result.arguments).toContain('--permission-prompts\nhost\n');
      expect(result.arguments).toContain('--allowedTools\nRead,Glob,Grep\n');
      expect(result.arguments).toContain('--output-format\nstream-json\n');
      expect(result.arguments).toContain('--strict-mcp-config');
      expect(result.arguments).toContain('{"mcpServers":{}}');
      expect(result.arguments).toContain('--no-session-persistence');
    }
  });

  it('requires explicit opt-in for Codex approval and sandbox bypass', () => {
    const result = runHarness('model-limits', {
      ...providerEnv('codex'),
      AWF_ENCLAVE_AGENT_CODEX_BYPASS_APPROVALS: 'true',
    });
    expect(result.exitCode).toBe(0);
    expect(result.arguments.split('\n')).toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  it('accepts the trusted unattended Claude shell and file policy', () => {
    const result = runHarness('model-limits', {
      ...providerEnv('claude'),
      AWF_ENCLAVE_AGENT_CLAUDE_PERMISSION_PROMPTS: 'none',
      AWF_ENCLAVE_AGENT_CLAUDE_ALLOWED_TOOLS: 'Bash,Read,Write,Edit,Glob,Grep',
    });
    expect(result.exitCode).toBe(0);
    expect(result.arguments).toContain('--permission-mode\ndefault\n');
    expect(result.arguments).toContain('--permission-prompts\nnone\n');
    expect(result.arguments).toContain('--allowedTools\nBash,Read,Write,Edit,Glob,Grep\n');
  });

  it.each<Record<string, string>>([
    { AWF_ENCLAVE_AGENT_CLAUDE_PERMISSION_PROMPTS: 'invalid' },
    { AWF_ENCLAVE_AGENT_CLAUDE_PERMISSION_PROMPTS: 'auto' },
    { AWF_ENCLAVE_AGENT_CLAUDE_ALLOWED_TOOLS: '--dangerously-skip-permissions' },
    { AWF_ENCLAVE_AGENT_CLAUDE_ALLOWED_TOOLS: '' },
  ])('rejects invalid Claude permission policy %j', policy => {
    const result = runHarness('model-limits', { ...providerEnv('claude'), ...policy });
    expect(result.exitCode).toBe(10);
    expect(result.arguments).toBe('');
    expect(events(result)).toContainEqual({ event: 'failure', category: 'configuration-invalid' });
  });

  it('rejects a Codex shell-launch failure even when the CLI exits zero and prints a result', () => {
    const result = runHarness('shell-launch-failed', providerEnv('codex'));
    expect(result.exitCode).toBe(33);
    expect(result.output).toBe('');
    expect(events(result)).toContainEqual(expect.objectContaining({
      event: 'engine-result', exitCode: 0,
    }));
    const transcript = events(result);
    expect(transcript[transcript.length - 1]).toEqual({ event: 'failure', category: 'result-empty' });
    expect(result.transcript).not.toContain('bwrap:');
  });

  it.each(['codex', 'claude'])('rejects non-proxy endpoints for %s', engine => {
    for (const endpoint of ['https://api.openai.com', 'http://172.30.0.30:10000', '']) {
      const result = runHarness('model-limits', {
        ...providerEnv(engine), AWF_ENCLAVE_AGENT_API_ENDPOINT: endpoint,
      });
      expect(result.exitCode).toBe(10);
      expect(result.arguments).toBe('');
    }
  });

  it.each(['codex', 'claude'])('fails closed for all unsupported %s GitHub MCP modes', engine => {
    const githubModes: Array<Record<string, string>> = [
      { AWF_ENCLAVE_AGENT_GITHUB_ENABLED: 'true' },
      { AWF_ENCLAVE_AGENT_GITHUB_ENABLED: 'true', AWF_ENCLAVE_AGENT_GITHUB_AUTH_MODE: 'scoped-bearer' },
      { AWF_ENCLAVE_AGENT_DYNAMIC_ENABLED: 'true' },
      { AWF_ENCLAVE_AGENT_GITHUB_AUTH_MODE: 'scoped-bearer' },
      { AWF_GITHUB_MCP_AUTHORIZATION: 'private-delegated-bearer-sentinel' },
    ];
    for (const githubEnv of githubModes) {
      const result = runHarness('model-limits', { ...providerEnv(engine), ...githubEnv });
      expect(result.exitCode).toBe(10);
      expect(result.arguments).toBe('');
      expect(result.transcript).toContain('configuration-invalid');
    }
  });

  it.each(['codex', 'claude'])('rejects root execution for %s instead of weakening permission checks', engine => {
    const result = runHarness('root-engine', providerEnv(engine));
    expect(result.exitCode).toBe(10);
    expect(result.arguments).toBe('');
  });

  it.each(['codex', 'claude'])('does not fall back to another engine when %s is missing', engine => {
    const result = runHarness('missing-copilot', providerEnv(engine));
    expect(result.exitCode).toBe(24);
    expect(events(result)).toContainEqual(expect.objectContaining({
      event: 'preflight', path: `${engine}-executable`, exists: false,
    }));
    expect(result.arguments).toBe('');
  });

  it.each(['codex', 'claude'])('requires proxy authentication for %s without inventing credentials', engine => {
    const result = runHarness('model-limits', {
      ...providerEnv(engine),
      ...(engine === 'codex' ? { OPENAI_API_KEY: '' } : { ANTHROPIC_API_KEY: '' }),
    });
    expect(result.exitCode).toBe(10);
    expect(result.arguments).toBe('');
  });

  it('does not pass unsupported model-limit flags to Copilot CLI', () => {
    const result = runHarness('model-limits');

    expect(result.exitCode).toBe(0);
    expect(result.arguments).not.toContain('--max-model-requests');
    expect(result.arguments).not.toContain('--max-model-tokens');
  });

  it.each<[string, string, boolean]>([
    ['missing-copilot', 'not-found', false],
    ['non-executable-copilot', 'not-executable', true],
  ])('fails preflight safely for %s', (scenario, category, exists) => {
    const result = runHarness(scenario);
    const transcript = events(result);

    expect(result.exitCode).toBe(24);
    expect(transcript).toContainEqual(expect.objectContaining({
      event: 'preflight',
      path: 'copilot-executable',
      exists,
    }));
    expect(transcript).toContainEqual(expect.objectContaining({
      event: 'operation-error',
      operation: 'preflight-copilot-executable',
      category,
    }));
    expect(transcript[transcript.length - 1])
      .toEqual({ event: 'failure', category: 'engine-failed' });
  });

  it('accepts an installed gh tool without changing the protected execution path', () => {
    const result = runHarness('installed-gh');
    const transcript = events(result);

    expect(result.exitCode).toBe(0);
    expect(result.output).toBe('true');
    expect(transcript).not.toContainEqual(expect.objectContaining({
      path: 'github-cli',
      type: 'forbidden-executable',
    }));
  });

  it('writes a private MCP-only configuration and redacts its agent identity', () => {
    const result = runHarness('github-config');
    const config = JSON.parse(result.output);

    expect(config).toEqual({
      mcpServers: {
        github: {
          type: 'http',
          url: 'http://172.31.0.40:8080/mcp/github',
          headers: {
            Authorization: 'enclaveAgentId0123456789abcdef012345',
          },
        },
      },
    });
    expect(result.transcript).toBe('[REDACTED]');
  });

  it('identifies a missing working directory without logging its path', () => {
    const result = runHarness('missing-seed');
    const transcript = events(result);

    expect(result.exitCode).toBe(24);
    expect(transcript).toContainEqual({
      event: 'preflight',
      path: 'seed-directory',
      exists: false,
      type: 'missing',
    });
    expect(transcript).toContainEqual(expect.objectContaining({
      event: 'operation-error',
      operation: 'preflight-seed-directory',
      category: 'not-found',
      errno: 2,
    }));
    expect(result.transcript).not.toContain('/private/');
  });

  it('records a redacted actionable launch OSError and existing Copilot diagnostics', () => {
    const result = runHarness('launch-oserror');
    const transcript = events(result);

    expect(result.exitCode).toBe(24);
    expect(transcript).toContainEqual(expect.objectContaining({
      event: 'operation-error',
      operation: 'engine-launch',
      exception: 'FileNotFoundError',
      category: 'not-found',
      errno: 2,
      strerror: expect.any(String),
    }));
    expect(transcript).toContainEqual(expect.objectContaining({
      event: 'engine-diagnostics',
      log: expect.objectContaining({
        bytes: expect.any(Number),
        sha256: expect.any(String),
        sensitivity: 'redacted',
      }),
    }));
    expect(result.transcript).not.toContain('test-secret-token-value');
    expect(result.transcript).not.toContain('/private/repository/secret-path');
    expect(result.transcript).not.toContain('[REDACTED]');
  });
});
