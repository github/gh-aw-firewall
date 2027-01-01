import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { spawnSync } from 'child_process';

const workflowsDir = path.resolve(__dirname, '../../.github/workflows');
const source = fs.readFileSync(path.join(workflowsDir, 'test-quality-improver.md'), 'utf8');
const frontmatter = yaml.load(source.split('---')[1]) as Record<string, any>;
const lock = yaml.load(fs.readFileSync(
  path.join(workflowsDir, 'test-quality-improver.lock.yml'), 'utf8',
)) as Record<string, any>;
const handlerStep = lock.jobs.safe_outputs.steps.find(
  (step: any) => step.env?.GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG,
);
const handler = JSON.parse(handlerStep.env.GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG);

describe('test quality improver duplicate checks', () => {
  it('prepares bounded repository-scoped open PR and issue metadata before the agent runs', () => {
    const name = 'Gather bounded test-quality context';
    const context = frontmatter.steps.find((step: { name: string }) => step.name === name);
    const steps = lock.jobs.agent.steps as { name?: string; run?: string }[];
    const launch = steps.findIndex(step => step.run?.includes('copilot_harness'));
    expect(launch).toBeGreaterThan(0);
    const compiled = steps.slice(0, launch).find(step => step.name === name);
    expect(compiled?.run?.trimEnd()).toBe(context.run.trimEnd());
    const command = context.run.replace(/\\\n\s+/g, '');
    expect(command).toContain(
      'gh pr list --repo "$REPO" --state open --limit 50 --json number,title,url,headRefName,changedFiles,files >',
    );
    expect(command).toContain(
      'gh issue list --repo "$REPO" --state open --limit 50 --json number,title,url >',
    );
  });

  it('checks candidates locally without requiring live GitHub searches', () => {
    expect(source).toContain('search `open-prs.json` and `open-issues.json` locally');
    expect(source).toContain('Search titles in both snapshots and changed-file paths');
    expect(source).toContain('use `report_incomplete` rather than assuming there are no matches');
    expect(source).toContain('Do not run live GitHub searches');
    expect(source).not.toContain('with bounded `gh` queries');
  });

  it.each([
    ['success', []],
    ['pr-failure', ['prs']],
    ['issue-failure', ['issues']],
    ['pr-invalid', ['prs']],
    ['issue-invalid', ['issues']],
    ['pr-truncated-files', ['prs']],
    ['closed-failure', ['previous-prs']],
    ['all-failure', ['prs', 'issues', 'previous-prs']],
  ])('handles snapshot collection: %s', (scenario, missing) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-quality-context-'));
    try {
      fs.writeFileSync(path.join(dir, 'gh'), `#!/usr/bin/env node
const [kind, , ...args] = process.argv.slice(2);
const scenario = process.env.SCENARIO;
if (args.includes('closed')) {
  if (scenario === 'closed-failure' || scenario === 'all-failure') {
    process.stdout.write('partial'); process.exit(1);
  }
  console.log('[]'); process.exit(0);
}
if (scenario === kind + '-failure' || scenario === 'all-failure') {
  process.stdout.write('partial'); process.exit(1);
}
if (scenario === kind + '-invalid') { console.log('{}'); process.exit(0); }
const item = { number: 1, title: 'Mentions targetSymbol', url: 'https://example.com/1', body: 'Not in the snapshot' };
if (kind === 'pr') {
  item.headRefName = 'branch';
  item.files = [{ path: 'src/affected.ts' }];
  item.changedFiles = scenario === 'pr-truncated-files' ? 2 : 1;
}
const fields = args[args.indexOf('--json') + 1].split(',');
console.log(JSON.stringify([Object.fromEntries(fields.map(field => [field, item[field]]))]));
`, { mode: 0o755 });
      fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      for (const kind of ['prs', 'issues']) {
        fs.writeFileSync(path.join(dir, `open-${kind}.json`), 'stale');
      }
      const context = frontmatter.steps.find(
        (step: { name: string }) => step.name === 'Gather bounded test-quality context',
      );
      const result = spawnSync('bash', ['-c', context.run.replace(
        /\/tmp\/gh-aw\/agent\/test-quality/g, dir,
      )], {
        cwd: dir,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, REPO: 'owner/repo', SCENARIO: scenario },
        encoding: 'utf8',
        timeout: 10000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      for (const kind of ['prs', 'issues']) {
        const snapshot = path.join(dir, `open-${kind}.json`);
        if (missing.includes(kind)) {
          expect(fs.existsSync(snapshot)).toBe(false);
        } else {
          const [item] = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
          expect(item.title).toBe('Mentions targetSymbol');
          expect(item).not.toHaveProperty('body');
          if (kind === 'prs') expect(item.files[0].path).toBe('src/affected.ts');
        }
      }
      expect(fs.existsSync(path.join(dir, 'previous-prs.json'))).toBe(!missing.includes('previous-prs'));
      expect(fs.existsSync(path.join(dir, 'entrypoints.txt'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('test quality improver file protection', () => {
  it.each([
    ['source', frontmatter['safe-outputs']['create-pull-request']['allowed-files']],
    ['compiled handler', handler.create_pull_request.allowed_files],
  ])('allows direct-child and nested tests without allowing production files in %s', (_, allowedFiles) => {
    // gh-aw's matcher keeps the slash in **/, so direct children need separate patterns.
    expect(allowedFiles).toEqual([
      'src/*.test.ts',
      'src/**/*.test.ts',
      'src/*.test-utils.ts',
      'src/**/*.test-utils.ts',
      'scripts/*.test.ts',
      'scripts/**/*.test.ts',
      'tests/**',
      'containers/api-proxy/*.test.js',
      'containers/api-proxy/**/*.test.js',
      'containers/api-proxy/test-helpers/**',
      'containers/cli-proxy/*.test.js',
      'containers/cli-proxy/**/*.test.js',
      'docs/INTEGRATION-TESTS.md',
      'docs/test-analysis/**',
    ]);
  });

  it('keeps protected files blocked and PR creation bounded', () => {
    expect(frontmatter['safe-outputs']['create-pull-request']).toMatchObject({
      draft: true, max: 1, 'protected-files': 'blocked',
    });
    expect(handler.create_pull_request).toMatchObject({
      draft: true, max: 1, protected_files_policy: 'blocked',
    });
  });

  describe('test quality improver dependency preparation', () => {
    const stepName = 'Prepare locked root test dependencies';
    const sourceStep = frontmatter.steps.find(
      (step: { name: string }) => step.name === stepName,
    ) as { run: string };

    it('prepares root dependencies before launching the agent', () => {
      const steps = lock.jobs.agent.steps as { name?: string; run?: string }[];
      const index = steps.findIndex(step => step.name === stepName);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(steps[index].run?.trimEnd()).toBe(sourceStep.run.trimEnd());
      expect(steps.slice(index + 1).some(step => step.run?.includes('copilot_harness'))).toBe(true);
      expect(steps.some(step => step.name === 'Install awf dependencies')).toBe(false);
      expect(source).toContain('do not reinstall them inside the agent sandbox');
    });

    it.each([0, 1])('installs from the approved feed without rewriting the lockfile when npm exits %s', (exitCode) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-quality-dependencies-'));
      try {
        const original = JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': { name: 'fixture', version: '1.0.0' },
            'node_modules/example': {
              version: '1.2.3',
              resolved: 'https://packagefeedproxy.microsoft.io/npm/example/-/example-1.2.3.tgz',
              integrity: 'sha512-fixture',
            },
            'node_modules/@scope/example': {
              version: '2.0.0',
              resolved: 'https://packagefeedproxy.microsoft.io/npm/@scope/example/-/example-2.0.0.tgz',
              integrity: 'sha512-scoped-fixture',
            },
            'node_modules/public': {
              version: '3.0.0',
              resolved: 'https://packagefeedproxy.microsoft.io/npm/public/-/public-3.0.0.tgz',
            },
            'node_modules/custom': {
              version: '4.0.0',
              resolved: 'https://example.com/custom.tgz',
            },
          },
        }, null, 2) + '\n';
        fs.writeFileSync(path.join(dir, 'package-lock.json'), original);
        fs.writeFileSync(path.join(dir, 'npm'), `#!/usr/bin/env node
  const fs = require('fs');
  fs.copyFileSync('package-lock.json', 'installed-lock.json');
  fs.writeFileSync('npm-args.json', JSON.stringify(process.argv.slice(2)));
  process.exit(${exitCode});
  `, { mode: 0o755 });

        const result = spawnSync('bash', ['-c', sourceStep.run], {
          cwd: dir,
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir },
          encoding: 'utf8',
          timeout: 10000,
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(exitCode);
        expect(fs.readFileSync(path.join(dir, 'installed-lock.json'), 'utf8')).toBe(original);
        expect(JSON.parse(fs.readFileSync(path.join(dir, 'npm-args.json'), 'utf8'))).toEqual([
          'ci', '--ignore-scripts', '--registry=https://packagefeedproxy.microsoft.io/npm/', '--no-audit', '--no-fund',
        ]);
        expect(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8')).toBe(original);
        expect(fs.readdirSync(dir).filter(file => file.startsWith('test-quality-package-lock.'))).toEqual([]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
