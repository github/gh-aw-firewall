const { createHash } = require('node:crypto');
const path = require('node:path');

const pageSize = 50;
const maxIssues = 500;
const maxPullRequests = 500;
const maxPullRequestFiles = 3000;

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
    const overlaps = issues.filter(([, title, body, ...files]) =>
      [title, body, ...files].some(text => fileTerms.some(term => text.includes(term))) ||
      [title, body].some(text => text.match(/[$\w]+/g)?.some(word => identifiers.has(word))),
    );
    return { key, issues: overlaps.map(([number]) => number) };
  });
}

async function scanPullRequests(graphql, listFiles, { owner, repo }, candidates) {
  const prefix = '[weekly-architecture]';
  const portfolio = `repo:${owner}/${repo} is:pr in:title "${prefix}"`;
  const { active, history } = await graphql(`
    query($active: String!, $history: String!) {
      active: search(type: ISSUE, query: $active, first: 100) {
        issueCount nodes { ... on PullRequest { number title } }
      }
      history: search(type: ISSUE, query: $history, first: 100) {
        issueCount nodes { ... on PullRequest { number title body merged } }
      }
    }`, {
    active: `${portfolio} is:open author:app/copilot-swe-agent`,
    history: `${portfolio} is:closed sort:updated-desc`,
  });

  function checked(page, count) {
    if (!Array.isArray(page?.nodes) || page.nodes.length !== count ||
        new Set(page.nodes.map(pr => pr?.number)).size !== count ||
        page.nodes.some(pr => !Number.isSafeInteger(pr?.number) || pr.number < 1 || typeof pr.title !== 'string')) {
      throw new Error('Incomplete or invalid PR overlap scan');
    }
    return page.nodes;
  }
  const open = [];
  const seen = new Set();
  const cursors = new Set();
  let after = null;
  let totalCount;
  for (;;) {
    const result = await graphql(`
      query($owner: String!, $repo: String!, $after: String) {
        repository(owner: $owner, name: $repo) {
          pullRequests(states: OPEN, first: 100, after: $after) {
            totalCount pageInfo { hasNextPage endCursor }
            nodes { number title body changedFiles }
          }
        }
      }`, { owner, repo, after });
    const page = result.repository?.pullRequests;
    if (!Number.isInteger(page?.totalCount) || page.totalCount < 0 ||
        page.totalCount > maxPullRequests || !Array.isArray(page.nodes) ||
        typeof page.pageInfo?.hasNextPage !== 'boolean') {
      throw new Error('Incomplete or oversized open PR scan');
    }
    totalCount ??= page.totalCount;
    if (page.totalCount !== totalCount) throw new Error('Open PR count changed during pagination');
    for (const pr of page.nodes) {
      if (!Number.isSafeInteger(pr?.number) || pr.number < 1 || seen.has(pr.number) ||
          typeof pr.title !== 'string' || typeof pr.body !== 'string' ||
          !Number.isInteger(pr.changedFiles) || pr.changedFiles < 0 || pr.changedFiles > maxPullRequestFiles) {
        throw new Error('Incomplete or invalid open PR data');
      }
      seen.add(pr.number);
      open.push(pr);
    }
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
    if (!page.nodes.length || open.length >= totalCount || typeof after !== 'string' || !after || cursors.has(after)) {
      throw new Error('Open PR scan could not advance to the next page');
    }
    cursors.add(after);
  }
  if (open.length !== totalCount) throw new Error('Incomplete open PR scan');
  const hasPrefix = pr => pr.title.startsWith(prefix);
  const portfolioNumbers = checked(active, active.issueCount).filter(hasPrefix).map(pr => pr.number);
  const closed = checked(history, Math.min(history.issueCount, 100)).filter(hasPrefix).slice(0, 20);
  if ((history.issueCount > 100 && closed.length < 20) || closed.some(pr => typeof pr.merged !== 'boolean')) {
    throw new Error('Incomplete portfolio PR history');
  }
  function record(pr) {
    if (typeof pr.body !== 'string') throw new Error('Missing PR body');
    return [pr.number, pr.title, pr.body];
  }
  const records = [];
  for (const pr of open) {
    const paths = [];
    const filenames = new Set();
    for (let page = 1; filenames.size < pr.changedFiles; page++) {
      const response = await listFiles({ owner, repo, pull_number: pr.number, per_page: 100, page });
      if (!Array.isArray(response.data) || !response.data.length || response.data.length > 100) {
        throw new Error('Incomplete open PR file list');
      }
      for (const file of response.data) {
        if (typeof file?.filename !== 'string' || !file.filename || filenames.has(file.filename) ||
            (file.previous_filename != null && typeof file.previous_filename !== 'string') ||
            (file.status === 'renamed' && (typeof file.previous_filename !== 'string' || !file.previous_filename))) {
          throw new Error('Incomplete or invalid open PR file list');
        }
        filenames.add(file.filename);
        paths.push(file.filename);
        if (file.previous_filename) paths.push(file.previous_filename);
      }
      if (filenames.size > pr.changedFiles || (response.data.length < 100 && filenames.size < pr.changedFiles)) {
        throw new Error('Incomplete open PR file list');
      }
      if (filenames.size === pr.changedFiles) break;
    }
    records.push([...record(pr), ...paths]);
  }
  const openNumbers = new Set(open.map(pr => pr.number));
  if (closed.some(pr => openNumbers.has(pr.number))) throw new Error('PR state changed during scan');
  const openSnapshot = records
    .map(([number, title, body, ...paths]) => [number, title, body, ...paths.sort()])
    .sort(([a], [b]) => a - b);
  return {
    portfolioNumbers,
    history: closed.map(({ number, merged }) => ({ number, merged })),
    openSnapshotDigest: snapshotDigest(openSnapshot),
    overlaps: findOverlaps(records.concat(closed.map(record)), candidates).map(({ key, issues }) => ({
      key, open: issues.filter(n => openNumbers.has(n)), closed: issues.filter(n => !openNumbers.has(n)),
    })),
  };
}

module.exports = { findOverlaps, loadOpenIssues, scanPullRequests, snapshotDigest };
