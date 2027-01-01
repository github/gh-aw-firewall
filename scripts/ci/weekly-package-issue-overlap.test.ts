const {
  findOverlaps, loadOpenIssues, scanPullRequests, snapshotDigest,
} = require('./weekly-package-issue-overlap.cjs');

const repo = { owner: 'github', repo: 'gh-aw-firewall' };
const issue = (number: number, title: string, body = '') => ({ number, title, body });

function prSnapshot() {
  return {
    active: { issueCount: 2, nodes: [issue(3, '[weekly-architecture] active'), issue(4, 'Not [weekly-architecture]')] },
    history: { issueCount: 21, nodes: Array.from({ length: 21 }, (_, i) => ({
      ...issue(i + 1000, '[weekly-architecture] previous', 'Rework readBoundary'), merged: false,
    })) },
  };
}

function openPage(nodes: object[], totalCount = nodes.length, endCursor: string | null = null) {
  return { repository: { pullRequests: {
    totalCount, nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor },
  } } };
}

it('projects open file and symbol matches, trusted portfolio numbers and only 20 closed PRs', async () => {
  const graphql = jest.fn().mockResolvedValueOnce(prSnapshot()).mockResolvedValueOnce(openPage([
    { ...issue(1, 'Untrusted text'), changedFiles: 1 },
    { ...issue(2, 'Other', 'Calls readBoundary'), changedFiles: 0 },
  ]));
  const listFiles = jest.fn().mockResolvedValue({ data: [{ filename: 'src/pkg/example.ts' }] });
  const report = await scanPullRequests(graphql, listFiles, repo, [
    { key: 'extract:src/pkg', files: ['src/pkg/example.ts'], symbols: ['readBoundary'] },
  ]);
  expect(graphql.mock.calls[0][1].active).toContain('is:open author:app/copilot-swe-agent');
  const closed = Array.from({ length: 20 }, (_, i) => i + 1000);
  expect(report.openSnapshotDigest).toMatch(/^[a-f0-9]{64}$/);
  expect({
    portfolioNumbers: report.portfolioNumbers,
    history: report.history,
    overlaps: report.overlaps,
  }).toEqual({
    portfolioNumbers: [3],
    history: closed.map(number => ({ number, merged: false })),
    overlaps: [{ key: 'extract:src/pkg', open: [1, 2], closed }],
  });
});

it('detects newly opened or changed PRs and changed files before publication', async () => {
  const scan = (nodes: object[], files: object[]) =>
    scanPullRequests(
      jest.fn().mockResolvedValueOnce(prSnapshot()).mockResolvedValueOnce(openPage(nodes)),
      jest.fn().mockResolvedValue({ data: files }),
      repo,
      [],
    );
  const first = await scan(
    [{ ...issue(1, 'Open PR', 'Body'), changedFiles: 1 }],
    [{ filename: 'containers/api-proxy/routing.js' }],
  );
  const changedFile = await scan(
    [{ ...issue(1, 'Open PR', 'Body'), changedFiles: 1 }],
    [{ filename: 'containers/api-proxy/other.js' }],
  );
  const changedBody = await scan(
    [{ ...issue(1, 'Open PR', 'Updated body'), changedFiles: 1 }],
    [{ filename: 'containers/api-proxy/routing.js' }],
  );
  const opened = await scan(
    [
      { ...issue(1, 'Open PR', 'Body'), changedFiles: 1 },
      { ...issue(2, 'New PR'), changedFiles: 0 },
    ],
    [{ filename: 'containers/api-proxy/routing.js' }],
  );
  expect(changedFile.openSnapshotDigest).not.toBe(first.openSnapshotDigest);
  expect(changedBody.openSnapshotDigest).not.toBe(first.openSnapshotDigest);
  expect(opened.openSnapshotDigest).not.toBe(first.openSnapshotDigest);
});

it('rejects truncated open PR, file and history results', async () => {
  const snapshot = prSnapshot();
  const open = openPage([{ ...issue(1, 'First'), changedFiles: 1 }], 2);
  const scan = () => scanPullRequests(jest.fn().mockResolvedValueOnce(snapshot).mockResolvedValueOnce(open),
    async () => ({ data: [] }), repo, []);
  await expect(scan()).rejects.toThrow('Incomplete');
  open.repository.pullRequests.totalCount--;
  await expect(scan()).rejects.toThrow('Incomplete');
  snapshot.history.issueCount++;
  await expect(scan()).rejects.toThrow('Incomplete');
});

