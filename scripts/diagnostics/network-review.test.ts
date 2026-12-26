import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

it('annotates only supplied merge metadata with bounded checkout evidence', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'network-review-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.org');
    git('commit', '--allow-empty', '-qm', 'root');
    const root = git('rev-parse', 'HEAD');
    const unrelated = git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated');
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(cwd, `file\n${i}`), 'test');
    git('add', '.');
    git('commit', '-qm', 'integrated');
    const snapshot = git('rev-parse', 'HEAD');
    const runtimeMergeMetadata = [snapshot, root, unrelated, 'a'.repeat(40), '--help']
      .map((merge_commit_sha, number) => ({ number: number + 1, merge_commit_sha }));
    const file = path.join(cwd, 'candidates.json');
    fs.writeFileSync(file, JSON.stringify({ pending: [{ number: 6 }], runtimeMergeMetadata }));
    fs.writeFileSync(path.join(cwd, 'scan-since.txt'), '2026-01-01T00:00:00Z\n');
    execFileSync(path.resolve(__dirname, '../../node_modules/.bin/tsx'),
      [path.join(__dirname, 'network-review.ts'), cwd], { cwd });
    const result = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(result).toMatchObject({ snapshot, scanSince: '2026-01-01T00:00:00Z', pending: [{ number: 6 }] });
    expect(result.runtimeMergeMetadata).toMatchObject(runtimeMergeMetadata);
    expect(result.runtimeMergeMetadata.map(({ check }: { check: unknown }) => check)).toEqual([
      { validSha: true, ancestor: true, status: 'ready', pathCount: 6,
        samplePaths: ['file 0', 'file 1', 'file 2', 'file 3', 'file 4'] },
      { validSha: true, ancestor: true, status: 'needs-evidence' },
      { validSha: true, ancestor: false, status: 'needs-evidence' },
      { validSha: true, ancestor: false, status: 'needs-evidence' },
      { validSha: false, ancestor: false, status: 'needs-evidence' },
    ]);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
