import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { ReviewQueue, sanitizeForAgentText } from './intake';

function git(...args: string[]): string {
  return execFileSync('git', ['--no-lazy-fetch', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function checkMerge(sha: string, snapshot: string) {
  try {
    git('merge-base', '--is-ancestor', sha, snapshot);
    const fields = git('diff-tree', '-r', '--no-commit-id', '--no-ext-diff', '--no-textconv',
      '--no-renames', '--name-status', '-z', `${sha}^1`, sha, '--').split('\0');
    const changes = [];
    let truncated = false;
    for (let i = 0; i < fields.length - 1; i += 2) {
      if (changes.length === 40) {
        truncated = true;
        break;
      }
      const file = sanitizeForAgentText(fields[i + 1], 200);
      if (file !== fields[i + 1]) truncated = true;
      changes.push([fields[i], file]);
    }
    return { status: 'ready', changes, truncated };
  } catch {
    // Missing history, non-ancestors and oversized diffs are never empty deltas.
    return { status: 'needs-evidence' };
  }
}

const dir = process.argv[2];
const limit = Number(process.env.DIAGNOSIS_INTAKE_RUNTIME_METADATA_BATCH_LIMIT);
if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('Invalid runtime batch limit');
const intake: {
  reviewQueue: ReviewQueue;
  runtimeMergeMetadata: Array<{ number: number; updated_at: string; merge_commit_sha: string }>;
} = JSON.parse(fs.readFileSync(path.join(dir, 'candidates.json'), 'utf8'));
const snapshot = git('rev-parse', 'HEAD').trim();
// Count publication-only slots even though intake omits their merge metadata.
const firstTime = intake.reviewQueue.firstTime.slice(0, limit);
const deferred = intake.reviewQueue.deferred.slice(0, Math.min(10, limit - firstTime.length));
const runtimeMergeMetadata = [...firstTime, ...deferred].flatMap(candidate => {
  const merge = intake.runtimeMergeMetadata.find(entry =>
    entry.number === candidate.number && entry.updated_at === candidate.updated_at);
  if (!merge || !Number.isSafeInteger(merge.number) || merge.number < 1 ||
      typeof merge.merge_commit_sha !== 'string' || !/^[0-9a-f]{40}$/.test(merge.merge_commit_sha)) return [];
  return [{ ...merge, check: checkMerge(merge.merge_commit_sha, snapshot) }];
});
fs.writeFileSync(path.join(dir, 'batch-evidence.json'), JSON.stringify({
  snapshot, reviewQueue: { firstTime, deferred }, runtimeMergeMetadata,
}) + '\n');
