import * as fs from 'fs';
import { Candidate, sanitizeForAgentText } from './intake';

interface AuthReview {
  repository: string;
  reviewQueue: { firstTime: Candidate[]; deferred: Candidate[] };
  runtimeMergeMetadata: Array<{ number: number; updated_at: string; merge_commit_sha: string }>;
}

const proxy = 'https://localhost:18443/api/v3';
const repository = 'github/gh-aw-firewall';
const bodyLimit = 16000;

export async function prefetchAuthBodies(review: AuthReview) {
  if (process.env.GITHUB_API_URL !== proxy || !process.env.GH_TOKEN || review.repository !== repository) {
    throw new Error('Auth review requires the compiler-provided DIFC proxy and repository');
  }
  const rows = [];
  let blocked = 0;
  const { firstTime, deferred } = review.reviewQueue;
  for (const { number, updated_at } of [...firstTime, ...deferred].slice(0, 10)) {
    // Intake excludes publication-only checks from the validated merge metadata.
    const metadata = review.runtimeMergeMetadata.find(
      m => m.number === number && m.updated_at === updated_at,
    );
    if (!metadata || !Number.isSafeInteger(number) || number <= 0) continue;
    try {
      const response = await fetch(`${proxy}/repos/${repository}/pulls/${number}`, {
        headers: { Authorization: ['Bearer', process.env.GH_TOKEN].join(' ') },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (response.status === 200) {
        const pr = await response.json() as Record<string, unknown> | null;
        if (pr?.number === number && typeof pr.body === 'string' && pr.body.trim() &&
            !/\[filtered\]|pull-request-content/i.test(JSON.stringify(pr))) {
          if (pr.updated_at !== updated_at || pr.merge_commit_sha !== metadata.merge_commit_sha) {
            rows.push({ number, status: 'stale' });
          } else {
            const body = sanitizeForAgentText(pr.body, bodyLimit + 1);
            rows.push(body.length > bodyLimit
              ? { number, status: 'oversized' }
              : { number, updated_at, status: 'ready', body });
          }
          continue;
        }
      }
    } catch {
      // Never log response content or retry through another transport.
    }
    rows.push({ number, status: 'blocked' });
    if (++blocked === 3) break;
  }
  return { blocked, rows };
}

if (require.main === module) {
  const dir = '/tmp/gh-aw/agent';
  prefetchAuthBodies(JSON.parse(fs.readFileSync(`${dir}/auth-review.json`, 'utf8')))
    .then(result => fs.writeFileSync(`${dir}/auth-bodies.json`, JSON.stringify(result)));
}
