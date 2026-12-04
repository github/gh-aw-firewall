'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const reportFile = 'shared/model-information/maintenance-report.json';
const rawImport = 'containers/api-proxy/models.dev.catalog.json';
const metadataFile = 'shared/model-information/imported/legacy-models-dev.metadata.json';
const snapshotFile = 'shared/model-information/imported/legacy-models-dev.snapshot.v1.json';
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
});
const hasGitObject = (cwd, object) => {
  try {
    execFileSync('git', ['cat-file', '-e', object], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const canonical = file => /^shared\/model-information\/sources\/[a-z-]+\.json$/.test(file) ||
  [rawImport, metadataFile].includes(file);

function trustedRestoredPaths(cwd, reviewBase, candidates) {
  const paths = git(cwd, 'ls-tree', '-r', '--name-only', reviewBase, '--', '.github', '.agents', 'AGENTS.md')
    .trim().split('\n').filter(Boolean);
  const candidateSet = candidates ? new Set(candidates) : null;
  return new Set(paths.filter(file => {
    if (candidateSet && !candidateSet.has(file)) return false;
    const target = path.join(cwd, file);
    return hasGitObject(cwd, `${reviewBase}:${file}`) && fs.existsSync(target) &&
      hash(fs.readFileSync(target)) === hash(Buffer.from(git(cwd, 'show', `${reviewBase}:${file}`)));
  }));
}

module.exports = {
  root, reportFile, rawImport, metadataFile, snapshotFile,
  hash, json, read, git, hasGitObject, canonical, trustedRestoredPaths,
};
