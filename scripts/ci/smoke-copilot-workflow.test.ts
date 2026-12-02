import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

const workflowsDir = path.resolve(__dirname, '../../.github/workflows');

interface WorkflowFrontmatter {
  'timeout-minutes'?: number;
  engine?: {
    id: string;
    version: string;
    'checksums-sha256': string;
    model?: string;
  };
  tools?: {
    bash?: string[];
    github?: false;
  };
  'safe-outputs'?: {
    noop?: {
      max?: number;
      'report-as-issue'?: boolean;
    };
  };
}

function loadFrontmatter(file: string): WorkflowFrontmatter {
  const source = fs.readFileSync(path.join(workflowsDir, file), 'utf-8');
  const match = source.match(/^---\n([\s\S]*?)\n---/);
  if (!match) {
    throw new Error(`No frontmatter found in ${file}`);
  }
  return yaml.load(match[1]) as WorkflowFrontmatter;
}

const copilotSmokeWorkflows = [
  { name: 'smoke-copilot-byok-aoai-apikey', file: 'smoke-copilot-byok-aoai-apikey.md' },
  { name: 'smoke-copilot-byok-aoai-entra', file: 'smoke-copilot-byok-aoai-entra.md' },
  { name: 'smoke-copilot-byok', file: 'smoke-copilot-byok.md' },
  { name: 'smoke-copilot', file: 'smoke-copilot.md' },
  { name: 'smoke-copilot-network-isolation', file: 'smoke-copilot-network-isolation.md' },
];

const copilotInstallerWorkflows = [
  ...copilotSmokeWorkflows,
  ...[
    'build-test',
    'claude-token-usage-analyzer',
    'claude-token-optimizer',
    'firewall-issue-dispatcher',
    'security-guard',
    'smoke-chroot',
    'smoke-cloud-hypervisor',
    'smoke-otel-tracing',
    'smoke-services',
    'test-coverage-improver',
  ].map(name => ({ name, file: `${name}.md` })),
];

