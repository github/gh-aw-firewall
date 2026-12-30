import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

it('prepares a bounded network batch without changing the full intake', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'network-review-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.org');
    git('commit', '--allow-empty', '-qm', 'root');
    const root = git('rev-parse', 'HEAD');
    const unrelated = git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated');
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(cwd, `file${i}`), 'test');
    git('add', '.');
    git('commit', '-qm', 'integrated');
    const integrated = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(cwd, 'file\n6'), 'test');
    git('add', '.');
    git('commit', '-qm', 'unsafe path');
    const snapshot = git('rev-parse', 'HEAD');
    const updated_at = '2026-01-02T00:00:00Z';
    const runtimeMergeMetadata = [integrated, root, unrelated, 'a'.repeat(40), '--help', snapshot]
      .map((merge_commit_sha, number) => ({ number: number + 1, updated_at, merge_commit_sha }));
    const pending = Array.from({ length: 60 }, (_, i) => ({ number: i + 1, updated_at }));
    runtimeMergeMetadata.push({ number: 7, updated_at: 'stale', merge_commit_sha: integrated });
    const file = path.join(cwd, 'candidates.json');
    fs.writeFileSync(path.join(cwd, 'scan-since.txt'), '2026-01-01T00:00:00Z\n');
    const run = (count: number) => {
      const reviewQueue = { firstTime: pending.slice(0, count), deferred: pending.slice(count),
        deferredCount: pending.length - count, humanReview: [] };
      const original = JSON.stringify({ pending, reviewQueue, runtimeMergeMetadata });
      fs.writeFileSync(file, original);
      execFileSync(path.resolve(__dirname, '../../node_modules/.bin/tsx'),
        [path.join(__dirname, 'network-review.ts'), cwd], { cwd });
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
      return JSON.parse(fs.readFileSync(path.join(cwd, 'network-batch.json'), 'utf8'));
    };
    const result = run(8);
    expect(result).toMatchObject({ snapshot, scanSince: '2026-01-01T00:00:00Z', pending: 60, deferred: 52 });
    expect(result.entries).toHaveLength(18);
    expect(result.entries.slice(0, 9)).toMatchObject([
      { number: 1, updated_at, merged: true, merge_commit_sha: integrated, ancestor: true, status: 'ready',
        files: ['file0', 'file1', 'file2', 'file3', 'file4', 'file5'] },
      { validSha: true, ancestor: true, status: 'needs-evidence' },
      { validSha: true, ancestor: false, status: 'needs-evidence' },
      { validSha: true, ancestor: false, status: 'needs-evidence' },
      { validSha: false, ancestor: false, status: 'needs-evidence' },
      { ancestor: true, status: 'needs-evidence', files: ['file 6'] },
      { number: 7, merged: null, status: 'needs-evidence' },
      { number: 8, deferred: false, merged: null, status: 'needs-evidence' },
      { number: 9, deferred: true, merged: null, status: 'needs-evidence' },
    ]);
    expect(run(49).entries).toHaveLength(50);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
