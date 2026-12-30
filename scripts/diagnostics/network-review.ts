import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { IntakeCollection, sanitizeForAgentText } from './intake';

function git(...args: string[]): string {
  return execFileSync('git', ['--no-lazy-fetch', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
}

export function checkMerge(sha: string, snapshot: string) {
  const validSha = typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha);
  let ancestor = false;
  if (validSha) {
    try {
      git('merge-base', '--is-ancestor', sha, snapshot);
      ancestor = true;
      const paths = git('diff', '--no-ext-diff', '--no-textconv', '--no-renames',
        '--name-only', '-z', `${sha}^1`, sha, '--').split('\0').slice(0, -1);
      const files = paths.map(file => sanitizeForAgentText(file, 500));
      const complete = files.every((file, i) => file === paths[i] && !file.includes('\uFFFD'));
      return { validSha, ancestor, status: complete ? 'ready' : 'needs-evidence', files };
    } catch {
      // Missing history, an unavailable first parent or an oversized diff is not an empty change.
    }
  }
  return { validSha, ancestor, status: 'needs-evidence' };
}

if (require.main === module) {
  const dir = process.argv[2];
  const intake: IntakeCollection & {
    runtimeMergeMetadata: Array<{ number: number; updated_at: string; merge_commit_sha: string }>;
  } = JSON.parse(fs.readFileSync(path.join(dir, 'candidates.json'), 'utf8'));
  const snapshot = git('rev-parse', 'HEAD').trim();
  const { repository, since, updatedSince, historyBefore, historyFloor, reviewQueue } = intake;
  const first = reviewQueue.firstTime.slice(0, 50);
  const deferred = reviewQueue.deferred.slice(0, Math.min(10, 50 - first.length));
  const entries = [...first, ...deferred].map((candidate, i) => {
    const { number, updated_at } = candidate;
    const entry = { number, updated_at, deferred: i >= first.length };
    // Intake checks merged_at, repository and main, and omits publication-only slots.
    const matches = intake.runtimeMergeMetadata.filter(merge => merge.number === number);
    if (!Number.isSafeInteger(number) || number < 1 || matches.length !== 1 ||
        matches[0].updated_at !== updated_at) {
      return { ...entry, merged: null, status: 'needs-evidence' };
    }
    const { merge_commit_sha } = matches[0];
    return { ...entry, merged: true, merge_commit_sha, ...checkMerge(merge_commit_sha, snapshot) };
  });
  fs.writeFileSync(path.join(dir, 'network-batch.json'), JSON.stringify({
    repository, snapshot, since, updatedSince, historyBefore, historyFloor,
    scanSince: fs.readFileSync(path.join(dir, 'scan-since.txt'), 'utf8').trim(),
    pending: intake.pending.length, firstTime: reviewQueue.firstTime.length,
    deferred: reviewQueue.deferredCount, humanReview: reviewQueue.humanReview.length, entries,
  }) + '\n');
}