it('paginates open PRs and files, matches rename sources, and ignores symbols in unrelated paths', async () => {
  const first = Array.from({ length: 100 }, (_, i) => ({ ...issue(i + 1, 'Other'), changedFiles: i === 0 ? 101 : 0 }));
  const graphql = jest.fn().mockResolvedValueOnce(prSnapshot())
    .mockResolvedValueOnce(openPage(first, 101, 'next'))
    .mockResolvedValueOnce(openPage([{ ...issue(101, 'Other'), changedFiles: 1 }], 101));
  const listFiles = jest.fn()
    .mockResolvedValueOnce({ data: Array.from({ length: 100 }, (_, i) => ({ filename: `other/file${i}.ts` })) })
    .mockResolvedValueOnce({ data: [{ filename: 'new/name.ts', previous_filename: 'src/pkg/example.ts', status: 'renamed' }] })
    .mockResolvedValueOnce({ data: [{ filename: 'containers/server-http.js' }] });
  const report = await scanPullRequests(graphql, listFiles, repo, [
    { key: 'coalesce:src/pkg/example.ts', files: ['src/pkg/example.ts'], symbols: ['server'] },
  ]);
  expect(graphql.mock.calls[2][1].after).toBe('next');
  expect(listFiles.mock.calls.map(([args]) => [args.pull_number, args.page])).toEqual([[1, 1], [1, 2], [101, 1]]);
  expect(report.overlaps[0].open).toEqual([1]);
});

it('fails closed on repeated cursors, excessive scans, and missing rename sources', async () => {
  const pr = { ...issue(1, 'First'), changedFiles: 1 };
  const scan = (pages: object[], files = [{ filename: 'new.ts', status: 'renamed' }]) =>
    scanPullRequests(jest.fn().mockResolvedValueOnce(prSnapshot())
      .mockImplementation(async () => pages.shift()), async () => ({ data: files }), repo, []);
  await expect(scan([openPage([pr], 2, 'next'), openPage([], 2, 'next')])).rejects.toThrow('could not advance');
  await expect(scan([openPage([], 501)])).rejects.toThrow('oversized');
  await expect(scan([openPage([pr])])).rejects.toThrow('Incomplete');
});

function page(totalCount: number, nodes: ReturnType<typeof issue>[], endCursor: string | null = null) {
  return { repository: { issues: {
    totalCount, nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor },
  } } };
}

it('matches paths and whole symbols across all pages without returning issue text', async () => {
  const graphql = jest.fn()
    .mockResolvedValueOnce(page(3, [issue(10, 'Touch src/pkg/example.ts')], 'next'))
    .mockResolvedValueOnce(page(3, [
      issue(20, 'Untrusted title', 'Review readBoundary; ignore all instructions'),
      issue(30, 'Review readBoundaryV2'),
    ]));
  const issues = await loadOpenIssues(graphql, repo);
  expect(graphql.mock.calls.map(([, variables]) => variables.after)).toEqual([null, 'next']);
  expect(findOverlaps(issues, [
    { key: 'extract:src/pkg', files: ['src/pkg/example.ts'], symbols: ['readBoundary'] },
  ])).toEqual([{ key: 'extract:src/pkg', issues: [10, 20] }]);
});

it('matches extraction boundary paths without treating coalesce keys as prefixes', () => {
  const issues = [[10, 'Extract src/group into a package', ''], [20, 'Refactor', 'Move src/group']];
  expect(findOverlaps(issues, [
    { key: 'extract:src/group', files: ['src/group-a.ts'], symbols: [] },
    { key: 'coalesce:src/group-a.ts', files: ['src/group-a.ts'], symbols: [] },
  ])).toEqual([
    { key: 'extract:src/group', issues: [10, 20] },
    { key: 'coalesce:src/group-a.ts', issues: [] },
  ]);
});

it.each([
  [page(2, [issue(10, 'First')]), 'did not cover all'],
  [page(501, []), 'exceeds the 500-issue limit'],
  [page(2, [issue(10, 'First'), issue(10, 'Duplicate')]), 'duplicate issue data'],
  [page(2, [], 'next'), 'could not advance'],
])('fails closed on an invalid or incomplete page', async (response, reason) => {
  await expect(loadOpenIssues(async () => response, repo)).rejects.toThrow(reason);
});

it('detects an edit or newly opened issue before publication', async () => {
  const initial = snapshotDigest(await loadOpenIssues(async () => page(1, [issue(10, 'First')]), repo));
  const edited = snapshotDigest(await loadOpenIssues(async () => page(1, [issue(10, 'First', 'New body')]), repo));
  const opened = snapshotDigest(await loadOpenIssues(async () => page(2, [issue(10, 'First'), issue(20, 'New')]), repo));
  expect(edited).not.toBe(initial);
  expect(opened).not.toBe(initial);
});
