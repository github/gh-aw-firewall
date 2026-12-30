import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { stageCoverageTarget } from './stage-coverage-target';

const workflowsDir = path.resolve(__dirname, '../../.github/workflows');
const sourcePath = path.join(workflowsDir, 'test-coverage-improver.md');
const lockPath = path.join(workflowsDir, 'test-coverage-improver.lock.yml');

describe('test coverage improver workflow token optimization config', () => {
  it('preselects target file and trims prompt/tool surface in source workflow', () => {
    const source = fs.readFileSync(sourcePath, 'utf-8');

    expect(source).toContain('toolsets: [repos]');
    expect(source).not.toContain('toolsets: [repos, pull_requests]');
    expect(source).toContain('COPILOT_MODEL: claude-haiku-4-5');
    expect(source).toContain('\n  HUSKY: "0"');
    expect(source).toContain('node:*');
    expect(source).toContain('./node_modules/.bin/jest:*');
    expect(source).toContain('./node_modules/.bin/eslint:*');
    expect(source).toContain('Select target file and inject content');
    expect(source).toContain('run: ./node_modules/.bin/tsx scripts/ci/stage-coverage-target.ts');
    expect(source).not.toContain('COVERAGE_SUMMARY.md');
    expect(source).not.toContain('src/docker-manager.ts');
    expect(source).toContain('contains `NONE`, call `noop`');
    expect(source).toContain('target-file.txt');
    expect(source).toContain('target-test-file.txt');
    expect(source).toContain('source-content.txt');
    expect(source).toContain('test-content.txt');
    expect(source).toContain('Verify injected context');
    expect(source).toContain('target-test-file.txt');
    expect(source).toContain('## Turn Budget');
    expect(source).toContain('Complete this task in ≤ 7 tool calls.');
    expect(source).toContain('Start with one batched read of all staged files');
    expect(source).toContain('./node_modules/.bin/jest --testPathPattern=<file> --no-coverage 2>&1 | tail -60');
    expect(source).toContain('./node_modules/.bin/eslint <file> --max-warnings=0');
    expect(source).toContain('## Target File (pre-selected)');
    expect(source).toContain('/tmp/gh-aw/agent/target-file.txt');
    expect(source).toContain('/tmp/gh-aw/agent/target-test-file.txt');
    expect(source).toContain('/tmp/gh-aw/agent/source-content.txt');
    expect(source).toContain('/tmp/gh-aw/agent/test-content.txt');
    expect(source).toContain('cat:/tmp/gh-aw/agent/source-content.txt');
    expect(source).toContain('cat:/tmp/gh-aw/agent/test-content.txt');
    expect(source).toContain('cat:/tmp/gh-aw/agent/target-file.txt');
    expect(source).toContain('cat:/tmp/gh-aw/agent/coverage-md.txt');
    expect(source).toContain('cat:/tmp/gh-aw/agent/low-coverage.txt');
    expect(source).toContain('Do not glob-read `src/*.test.ts` for style reference.');
    expect(source).toContain('Run targeted Jest reruns only when fixing failures');
    expect(source).toContain('do not run full-suite `npm run test` or `npm run lint`');

    expect(source).not.toContain('cat:src/docker-manager.ts');
    expect(source).not.toContain('cat:src/cli.ts');
    expect(source).not.toContain('cat:src/host-iptables.ts');
    expect(source).not.toContain('cat:src/squid-config.ts');
    expect(source).not.toContain('cat:src/domain-patterns.ts');
    expect(source).not.toContain('cat:src/*.test.ts');
    expect(source).not.toContain('cat:tests/integration/*docker*.test.ts');
    expect(source).not.toContain('cat:tests/integration/blocked-domains.test.ts');
    expect(source).not.toContain('ls:src');
    expect(source).not.toContain('ls:tests');
    expect(source).not.toContain('ls:coverage');
    expect(source).not.toContain('### Phase 1: Review Pre-Computed Coverage');
    expect(source).not.toContain('### Phase 2: Identify Security-Critical Gaps');
    expect(source).not.toContain('### Phase 3: Write Tests');
    expect(source).not.toContain('### Phase 4: Validate and Submit');
  });

  it('compiles reduced tool permissions and target injection into lock workflow', () => {
    const lock = fs.readFileSync(lockPath, 'utf-8');

    expect(lock).toContain('COPILOT_MODEL: claude-haiku-4-5');
    expect(lock).toContain('\n  HUSKY: "0"');
    expect(lock).toContain('run: npm run build');
    expect(lock).toContain('run: npm run test:coverage');
    expect(lock).toContain("shell(node:*)");
    expect(lock).toContain("shell(./node_modules/.bin/jest:*)");
    expect(lock).toContain("shell(./node_modules/.bin/eslint:*)");
    expect(lock).toContain("shell(cat:/tmp/gh-aw/agent/source-content.txt)");
    expect(lock).toContain("shell(cat:/tmp/gh-aw/agent/test-content.txt)");
    expect(lock).toContain("shell(cat:/tmp/gh-aw/agent/target-file.txt)");
    expect(lock).toContain("shell(cat:/tmp/gh-aw/agent/coverage-md.txt)");
    expect(lock).toContain("shell(cat:/tmp/gh-aw/agent/low-coverage.txt)");
    expect(lock).toContain('name: Select target file and inject content');
    expect(lock).toContain('run: ./node_modules/.bin/tsx scripts/ci/stage-coverage-target.ts');
    expect(lock).not.toContain('COVERAGE_SUMMARY.md');
    expect(lock).toContain('target-file.txt');
    expect(lock).toContain('target-test-file.txt');
    expect(lock).toContain('source-content.txt');
    expect(lock).toContain('test-content.txt');
    expect(lock).toContain('name: Verify injected context');
    expect(lock).toContain('target-test-file.txt');
    expect(lock).toContain('test-content.txt empty');
    expect(lock).toContain("COPILOT_MODEL: ${{ needs.activation.outputs.model-routing != 'true' && (vars.GH_AW_MODEL_AGENT_COPILOT || vars.GH_AW_DEFAULT_MODEL_COPILOT || 'auto') || '' }}");
    expect(lock).not.toContain('pull_requests');
    expect(lock).not.toContain("shell(cat:src/*.test.ts)");
    expect(lock).not.toContain("shell(npm run lint)");
    expect(lock).not.toContain("shell(npm run test)");
    expect(lock).toMatch(/github\/gh-aw-actions\/setup@[a-f0-9]{40} # v1\.5\.6/);
    expect(lock).not.toContain('github/gh-aw-actions/setup@v0.80.6');
    expect(lock).toContain('ghcr.io/github/github-mcp-server:v2.4.1');

    expect(lock).not.toContain("shell(cat:src/docker-manager.ts)");
    expect(lock).not.toContain("shell(cat:src/cli.ts)");
    expect(lock).not.toContain("shell(cat:src/host-iptables.ts)");
    expect(lock).not.toContain("shell(cat:src/squid-config.ts)");
    expect(lock).not.toContain("shell(cat:src/domain-patterns.ts)");
    expect(lock).not.toContain("shell(cat:tests/integration/*docker*.test.ts)");
    expect(lock).not.toContain("shell(cat:tests/integration/blocked-domains.test.ts)");
    expect(lock).not.toContain('shell(ls:src)');
    expect(lock).not.toContain('shell(ls:tests)');
    expect(lock).not.toContain('shell(ls:coverage)');
  });

  describe('coverage target staging', () => {
    let root: string;
    let output: string;
    const read = (name: string) => fs.readFileSync(path.join(output, `${name}.txt`), 'utf8').trim();
    const stage = (entries: Record<string, number>) => {
      const summary = Object.fromEntries(Object.entries(entries).map(([file, pct]) =>
        [path.join(root, file), { statements: { total: 100, pct } }]));
      fs.writeFileSync(path.join(root, 'coverage/coverage-summary.json'), JSON.stringify(summary));
      stageCoverageTarget(root, output);
    };

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-target-'));
      output = path.join(root, 'agent');
      fs.mkdirSync(path.join(root, 'coverage'));
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src/docker-manager.ts'), "export { start } from './container-lifecycle';");
      fs.writeFileSync(path.join(root, 'src/container-lifecycle.ts'), "export { startContainers } from './container-startup';");
      fs.writeFileSync(path.join(root, 'src/container-startup.ts'), 'export function startContainers() {}');
      fs.writeFileSync(path.join(root, 'src/container-startup.test.ts'), '// startup test');
      fs.writeFileSync(path.join(root, 'src/agent-run.ts'), 'export function runAgentCommand() {}');
      fs.writeFileSync(path.join(root, 'src/container-stop.ts'), 'export function stopContainers() {}');
      fs.writeFileSync(path.join(root, 'src/other.ts'), 'export function other() {}');
    });

    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('prioritizes the startup implementation over an unrelated lower-coverage file and barrel', () => {
      stage({
        'src/docker-manager.ts': 100,
        'src/container-lifecycle.ts': 99,
        'src/container-startup.ts': 79,
        'src/other.ts': 10,
      });
      expect(read('target-file')).toBe('src/container-startup.ts');
      expect(read('target-test-file')).toBe('src/container-startup.test.ts');
      expect(read('source-content')).toBe('export function startContainers() {}');
      expect(read('test-content')).toBe('// startup test');
      expect(JSON.parse(read('coverage-md')).statements.pct).toBe(79);
      expect(read('low-coverage')).toContain('src/container-startup.ts — 79%');
      expect(read('low-coverage')).not.toContain('docker-manager');
    });

    it('prioritizes agent-run and shutdown implementations', () => {
      for (const file of ['src/agent-run.ts', 'src/container-stop.ts']) {
        stage({ [file]: 79, 'src/other.ts': 10 });
        expect(read('target-file')).toBe(file);
      }
    });

    it('falls back to an under-covered implementation, not a barrel or test helper', () => {
      stage({
        'src/docker-manager.ts': 0,
        'src/container-lifecycle.ts': 1,
        'src/fixture.test-utils.ts': 1,
        'src/other.ts': 25,
      });
      expect(read('target-file')).toBe('src/other.ts');
      expect(read('test-content')).toContain('does not exist yet');
    });

    it('signals no work when only re-exports fall below the threshold', () => {
      stage({ 'src/docker-manager.ts': 0, 'src/container-lifecycle.ts': 0, 'src/other.ts': 80 });
      expect(read('target-file')).toBe('NONE');
      expect(read('target-test-file')).toBe('NONE');
    });

    it('stages into a private directory and replaces output symlinks without following them', () => {
      const outside = path.join(root, 'outside.txt');
      fs.writeFileSync(outside, 'preserve');
      fs.mkdirSync(output);
      fs.symlinkSync(outside, path.join(output, 'target-file.txt'));

      stage({ 'src/other.ts': 25 });

      expect(read('target-file')).toBe('src/other.ts');
      expect(fs.readFileSync(outside, 'utf8')).toBe('preserve');
      expect(fs.statSync(output).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(output, 'target-file.txt')).mode & 0o777).toBe(0o600);
    });

    it('rejects a symlinked staging directory', () => {
      const outside = path.join(root, 'outside');
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, output);
      fs.writeFileSync(path.join(root, 'coverage/coverage-summary.json'), JSON.stringify({
        [path.join(root, 'src/other.ts')]: { statements: { total: 100, pct: 25 } },
      }));

      expect(() => stageCoverageTarget(root, output)).toThrow(/output must be a directory/);
      expect(fs.readdirSync(outside)).toEqual([]);
    });

    it('rejects a group- or world-writable staging parent', () => {
      const unsafeParent = path.join(root, 'unsafe');
      fs.mkdirSync(unsafeParent);
      fs.chmodSync(unsafeParent, 0o777);
      fs.writeFileSync(path.join(root, 'coverage/coverage-summary.json'), JSON.stringify({
        [path.join(root, 'src/other.ts')]: { statements: { total: 100, pct: 25 } },
      }));

      expect(() => stageCoverageTarget(root, path.join(unsafeParent, 'agent')))
        .toThrow(/parent must be a private directory/);
    });

    it('rejects missing or invalid coverage instead of signaling no work', () => {
      expect(() => stageCoverageTarget(root, output)).toThrow(/ENOENT/);
      expect(() => stage({})).toThrow(/invalid source coverage/);
      expect(() => stage({ 'src/other.ts': -1 })).toThrow(/invalid source coverage/);
    });
  });
});
