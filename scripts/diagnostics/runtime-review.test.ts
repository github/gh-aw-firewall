import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

it('prepares bounded first-parent evidence without changing intake or filling missing slots', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-review-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.org');
    git('commit', '--allow-empty', '-qm', 'root');
    const root = git('rev-parse', 'HEAD');
    const unrelated = git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated');
    fs.writeFileSync(path.join(cwd, 'new\nfile'), 'test');
    git('add', '.');
    git('commit', '-qm', 'integrated');
    const snapshot = git('rev-parse', 'HEAD');
    const candidates = Array.from({ length: 23 }, (_, i) => ({ number: i + 1, updated_at: '2026-01-01T00:00:00Z' }));
    const runtimeMergeMetadata = [snapshot, root, unrelated, '--help', snapshot, 'a'.repeat(40)]
      .map((merge_commit_sha, i) => ({ ...candidates[i], merge_commit_sha }));
    runtimeMergeMetadata[4].updated_at = '2025-01-01T00:00:00Z';
    runtimeMergeMetadata.push({ ...candidates[20], merge_commit_sha: snapshot });
    const intake = JSON.stringify({
      reviewQueue: { firstTime: candidates.slice(0, 18), deferred: candidates.slice(18) },
      runtimeMergeMetadata,
    });
    const file = path.join(cwd, 'candidates.json');
    fs.writeFileSync(file, intake);
    execFileSync(path.resolve(__dirname, '../../node_modules/.bin/tsx'),
      [path.join(__dirname, 'runtime-review.ts'), cwd], {
        cwd, env: { ...process.env, DIAGNOSIS_INTAKE_RUNTIME_METADATA_BATCH_LIMIT: '20' },
      });
    expect(fs.readFileSync(file, 'utf8')).toBe(intake);
    expect(JSON.parse(fs.readFileSync(path.join(cwd, 'batch-evidence.json'), 'utf8'))).toMatchObject({
      snapshot,
      reviewQueue: { firstTime: candidates.slice(0, 18), deferred: candidates.slice(18, 20) },
      runtimeMergeMetadata: [
        { number: 1, check: { status: 'ready', changes: [['A', 'new file']], truncated: true } },
        { number: 2, check: { status: 'needs-evidence' } },
        { number: 3, check: { status: 'needs-evidence' } },
        { number: 6, check: { status: 'needs-evidence' } },
      ],
    });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
