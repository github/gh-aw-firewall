const { createHash } = require('node:crypto');
const path = require('node:path');

const pageSize = 50;
const maxIssues = 500;

async function loadOpenIssues(graphql, { owner, repo }) {
  const issues = new Map();
  const cursors = new Set();
  let after = null;
  let totalCount;
  for (;;) {
    const result = await graphql(`
      query($owner: String!, $repo: String!, $first: Int!, $after: String) {
        repository(owner: $owner, name: $repo) {
          issues(states: OPEN, orderBy: {field: CREATED_AT, direction: ASC}, first: $first, after: $after) {
            totalCount
            pageInfo { hasNextPage endCursor }
            nodes { number title body }
          }
        }
      }`, { owner, repo, first: pageSize, after });
    const page = result.repository?.issues;
    if (!page || !Number.isInteger(page.totalCount) || page.totalCount < 0 ||
        typeof page.pageInfo?.hasNextPage !== 'boolean' || !Array.isArray(page.nodes)) {
      throw new Error('Open-issue scan returned incomplete pagination data');
    }
    if (page.totalCount > maxIssues) throw new Error(`Open-issue scan exceeds the ${maxIssues}-issue limit`);
    totalCount ??= page.totalCount;
    if (page.totalCount !== totalCount) throw new Error('Open-issue count changed during pagination');
    for (const issue of page.nodes) {
      if (!Number.isSafeInteger(issue?.number) || issue.number < 1 || issues.has(issue.number) ||
          typeof issue.title !== 'string' || typeof issue.body !== 'string') {
        throw new Error('Open-issue scan returned missing or duplicate issue data');
      }
      issues.set(issue.number, [issue.number, issue.title, issue.body]);
    }
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
    if (!page.nodes.length || issues.size >= totalCount || typeof after !== 'string' || !after || cursors.has(after)) {
      throw new Error('Open-issue scan could not advance to the next page');
    }
    cursors.add(after);
  }
  if (issues.size !== totalCount) throw new Error('Open-issue scan did not cover all open issues');
  return [...issues.values()].sort(([a], [b]) => a - b);
}

function snapshotDigest(issues) {
  return createHash('sha256').update(JSON.stringify(issues)).digest('hex');
}

function findOverlaps(issues, candidates) {
  return candidates.map(({ key, files, symbols }) => {
    const fileTerms = [...new Set(files.flatMap(file => [file, path.posix.basename(file)]))];
    if (key.startsWith('extract:') && key.length > 'extract:'.length) {
      fileTerms.push(key.slice('extract:'.length));
    }
    const identifiers = new Set(symbols);
    const overlaps = issues.filter(([, title, body]) => [title, body].some(text =>
      fileTerms.some(term => text.includes(term)) ||
      text.match(/[$\w]+/g)?.some(word => identifiers.has(word)),
    ));
    return { key, issues: overlaps.map(([number]) => number) };
  });
}

module.exports = { findOverlaps, loadOpenIssues, snapshotDigest };
