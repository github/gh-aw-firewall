import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { execFileSync, spawnSync } from 'child_process';

const workflowsDir = path.resolve(__dirname, '../../.github/workflows');
const sourcePath = path.join(workflowsDir, 'test-coverage-reporter.md');
const lockPath = path.join(workflowsDir, 'test-coverage-reporter.lock.yml');

describe('test coverage reporter workflow token optimization config', () => {
  it('allows 30 minutes for reporting in the source and compiled agent settings', () => {
    const source = fs.readFileSync(sourcePath, 'utf-8');
    const lock = fs.readFileSync(lockPath, 'utf-8');
    const compiled = yaml.load(lock) as {
      jobs: Record<string, {
        steps: Array<{ id?: string; 'timeout-minutes'?: number; env?: Record<string, string | number> }>;
      }>;
    };
    const execution = compiled.jobs.agent.steps.find(step => step.id === 'agentic_execution');

    expect(source).toMatch(/^timeout-minutes: 30$/m);
    expect(execution?.['timeout-minutes']).toBe(32);
    expect(lock).toMatch(/^        timeout-minutes: 32$/m);
    expect(lock).toMatch(/^          GH_AW_TIMEOUT_MINUTES: 30$/m);
    expect(lock).toMatch(/^          GH_AW_ENGINE_STEP_TIMEOUT_MINUTES: 30$/m);
    expect(lock).toMatch(/^          GH_AW_TIMEOUT_MINUTES: "30"$/m);
  });

  it('hands off the full precomputed report template through an allowed file read', () => {
    const source = fs.readFileSync(sourcePath, 'utf-8');
    const prompt = source.split(/^---$/m)[2];

    expect(source).toContain('cat:/tmp/gh-aw/agent/coverage-report-template.txt');
    expect(source).toContain('} > /tmp/gh-aw/agent/coverage-report-template.txt');
    expect(prompt).toContain('cat /tmp/gh-aw/agent/coverage-report-template.txt');
    expect(prompt).not.toContain('${{ steps.');
    expect(prompt).toContain('run git log, or read coverage summary files');
    expect(prompt).toContain('Preserve the data sections from the pre-computed report template');
    for (const [step, output] of [
      ['critical-gaps', 'CRITICAL_GAPS'],
      ['coverage-table', 'COVERAGE_TABLE'],
      ['func-audit', 'FUNC_AUDIT'],
      ['recent-changes', 'RECENT_FILES'],
    ]) {
      expect(source).toContain(`\${{ steps.${step}.outputs.${output} }}`);
    }
    expect(source).toContain("fs.readFileSync('coverage/coverage-summary.json', 'utf8')");
  });

  it('compiles the report file handoff and its narrowly scoped read permission', () => {
    const lock = fs.readFileSync(lockPath, 'utf-8');

    expect(lock).toContain('} > /tmp/gh-aw/agent/coverage-report-template.txt');
    expect(lock).toContain('shell(cat:/tmp/gh-aw/agent/coverage-report-template.txt)');
    expect(lock).toContain('{\\"author_file\\":\\".github/workflows/test-coverage-reporter.md\\"}');
    expect(lock).not.toContain('EXPR_STEPS_DISCUSSION_TEMPLATE_OUTPUTS_DISCUSSION_BODY');
  });

  it('isolates reports by event and revision without cancelling active reports', () => {
    const source = fs.readFileSync(sourcePath, 'utf-8');
    const lock = fs.readFileSync(lockPath, 'utf-8');

    const group = 'test-coverage-reporter-${{ github.event_name }}-${{ github.event.workflow_run.head_sha || github.sha }}';
    expect(source).toContain(`group: "${group}"`);
    expect(lock).toContain(`group: ${group}`);
    expect(source).toContain(`concurrency: "${group.replace('reporter-', 'reporter-agent-')}"`);
    expect(lock).toContain(`group: "${group.replace('reporter-', 'reporter-agent-')}"`);
    expect(lock).not.toContain('group: "gh-aw-copilot-${{ github.workflow }}"');
    expect(source).toContain('cancel-in-progress: false');
    expect(lock).toContain('cancel-in-progress: false');
  });

  it('removes unused tool injection and trims precomputed coverage context in source workflow', () => {
    const source = fs.readFileSync(sourcePath, 'utf-8');

    expect(source).toContain('github: false');
    expect(source).not.toContain('bash: false');
    expect(source).not.toContain('bash: true');
    // Narrowly scoped read access for coverage brief (compatible with no general bash access)
    expect(source).toContain('cat:/tmp/gh-aw/agent/coverage-gaps-brief.txt');
    expect(source).toContain('model: summarization');
    expect(source).not.toContain('toolsets: [repos, discussions]');
    expect(source).not.toContain('bash: true');
    expect(source).toContain('const SECURITY_CRITICAL = [');
    expect(source).toContain("'docker-manager'");
    expect(source).toContain("'host-iptables'");
    expect(source).toContain("'squid-config'");
    expect(source).toContain("'domain-patterns'");
    expect(source).toContain("'cli'");
    expect(source).toContain('.filter(r => r.stmts < 80 || SECURITY_CRITICAL.some(s => r.file.includes(s)))');
    expect(source).toContain('.slice(0, 20);');

    // Token optimization: coverage-json step removed (COVERAGE_TABLE alone is sufficient)
    expect(source).not.toContain('coverage-json');
    expect(source).not.toContain('COVERAGE_JSON');

    // Token optimization: pre-built discussion template step added
    expect(source).toContain('Pre-build discussion template');
    expect(source).toContain('id: discussion-template');
    expect(source).toContain('coverage-report-template.txt');
    expect(source).not.toContain('The pre-built discussion template is in `${{ steps.discussion-template.outputs.DISCUSSION_BODY }}`.');
    expect(source).not.toContain('Using only this brief and the full discussion body in `${{ steps.discussion-template.outputs.DISCUSSION_BODY }}`');

    // Runtime optimization: npm cache (restore+save) before npm ci
    expect(source).toContain('- name: Cache npm dependencies');
    expect(source).toContain('uses: actions/cache');

    // Runtime optimization: avoid full unshallow fetch
    expect(source).toContain('git fetch --shallow-since="7 days ago" --no-tags origin HEAD');
    expect(source).not.toContain('git fetch --prune --unshallow --tags');

    // Token optimization: FUNC_AUDIT uses branch counts instead of misleading ternary line listing
    expect(source).toContain('branch count');
    expect(source).toContain('if-branches:');
    expect(source).not.toContain('\\?.*:');
  });

  it('compiles without GitHub MCP server injection while preserving safeoutputs reporting', () => {
    const lock = fs.readFileSync(lockPath, 'utf-8');

    expect(lock).not.toContain('ghcr.io/github/github-mcp-server');
    expect(lock).not.toContain('GITHUB_TOOLSETS');
    expect(lock).not.toContain('github_mcp_tools_with_safeoutputs_prompt.md');
    expect(lock).toContain('GH_AW_MCP_CLI_SERVERS_LIST: "- `safeoutputs` — run `safeoutputs --help` to see available tools"');
    expect(lock).toContain('"safeoutputs": {');
    expect(lock).not.toContain('"github": {');
    // Narrowly scoped cat access; no general bash/npm/node shell tools
    expect(lock).toContain("shell(cat:/tmp/gh-aw/agent/coverage-gaps-brief.txt)");
    expect(lock).not.toContain("shell(npm");
    expect(lock).not.toContain("shell(node");
    expect(lock).not.toContain("shell(bash");
    expect(lock).toContain('const SECURITY_CRITICAL = [');
    expect(lock).toContain('.filter(r => r.stmts < 80 || SECURITY_CRITICAL.some(s => r.file.includes(s)))');
    expect(lock).toContain('.slice(0, 20);');

    // Token optimization: coverage-json step removed
    expect(lock).not.toContain('coverage-json');
    expect(lock).not.toContain('COVERAGE_JSON');

    // Token optimization: pre-built discussion template step compiled correctly
    expect(lock).toContain('id: discussion-template');
    expect(lock).toContain('coverage-report-template.txt');
    expect(lock).not.toContain('The pre-built discussion template is in `${{ steps.discussion-template.outputs.DISCUSSION_BODY }}`.');
    expect(lock).not.toContain('Using only this brief and the full discussion body in `${{ steps.discussion-template.outputs.DISCUSSION_BODY }}`');
    expect(lock).toContain('- name: Cache npm dependencies');
    expect(lock).toContain('uses: actions/cache@');
    expect(lock).toContain('git fetch --shallow-since=\\"7 days ago\\" --no-tags origin HEAD');
    expect(lock).not.toContain('git fetch --prune --unshallow --tags');

    // Token optimization: FUNC_AUDIT uses branch counts (not ternary line listing)
    expect(lock).toContain('branch count');
    expect(lock).toContain('if-branches:');

    // Expression variables are passed via env entries that expand at runtime
    // The compiler uses GH_AW_GITHUB_REPOSITORY for ${{ github.repository }} references
    expect(lock).toContain('GH_AW_GITHUB_REPOSITORY: ${{ github.repository }}');
  });
});