describe('smoke copilot workflow output requirements', () => {
  it('claude-token-optimizer reports successful no-issue exits with noop', () => {
    const source = fs.readFileSync(
      path.join(workflowsDir, 'claude-token-optimizer.md'),
      'utf-8',
    );

    expect(loadFrontmatter('claude-token-optimizer.md')['safe-outputs']?.noop).toEqual({
      max: 1,
      'report-as-issue': false,
    });
    expect(source).toContain(
      'Every successful run must end with exactly one terminal safe output',
    );
    expect(source).toContain(
      'If `$TOP_WORKFLOW` is empty or `$TARGET_NOT_FOUND` is `1`, log that no eligible workflow file could be staged, then call `noop`',
    );
    expect(source).toContain(
      'If no report exists, do **not** create an optimization issue. Log that no token usage report was found',
    );
    expect(source).toContain(
      'then call `noop` with that explanation.',
    );
    expect(source).toContain('Perform this check before Step 1.');
    expect(source).toContain('If the staged target file is empty, also call `noop` immediately.');
    expect(source).toContain('Do not query report issues, scan run directories, or try to reconstruct a target when none was staged.');
  });

  it('claude-token-optimizer reserves completion time and propagates its 25-minute budget', () => {
    const source = fs.readFileSync(path.join(workflowsDir, 'claude-token-optimizer.md'), 'utf-8');
    const frontmatter = loadFrontmatter('claude-token-optimizer.md');
    const compiled = yaml.load(fs.readFileSync(
      path.join(workflowsDir, 'claude-token-optimizer.lock.yml'), 'utf-8',
    )) as {
      jobs: Record<string, {
        'timeout-minutes'?: number;
        steps: Array<{ id?: string; run?: string; env?: Record<string, unknown>; 'timeout-minutes'?: number }>;
      }>;
    };
    const execution = compiled.jobs.agent.steps.find(step => step.id === 'agentic_execution')!;
    const environments = Object.values(compiled.jobs).flatMap(job => job.steps)
      .map(step => step.env).filter(env => env !== undefined);
    const timeoutValues = (key: string) => environments
      .filter(env => key in env).map(env => Number(env[key]));
    const budget = source.split('## Execution Budget and Completion')[1]
      .split('## Step 1: Find the Latest Token Usage Report')[0];

    expect(frontmatter['timeout-minutes']).toBe(25);
    expect(compiled.jobs.agent['timeout-minutes']).toBeGreaterThan(25);
    expect(execution['timeout-minutes']).toBe(25);
    expect(execution.run).toContain(String.raw`\"agentTimeout\":25`);
    expect(timeoutValues('GH_AW_TIMEOUT_MINUTES')).toEqual([25, 25]);
    expect(timeoutValues('GH_AW_ENGINE_STEP_TIMEOUT_MINUTES')).toEqual([25]);
    expect(budget).toContain('Spend at most 15 minutes on discovery and analysis');
    expect(budget).toContain('reserve the remaining 10 minutes');
    expect(budget).toContain('one pass per usable successful target-workflow transcript');
    expect(budget).toContain('leave unresolved values unknown');
    expect(budget).toContain('proceed to Step 6');
    expect(budget).toContain('stop optional investigation');
    expect(budget).toContain('call `report_incomplete` with the blocker and stop');
    expect(budget).toContain('Do not debug or repair unavailable tools or MCP connections.');
  });

  it('runs token-usage verification only after the agent succeeds', () => {
    for (const file of ['smoke-copilot.md', 'smoke-copilot.lock.yml']) {
      const workflow = fs.readFileSync(path.join(workflowsDir, file), 'utf-8');

      expect(workflow).toMatch(
        /^[ \t]*verify_token_usage:[ \t]*\r?\n(?:[ \t]*name:[^\r\n]*\r?\n)?[ \t]*needs:[ \t]*agent[ \t]*\r?\n[ \t]*if:[ \t]*needs\.agent\.result == 'success'[ \t]*$/m,
      );
      expect(workflow).toContain('check-token-usage.js --artifact-root /tmp/gh-aw-agent --engine copilot');
    }
  });

  for (const workflow of copilotInstallerWorkflows) {
    it(`${workflow.name}: pins the CLI release and its independently reviewed checksum manifest`, () => {
      const engine = loadFrontmatter(workflow.file).engine;
      expect(engine).toMatchObject({
        id: 'copilot',
        version: '1.0.101',
        'checksums-sha256': '018625eac68670d66ede904b9b82cdcd6ab8f87ba20e6e1fbdf0b62c8295d5be',
      });

      const lock = yaml.load(fs.readFileSync(
        path.join(workflowsDir, `${workflow.name}.lock.yml`), 'utf-8',
      )) as {
        jobs: { agent: { steps: { name?: string; run?: string }[] } };
      };
      const installer = lock.jobs.agent.steps.find(step =>
        step.name === 'Install GitHub Copilot CLI');
      expect(installer?.run?.trim()).toBe(
        'bash "${RUNNER_TEMP}/gh-aw/actions/install_copilot_cli.sh" 1.0.101 ' +
        '--checksums-sha256 018625eac68670d66ede904b9b82cdcd6ab8f87ba20e6e1fbdf0b62c8295d5be ' +
        '--cooldown-days 3',
      );
    });

  }

  for (const workflow of copilotSmokeWorkflows) {
    it(`${workflow.name}: requires noop fallback when no pull request context exists`, () => {
      const source = fs.readFileSync(path.join(workflowsDir, workflow.file), 'utf-8');
      const normalizedSource = source.replace(/\s+/g, ' ');

      if (workflow.file === 'smoke-copilot.md') {
        expect(source).toContain(
          'For a `workflow_dispatch` or `schedule` trigger, call `noop`',
        );
        expect(source).toContain(
          'Do not attempt pull request comments or labels when there is no pull request.',
        );
      } else if (workflow.file === 'smoke-copilot-network-isolation.md') {
        expect(normalizedSource).toContain(
          '- On a `pull_request` trigger, call `add_comment` with a brief summary, both check results, and the overall PASS/FAIL.',
        );
        expect(normalizedSource).toContain(
          'If both checks pass, also call `add_labels` for `smoke-copilot-network-isolation`.',
        );
        expect(normalizedSource).toContain('Never call `noop` on a PR trigger.');
        expect(normalizedSource).toContain(
          '- On `workflow_dispatch` or `schedule`, call `noop` with a concise PASS/FAIL summary.',
        );
        expect(normalizedSource).toContain(
          'Do not attempt PR comments or labels without a PR.',
        );
      } else {
        expect(source).toContain('**If triggered by a pull request**');
        expect(source).toContain('If all tests pass on a pull request trigger:');
        expect(source).toContain(
          '**If triggered by workflow_dispatch or schedule** (no PR context), call `noop`',
        );
        expect(source).toContain(
          'Do NOT attempt to add pull request comments or labels when there is no pull request.',
        );
      }
    });
  }

  it('smoke-copilot: reports PR context and uses noop without a PR', () => {
    const source = fs.readFileSync(
      path.join(workflowsDir, 'smoke-copilot.md'),
      'utf-8',
    );
    const lock = fs.readFileSync(
      path.join(workflowsDir, 'smoke-copilot.lock.yml'),
      'utf-8',
    );

    expect(source).toContain(
      'If the pre-computed trigger is `pull_request`, call `add_comment`',
    );
    expect(source).toContain('Mention the current pull request author and any assignees');
    expect(source).toContain(
      'For a `workflow_dispatch` or `schedule` trigger, call `noop`',
    );
    expect(lock).not.toContain("--allow-tool '\\''shell(github:*)'\\''");
    expect(lock).toContain("github(list_pull_requests)");
  });

  it('smoke-copilot-network-isolation: supplies the trigger through the compiled prompt pipeline', () => {
    const source = fs.readFileSync(
      path.join(workflowsDir, 'smoke-copilot-network-isolation.md'), 'utf-8',
    );
    const lock = yaml.load(fs.readFileSync(
      path.join(workflowsDir, 'smoke-copilot-network-isolation.lock.yml'), 'utf-8',
    )) as {
      jobs: { activation: { steps: {
        env?: Record<string, string>;
        with?: { script?: string };
      }[] } };
    };
    const promptStep = lock.jobs.activation.steps.find(step => step.env?.GH_AW_PROMPT_CONFIG);
    expect(promptStep).toBeDefined();
    const promptConfig = JSON.parse(promptStep!.env!.GH_AW_PROMPT_CONFIG) as {
      items: { author_file?: string }[];
      author_expressions: Record<string, string>;
    };
    expect(promptConfig.items).toContainEqual({
      author_file: '.github/workflows/smoke-copilot-network-isolation.md',
    });
    expect(promptConfig.author_expressions).toEqual({
      'github.event_name': 'GH_AW_GITHUB_EVENT_NAME',
    });
    const promptSteps = lock.jobs.activation.steps.filter(step => step.env?.GH_AW_PROMPT_ENV);
    expect(promptSteps).toHaveLength(3);
    for (const step of promptSteps) {
      expect(step.env?.GH_AW_GITHUB_EVENT_NAME).toBe('${{ github.event_name }}');
      expect(JSON.parse(step.env!.GH_AW_PROMPT_ENV)).toContain('GH_AW_GITHUB_EVENT_NAME');
    }
    expect(promptSteps[1].with?.script).toContain(
      'authorExpressions: {"github.event_name":"GH_AW_GITHUB_EVENT_NAME"}',
    );
    expect(promptSteps[2].with?.script).toContain(
      'GH_AW_GITHUB_EVENT_NAME: process.env.GH_AW_GITHUB_EVENT_NAME',
    );
    expect(source).toContain('The trigger for this run is `${{ github.event_name }}`.');
    expect(source.replace(/\s+/g, ' ')).toContain(
      'do not infer the trigger from the workspace or read event files with shell tools.',
    );
  });

  it('smoke-copilot-network-isolation: grants granular curl shell permission', () => {
    const frontmatter = loadFrontmatter('smoke-copilot-network-isolation.md');
    const lock = fs.readFileSync(
      path.join(workflowsDir, 'smoke-copilot-network-isolation.lock.yml'),
      'utf-8'
    );
    const source = fs.readFileSync(
      path.join(workflowsDir, 'smoke-copilot-network-isolation.md'),
      'utf-8'
    );

    expect(frontmatter.tools?.bash).toEqual(expect.arrayContaining(['curl', 'echo']));
    expect(frontmatter.tools?.github).toBe(false);
    expect(frontmatter.engine?.model).toBe('claude-haiku-4.5');
    expect(lock).toContain("--allow-tool '\\''shell(curl:*)'\\''");
    expect(lock).toContain("--allow-tool '\\''shell(echo)'\\''");
    expect(lock).not.toContain('ghcr.io/github/github-mcp-server');
    expect(source).not.toContain('smoke-pr-data.txt');
    const normalizedSource = source.replace(/\s+/g, ' ');
    expect(normalizedSource).toContain('Issue both calls in the same response');
    expect(normalizedSource).toContain('Never call `noop` on a PR trigger.');
  });
});
