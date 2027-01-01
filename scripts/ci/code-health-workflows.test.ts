import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { load } from 'js-yaml';
import { tmpdir } from 'os';
import { join } from 'path';

const workflows = join(__dirname, '../../.github/workflows');
const sampler = join(workflows, 'shared/code-health-explore.cjs');

describe.each(['architecture', 'contracts'])('Code Health %s', review => {
  const lock = readFileSync(join(workflows, `code-health-${review}.lock.yml`), 'utf8');
  type Step = { name?: string; run?: string; uses?: string; with?: Record<string, string>; env?: Record<string, string> };
  const { jobs } = load(lock) as { jobs: Record<string, { steps: Step[] }> };

  it('keeps scan failures out of the findings queue', () => {
    expect(lock).toContain('GH_AW_FAILURE_REPORT_AS_ISSUE: "false"');
    expect(lock).not.toContain('GH_AW_REPORT_FAILED_JOBS: "true"');
    expect(lock).toContain('GH_AW_MISSING_TOOL_CREATE_ISSUE: "false"');
    expect(lock).toContain('GH_AW_REPORT_INCOMPLETE_CREATE_ISSUE: "false"');
  });

  it('keeps history across days without granting checkout writes', () => {
    const restore = jobs.agent.steps.find(step => step.uses?.startsWith('actions/cache/restore@'))!.with!;
    const save = jobs.update_cache_memory.steps.find(step => step.uses?.startsWith('actions/cache/save@'))!.with!;
    const prefix = restore['restore-keys'].trim();
    expect(prefix).toContain('${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}');
    expect(prefix).not.toContain('CACHE_MEMORY_DATE');
    expect(restore.key).toBe(prefix + '${{ github.run_id }}');
    expect(save.key).toBe(restore.key);
    const launch = jobs.agent.steps.find(step => step.name === 'Execute GitHub Copilot CLI');
    const readOnlyMounts = [...(launch?.run ?? '').matchAll(/--mount "\$\{(\w+)\}:\$\{(\w+)\}:ro"/g)];
    expect(readOnlyMounts.map(([, source, destination]) => [launch?.env?.[source], launch?.env?.[destination]]))
      .toContainEqual(['${{ github.workspace }}', '${{ github.workspace }}']);
  });

  it('quarantines a complete multiline filename', () => {
    const scan = jobs.agent.steps.find(step => step.name === 'Scan cache-memory for instruction-injection content');
    if (!scan?.run) throw new Error('Missing cache scan');
    const root = mkdtempSync(join(tmpdir(), 'code-health-scan-'));
    try {
      const name = 'cache entry\npart two.json';
      writeFileSync(join(root, name), '{"text":"system: sample"}');
      writeFileSync(join(root, 'checked.json'), '{}');
      execFileSync('bash', ['-eo', 'pipefail', '-c', scan.run], { env: { ...process.env, GH_AW_CACHE_DIR: root } });
      expect(existsSync(join(root, name))).toBe(false);
      expect(existsSync(join(root, '.quarantine', name))).toBe(true);
      expect(readFileSync(join(root, 'checked.json'), 'utf8')).toBe('{}');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

});

describe('Code Health sampler', () => {
  it('finds recurring changes across directories and skips reviewed starts on the next pass', () => {
    const root = mkdtempSync(join(tmpdir(), 'code-health-'));
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
      const sample = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [sampler, ...args], {
        cwd: root, encoding: 'utf8', env: { ...process.env, GH_AW_CACHE_DIR: join(root, 'cache') },
      }));
      git('init', '-q');
      mkdirSync(join(root, 'src'));
      mkdirSync(join(root, 'proxy'));
      const pair = ['src/settings.ts', 'proxy/options.js'];
      const commits: string[] = [];
      writeFileSync(join(root, 'unrelated.ts'), 'initial');
      for (const change of ['initial', 'new option', 'new default']) {
        for (const file of pair) writeFileSync(join(root, file), change);
        git('add', '-A');
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', change);
        commits.unshift(git('rev-parse', '--short', 'HEAD'));
      }

      const { picked } = sample('pick', '--starts=co-changed');
      const lead = picked[1].target;
      expect(pair).toContain(lead);
      const { changes } = sample('focus', '1', lead);
      expect(changes.map((change: { commit: string }) => change.commit)).toEqual(commits.slice(0, 2));
      const existing = join(root, 'cache', 'checked.tmp.json');
      mkdirSync(join(root, 'cache'));
      writeFileSync(existing, 'unrelated');
      for (const { target } of picked) sample('record', 'clean', target);
      expect(readFileSync(existing, 'utf8')).toBe('unrelated');
      const next = sample('pick', '--starts=co-changed');
      expect(next.skippedCooldown).toBe(2);
      expect(next.picked).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
