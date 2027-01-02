import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { classify } from './network-review';

describe('network gateway review', () => {
  const entry = { number: 1, updated_at: '2026-01-02T00:00:00Z', deferred: true,
    status: 'ready', merge_commit_sha: 'a'.repeat(40), files: ['example.ts'] };
  const pr = { number: 1, updated_at: entry.updated_at, merge_commit_sha: entry.merge_commit_sha,
    merged_at: entry.updated_at, state: 'closed', body: 'evidence',
    base: { ref: 'main', repo: { full_name: 'github/gh-aw-firewall' } } };

  it('normalizes singleton responses and reads each eligible PR once', () => {
    for (const response of [pr, [pr]]) {
      const read = jest.fn(() => response);
      expect(classify([{ ...entry, number: 2, status: 'publication-only' },
        { ...entry, number: 3, status: 'needs-evidence' }, entry, entry], read)).toEqual([
        expect.objectContaining({ verdict: 'publication-only' }),
        expect.not.objectContaining({ deferredAttemptedAt: expect.anything() }),
        expect.objectContaining({ verdict: 'verified', deferredAttemptedAt: expect.any(String), files: entry.files }),
        expect.objectContaining({ verdict: 'not-attempted' }),
      ]);
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(1);
    }
  });

  it.each([{ number: 2 }, { updated_at: 'stale' }, { merge_commit_sha: 'b'.repeat(40) },
    { merged_at: null }, { merged: false }, { state: 'open' },
    { base: { ...pr.base, ref: 'other' } }, { base: { ref: 'main', repo: { full_name: 'other/repo' } } },
  ])('rejects inconsistent metadata %j', patch => {
    expect(classify([entry], () => ({ ...pr, ...patch }))[0].verdict).toBe('needs-evidence');
  });

  it('stops after denied, malformed or partially filtered reads', () => {
    for (const response of [null, [], [pr, pr], {}, { ...pr, body: '' }, { ...pr, filtered: true },
      { ...pr, truncated: true }]) {
      const read = jest.fn(() => response);
      const rows = classify([entry, { ...entry, number: 2 }], read);
      expect(read).toHaveBeenCalledTimes(1);
      expect(rows[0]).toMatchObject({ verdict: 'needs-evidence', stopped: true, deferredAttemptedAt: expect.any(String) });
      expect(rows[1]).toMatchObject({ verdict: 'not-attempted' });
      expect(rows[1]).not.toHaveProperty('deferredAttemptedAt');
    }
  });
});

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
      const original = JSON.stringify({ repository: 'github/gh-aw-firewall', pending, reviewQueue, runtimeMergeMetadata,
        since: updated_at, updatedSince: updated_at, historyBefore: updated_at, historyFloor: updated_at });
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
    pending.length = 0;
    run(0);
    const gateway = () => execFileSync(path.resolve(__dirname, '../../node_modules/.bin/tsx'),
      [path.join(__dirname, 'network-review.ts'), cwd, '--gateway'], { cwd, stdio: 'pipe' });
    git('update-ref', 'refs/remotes/origin/main', integrated);
    expect(gateway).toThrow('Unexpected network snapshot');
    git('update-ref', 'refs/remotes/origin/main', snapshot);
    gateway();
    const rows = fs.readFileSync(path.join(cwd, 'run/prs.jsonl'), 'utf8').trim().split('\n');
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0])).toEqual({ repository: 'github/gh-aw-firewall', snapshot,
      since: updated_at, updatedSince: updated_at, historyBefore: updated_at, historyFloor: updated_at,
      scanSince: '2026-01-01T00:00:00Z', pending: 0, firstTime: 0, deferred: 0, humanReview: 0 });
    expect(gateway).toThrow('EEXIST');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
