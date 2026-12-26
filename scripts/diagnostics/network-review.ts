import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { sanitizeForAgentText } from './intake';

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
      return {
        validSha, ancestor, status: 'ready', pathCount: paths.length,
        samplePaths: paths.slice(0, 5).map(file => sanitizeForAgentText(file, 120)),
      };
    } catch {
      // Missing history, an unavailable first parent or an oversized diff is not an empty change.
    }
  }
  return { validSha, ancestor, status: 'needs-evidence' };
}

if (require.main === module) {
  const dir = process.argv[2];
  const file = path.join(dir, 'candidates.json');
  const intake = JSON.parse(fs.readFileSync(file, 'utf8'));
  const snapshot = git('rev-parse', 'HEAD').trim();
  intake.snapshot = snapshot;
  intake.scanSince = fs.readFileSync(path.join(dir, 'scan-since.txt'), 'utf8').trim();
  // Intake already restricts metadata to the selected batch, excluding publication checks.
  for (const merge of intake.runtimeMergeMetadata) {
    merge.check = checkMerge(merge.merge_commit_sha, snapshot);
  }
  fs.writeFileSync(file, JSON.stringify(intake, null, 2) + '\n');
}
