import * as fs from 'fs';
import { Candidate, readReceipts, Receipt } from './intake';

interface AuthReview {
  repository: string;
  reviewQueue: { firstTime: Candidate[]; deferred: Candidate[] };
  runtimeMergeMetadata: Array<{ number: number; updated_at: string; merge_commit_sha: string }>;
}

const proxy = 'https://localhost:18443/api/v3';
const repository = 'github/gh-aw-firewall';
const bodyLimit = 16000;

export async function prefetchAuthBodies(review: AuthReview, receipts: Receipt[] = []) {
  // Actions can overwrite the step's GITHUB_API_URL with github.api_url before launching the script.
  // Check the compiler's proxy CA in that case; fetch always targets the pinned loopback URL.
  const runnerApiUrl = process.env.GITHUB_ACTIONS === 'true' &&
    process.env.GITHUB_REPOSITORY === repository &&
    process.env.GITHUB_API_URL === 'https://api.github.com' &&
    process.env.NODE_EXTRA_CA_CERTS === '/tmp/gh-aw/proxy-logs/proxy-tls/ca.crt';
  if ((process.env.GITHUB_API_URL !== proxy && !runnerApiUrl) || !process.env.GH_TOKEN || review.repository !== repository) {
    throw new Error('Auth review requires the compiler-provided DIFC proxy and repository');
  }
  const rows = [];
  let blocked = 0;
  const blockedUsers = (process.env.GH_AW_GITHUB_BLOCKED_USERS ?? '')
    .split(/[,\n]/).map(user => user.trim().toLowerCase()).filter(Boolean);
  const { firstTime, deferred } = review.reviewQueue;
  for (const { number, updated_at } of [...firstTime, ...deferred].slice(0, 10)) {
    if (receipts.some(r => r.number === number && r.updatedAt === updated_at &&
      r.disposition === 'publication-pending')) continue;
    const metadata = review.runtimeMergeMetadata.find(
      m => m.number === number && m.updated_at === updated_at,
    );
    if (!metadata || !Number.isSafeInteger(number) || number <= 0) {
      rows.push({ number, status: 'metadata-unavailable' });
      continue;
    }
    try {
      const response = await fetch(`${proxy}/repos/${repository}/pulls/${number}`, {
        headers: { Authorization: ['Bearer', process.env.GH_TOKEN].join(' ') },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      const pr = await response.json() as Record<string, unknown> | null;
      const filtered = (response.status === 403 && pr?.error === 'difc_forbidden') ||
        (response.status === 200 && pr !== null && typeof pr === 'object' &&
          Object.keys(pr).length === 0);
      if (filtered) {
        rows.push({ number, status: 'blocked' });
        if (++blocked === 3) break;
        continue;
      }
      if (response.status === 200) {
        const user = pr?.user as { login?: unknown } | null | undefined;
        if (blockedUsers.length && (typeof user?.login !== 'string' || !user.login.trim() ||
          blockedUsers.includes(user.login.toLowerCase()))) {
          rows.push({ number, status: 'blocked' });
          if (++blocked === 3) break;
          continue;
        }
        if (pr?.number === number && (typeof pr.body === 'string' || pr.body === null)) {
          if (pr.updated_at !== updated_at || pr.merge_commit_sha !== metadata.merge_commit_sha) {
            rows.push({ number, status: 'stale' });
          } else {
            const body = pr.body ?? '';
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
    rows.push({ number, status: 'unavailable' });
  }
  return { blocked, rows };
}

export function writeAuthBodies(file: string, result: Awaited<ReturnType<typeof prefetchAuthBodies>>): void {
  fs.writeFileSync(file, JSON.stringify(result), { flag: 'wx', mode: 0o600 });
}

if (require.main === module) {
  const dir = '/tmp/gh-aw/agent';
  const receiptsPath = '/tmp/gh-aw/cache-memory/diagnosis/receipts.json';
  const receipts = fs.existsSync(receiptsPath) ? readReceipts(receiptsPath) : [];
  prefetchAuthBodies(JSON.parse(fs.readFileSync(`${dir}/auth-review.json`, 'utf8')), receipts)
    .then(result => writeAuthBodies(`${dir}/auth-bodies.json`, result));
}