describe('test coverage reporter artifact handoff', () => {
  const source = yaml.load(fs.readFileSync(sourcePath, 'utf8').split(/^---$/m)[1]) as Record<string, any>;
  const lock = yaml.load(fs.readFileSync(lockPath, 'utf8')) as Record<string, any>;
  const producer = yaml.load(fs.readFileSync(path.join(workflowsDir, 'test-coverage.yml'), 'utf8')) as Record<string, any>;
  const validation = source.steps.find((step: any) => step.id === 'coverage-artifact');

  it('accepts only same-repository main pushes and checks out the upstream revision', () => {
    for (const workflow of [source, lock]) {
      expect(workflow.on.workflow_run).toEqual({
        workflows: ['Test Coverage'], types: ['completed'], branches: ['main'],
      });
      expect(workflow.on.push).toBeUndefined();
      expect(workflow.on.schedule).toBeDefined();
      expect(workflow.on.workflow_dispatch).toBeDefined();
    }
    expect(source.if).toContain("github.event.workflow_run.event == 'push'");
    expect(source.if).toContain("github.event.workflow_run.head_branch == 'main'");
    expect(source.if).toContain('github.event.workflow_run.head_repository.full_name == github.repository');
    expect(lock.jobs.activation.if).toContain('github.event.workflow_run.head_repository.full_name == github.repository');
    expect(source.checkout.ref).toBe('${{ github.event.workflow_run.head_sha || github.sha }}');
    expect(lock.jobs.agent.steps.find((step: any) => step.uses?.startsWith('actions/checkout@')).with.ref)
      .toBe(source.checkout.ref);
  });

  it('binds the summary to both the producer run ID and SHA without changing existing coverage checks', () => {
    const upload = producer.jobs.coverage.steps.find((step: any) => step.name === 'Upload coverage summary for reporter');
    const download = source.steps.find((step: any) => step.id === 'download-coverage');
    expect(upload.if).toBe("github.event_name == 'push'");
    expect(upload.with).toMatchObject({
      name: 'coverage-summary-${{ github.sha }}',
      path: 'coverage/coverage-summary.json',
      'if-no-files-found': 'error',
    });
    expect(download.with).toMatchObject({
      name: 'coverage-summary-${{ github.event.workflow_run.head_sha }}',
      'run-id': '${{ github.event.workflow_run.id }}',
      'github-token': '${{ github.token }}',
    });
    expect(download.if).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(download['continue-on-error']).toBe(true);
    expect(producer.jobs.coverage.name).toBe('Test Coverage Report');
    expect(producer.jobs.coverage.steps.filter((step: any) => step.run === 'npm run test:coverage')).toHaveLength(1);
    expect(producer.jobs.coverage.steps.find((step: any) => step.name === 'Upload coverage reports').with.name)
      .toBe('coverage-report');
  });

  it('falls back locally for schedules, failed runs, and unavailable artifacts', () => {
    expect(validation.if).toBe("steps.download-coverage.outcome == 'success'");
    const coverage = source.steps.find((step: any) => step.id === 'coverage');
    expect(coverage.if).toBe("steps.coverage-artifact.outputs.available != 'true'");
    expect(coverage.run).toContain('npm run test:coverage');
    expect(source.steps.some((step: any) => step.name === 'Build')).toBe(false);
    for (const id of ['download-coverage', 'coverage-artifact', 'coverage']) {
      const authored = source.steps.find((step: any) => step.id === id);
      const compiled = lock.jobs.agent.steps.find((step: any) => step.id === id);
      expect(compiled.if).toContain(authored.if);
      expect(compiled.run).toBe(authored.run);
      expect(compiled.with).toEqual(authored.with);
    }
    expect(source['safe-outputs']['create-discussion']).toEqual({
      'title-prefix': '[Coverage Report] ', category: 'general',
    });
  });

  describe('summary validation', () => {
    let dir: string;
    let sha: string;
    const metrics = Object.fromEntries(['statements', 'branches', 'functions', 'lines'].map(
      metric => [metric, { total: 10, covered: 8, skipped: 0, pct: 80 }],
    ));

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-handoff-'));
      execFileSync('git', ['init', '--quiet'], { cwd: dir });
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
        '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '--allow-empty', '-m', 'fixture'], { cwd: dir });
      sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
      fs.writeFileSync(path.join(dir, 'output'), '');
    });

    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    function validate(content?: string, expectedSha = sha) {
      const artifact = path.join(dir, 'artifact.json');
      if (content !== undefined) fs.writeFileSync(artifact, content);
      return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', validation.run], {
        cwd: dir, encoding: 'utf8',
        env: {
          ...process.env, COVERAGE_SHA: expectedSha, COVERAGE_ARTIFACT: artifact,
          GITHUB_OUTPUT: path.join(dir, 'output'),
        },
      });
    }

    it('reuses valid coverage and normalizes producer workspace paths', () => {
      const result = validate(JSON.stringify({
        total: metrics, '/producer/workspace/src/cli.ts': metrics,
      }));
      expect(result.status).toBe(0);
      expect(fs.readFileSync(path.join(dir, 'output'), 'utf8')).toBe('available=true\n');
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'coverage/coverage-summary.json'), 'utf8')))
        .toEqual({ total: metrics, 'src/cli.ts': metrics });
    });

    it('drops the unused Istanbul branchesTrue metric without changing report metrics', () => {
      const entry = {
        ...metrics, branchesTrue: { total: 0, covered: 0, skipped: 0, pct: 'Unknown' },
      };
      const result = validate(JSON.stringify({
        total: entry, '/producer/workspace/src/cli.ts': entry,
      }));
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('::warning::');
      expect(fs.readFileSync(path.join(dir, 'output'), 'utf8')).toBe('available=true\n');
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'coverage/coverage-summary.json'), 'utf8')))
        .toEqual({ total: metrics, 'src/cli.ts': metrics });
    });

    it.each(['total', 'src/cli.ts'])('still rejects unexpected metrics in %s', key => {
      const result = validate(JSON.stringify({
        total: metrics, 'src/cli.ts': metrics,
        [key]: { ...metrics, branchesTrue: { pct: 'Unknown' }, foo: { pct: 80 } },
      }));
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('Unexpected coverage metric key');
      expect(fs.readFileSync(path.join(dir, 'output'), 'utf8')).toBe('');
      expect(fs.existsSync(path.join(dir, 'coverage/coverage-summary.json'))).toBe(false);
    });

    it.each(['Unknown', null, -1, 101])('still rejects a required metric percentage of %s', pct => {
      const result = validate(JSON.stringify({
        total: { ...metrics, branchesTrue: { pct: 'Unknown' }, lines: { pct } },
        'src/cli.ts': metrics,
      }));
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('Invalid coverage metric values');
      expect(fs.readFileSync(path.join(dir, 'output'), 'utf8')).toBe('');
      expect(fs.existsSync(path.join(dir, 'coverage/coverage-summary.json'))).toBe(false);
    });

    it.each([
      ['missing file', undefined],
      ['malformed JSON', '{'],
      ['missing totals', '{}'],
      ['file entries without total', JSON.stringify({ 'src/cli.ts': metrics })],
      ['missing metrics', '{"total":{}}'],
      ['invalid percentage', JSON.stringify({ total: { ...metrics, lines: { pct: 101 } } })],
    ])('falls back for %s', (_, content) => {
      expect(validate(content).status).toBe(0);
      expect(fs.readFileSync(path.join(dir, 'output'), 'utf8')).toBe('');
      expect(fs.existsSync(path.join(dir, 'coverage/coverage-summary.json'))).toBe(false);
    });

    it('never uses coverage from a different revision', () => {
      const result = validate(JSON.stringify({ total: metrics }), '0'.repeat(40));
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Coverage revision does not match checkout');
      expect(fs.readFileSync(path.join(dir, 'output'), 'utf8')).toBe('');
      expect(fs.existsSync(path.join(dir, 'coverage/coverage-summary.json'))).toBe(false);
    });
  });
});
