import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { IntakeCollection, readReceipts, sanitizeForAgentText, selectRuntimeMetadataCandidates } from './intake';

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

function prepare(dir: string) {
  const intake: IntakeCollection & {
    runtimeMergeMetadata: Array<{ number: number; updated_at: string; merge_commit_sha: string }>;
  } = JSON.parse(fs.readFileSync(path.join(dir, 'candidates.json'), 'utf8'));
  const snapshot = git('rev-parse', 'HEAD').trim();
  const { repository, since, updatedSince, historyBefore, historyFloor, reviewQueue } = intake;
  const first = reviewQueue.firstTime.slice(0, 50);
  const deferred = reviewQueue.deferred.slice(0, Math.min(10, 50 - first.length));
  const receipts = path.resolve(dir, '../cache-memory/diagnosis/receipts.json');
  const review = new Set(selectRuntimeMetadataCandidates(reviewQueue,
    fs.existsSync(receipts) ? readReceipts(receipts) : [], 50));
  const entries = [...first, ...deferred].map((candidate, i) => {
    const { number, updated_at } = candidate;
    const entry = { number, updated_at, deferred: i >= first.length };
    if (!review.has(candidate)) return { ...entry, status: 'publication-only' };
    // Intake checks merged_at, repository and main, and omits publication-only slots.
    const matches = intake.runtimeMergeMetadata.filter(merge => merge.number === number);
    if (!Number.isSafeInteger(number) || number < 1 || matches.length !== 1 ||
        matches[0].updated_at !== updated_at) {
      return { ...entry, merged: null, status: 'needs-evidence' };
    }
    const { merge_commit_sha } = matches[0];
    return { ...entry, merged: true, merge_commit_sha, ...checkMerge(merge_commit_sha, snapshot) };
  });
  return {
    repository, snapshot, since, updatedSince, historyBefore, historyFloor,
    scanSince: fs.readFileSync(path.join(dir, 'scan-since.txt'), 'utf8').trim(),
    pending: intake.pending.length, firstTime: reviewQueue.firstTime.length,
    deferred: reviewQueue.deferredCount, humanReview: reviewQueue.humanReview.length, entries,
  };
}

interface Entry {
  number: number;
  updated_at: string;
  deferred: boolean;
  status: string;
  merge_commit_sha?: string;
  files?: string[];
}

interface GatewayPR {
  number: number;
  updated_at: string;
  merge_commit_sha: string;
  merged_at: string;
  merged?: boolean;
  state: string;
  base: { ref: string; repo: { full_name: string } };
  body: string;
  filtered?: boolean;
  truncated?: boolean;
  isError?: boolean;
  error?: unknown;
}

function readPullRequest(pullNumber: number): unknown {
  const result = spawnSync('github', ['pull_request_read', JSON.stringify({
    method: 'get', owner: 'github', repo: 'gh-aw-firewall', pullNumber,
  })], { encoding: 'utf8', timeout: 30000 });
  // A filter warning can accompany a successful exit and partial data.
  if (result.status !== 0 || result.stderr) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

// The guarded github CLI is mounted only after the checkout pre-step.
export function classify(entries: Entry[], read = readPullRequest) {
  let stopped = false;
  const seen = new Set<number>();
  return entries.map(entry => {
    const { number, updated_at, deferred } = entry;
    const row = { number, updated_at, deferred };
    if (entry.status === 'publication-only') return { ...row, verdict: entry.status };
    if (stopped || seen.has(number)) return { ...row, verdict: 'not-attempted' };
    if (entry.status !== 'ready' || !entry.merge_commit_sha || !Number.isSafeInteger(number) || number < 1) {
      return { ...row, verdict: 'needs-evidence' };
    }
    seen.add(number);
    const attempt = deferred ? { deferredAttemptedAt: new Date().toISOString() } : {};
    const response = read(number);
    const pr: Partial<GatewayPR> | null = Array.isArray(response)
      ? (response.length === 1 ? response[0] : null) : response as Partial<GatewayPR> | null;
    if (!pr || !Number.isSafeInteger(pr.number) || !pr.updated_at || !pr.merge_commit_sha ||
        !pr.base?.repo?.full_name || !pr.base.ref || typeof pr.body !== 'string' || !pr.body.trim() ||
        pr.filtered || pr.truncated || pr.isError || pr.error) {
      stopped = true;
      return { ...row, ...attempt, verdict: 'needs-evidence', stopped };
    }
    if (pr.number !== number || pr.updated_at !== updated_at || pr.merge_commit_sha !== entry.merge_commit_sha ||
        typeof pr.merged_at !== 'string' || !pr.merged_at || pr.merged === false || pr.state !== 'closed' ||
        pr.base.ref !== 'main' || pr.base.repo.full_name !== 'github/gh-aw-firewall') {
      return { ...row, ...attempt, verdict: 'needs-evidence' };
    }
    return { ...row, ...attempt, verdict: 'verified', merge_commit_sha: entry.merge_commit_sha,
      files: entry.files, body: pr.body };
  });
}

if (require.main === module) {
  const dir = process.argv[2];
  const file = path.join(dir, 'network-batch.json');
  if (process.argv[3] === '--gateway') {
    const { entries, ...metadata }: ReturnType<typeof prepare> = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (metadata.repository !== 'github/gh-aw-firewall' || metadata.snapshot !== git('rev-parse', 'HEAD').trim() ||
        metadata.snapshot !== git('rev-parse', 'origin/main').trim()) throw new Error('Unexpected network snapshot');
    const run = path.join(dir, 'run');
    fs.mkdirSync(run, { recursive: true });
    const output = path.join(run, 'prs.jsonl');
    fs.writeFileSync(output, JSON.stringify(metadata) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify(metadata));
    for (const row of classify(entries)) {
      fs.appendFileSync(output, JSON.stringify(row) + '\n');
      console.log(JSON.stringify({ ...row, body: undefined, files: undefined }));
    }
  } else {
    fs.writeFileSync(file, JSON.stringify(prepare(dir)) + '\n');
  }
}
