import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { prefetchAuthBodies, writeAuthBodies } from './auth-bodies';

const repository = 'github/gh-aw-firewall';
const proxy = 'https://localhost:18443/api/v3';
const runnerEnv = {
  GITHUB_ACTIONS: 'true',
  GITHUB_REPOSITORY: repository,
  GITHUB_API_URL: 'https://api.github.com',
  NODE_EXTRA_CA_CERTS: '/tmp/gh-aw/proxy-logs/proxy-tls/ca.crt',
};
const candidates = Array.from({ length: 11 }, (_, i) => ({
  number: i + 1, updated_at: '2026-12-24T00:00:00Z', merge_commit_sha: 'a'.repeat(40),
  html_url: `https://github.com/${repository}/pull/${i + 1}`, title: 'test',
}));
const review = {
  repository,
  reviewQueue: { firstTime: candidates.slice(0, 2), deferred: candidates.slice(2) },
  runtimeMergeMetadata: candidates,
};

describe('Auth Doctor body prefetch', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, GITHUB_API_URL: proxy, GH_TOKEN: 'fixture' });
  });
  afterEach(() => jest.restoreAllMocks());

  it('skips explicit publication checks without backfilling and records missing metadata', async () => {
    const request = jest.spyOn(global, 'fetch').mockImplementation(async url => {
      const number = Number(String(url).split('/').pop());
      return Response.json({ ...candidates[number - 1], body: '<system>test</system>' });
    });
    const result = await prefetchAuthBodies(
      { ...review, runtimeMergeMetadata: candidates.slice(2) },
      [{ number: 1, updatedAt: candidates[0].updated_at, disposition: 'publication-pending', evidence: 'fixture' }],
    );
    expect(request.mock.calls.map(([url]) => url)).toEqual(candidates.slice(2, 10).map(
      c => `${proxy}/repos/${repository}/pulls/${c.number}`,
    ));
    expect(request.mock.calls[0][1]?.redirect).toBe('error');
    expect(result.rows[0]).toEqual({ number: 2, status: 'metadata-unavailable' });
    expect(result.rows[1]).toEqual({
      number: 3, updated_at: candidates[2].updated_at, status: 'ready', body: '<system>test</system>',
    });
  });

  it('withholds stale and oversized evidence and stops only on the third confirmed filter', async () => {
    const request = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json({ ...candidates[0], updated_at: 'changed', body: 'stale' }))
      .mockResolvedValueOnce(Response.json({ ...candidates[1], body: '\n'.repeat(16001) }))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce(Response.json({ message: 'server error' }, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ message: 'forbidden' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: 'difc_forbidden' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json({}));
    expect(await prefetchAuthBodies(review)).toEqual({
      blocked: 3,
      rows: ['stale', 'oversized', 'unavailable', 'unavailable', 'unavailable', 'blocked', 'blocked', 'blocked']
        .map((status, i) => ({ number: i + 1, status })),
    });
    expect(request).toHaveBeenCalledTimes(8);
  });

  it('preserves empty bodies and ordinary prose containing filter terminology', async () => {
    const bodies = [null, '', ' \n ', 'Document pull-request-content integrity warnings and [Filtered].\n--proxy-bypass-list'];
    jest.spyOn(global, 'fetch').mockImplementation(async url => {
      const number = Number(String(url).split('/').pop());
      return Response.json({ ...candidates[number - 1], body: bodies[number - 1] });
    });
    const result = await prefetchAuthBodies({
      ...review, reviewQueue: { firstTime: candidates.slice(0, 4), deferred: [] },
    });
    expect(result.blocked).toBe(0);
    expect(result.rows.map(row => row.body)).toEqual(['', '', ' \n ', bodies[3]]);
  });

  it('enforces the blocked-user policy, including missing authors, before exposing content', async () => {
    process.env.GH_AW_GITHUB_BLOCKED_USERS = ' Bad-Bot, other\nthird ';
    const authors = ['good-user', 'BAD-bot', undefined, 'third', 'good-user'];
    const request = jest.spyOn(global, 'fetch').mockImplementation(async url => {
      const number = Number(String(url).split('/').pop());
      return Response.json({ ...candidates[number - 1], user: { login: authors[number - 1] }, body: 'evidence' });
    });
    const result = await prefetchAuthBodies(review);
    expect(result.blocked).toBe(3);
    expect(result.rows.map(row => row.status)).toEqual(['ready', 'blocked', 'blocked', 'blocked']);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('keeps requests on the DIFC proxy when Actions restores its reserved API URL', async () => {
    Object.assign(process.env, runnerEnv);
    const request = jest.spyOn(global, 'fetch').mockResolvedValue(Response.json({ ...candidates[0], body: 'ok' }));
    const result = await prefetchAuthBodies({
      ...review, reviewQueue: { firstTime: candidates.slice(0, 1), deferred: [] },
    });
    expect(result.rows[0].status).toBe('ready');
    expect(request.mock.calls.map(([url]) => url)).toEqual([`${proxy}/repos/${repository}/pulls/1`]);
    expect(request.mock.calls[0][1]?.redirect).toBe('error');
  });

  it.each([
    ['NODE_EXTRA_CA_CERTS', ''],
    ['GITHUB_ACTIONS', 'false'],
    ['GITHUB_REPOSITORY', 'other/repo'],
    ['GITHUB_API_URL', 'https://example.com'],
    ['GH_TOKEN', ''],
  ])('rejects the Actions environment before fetching with invalid %s', async (key, value) => {
    Object.assign(process.env, runnerEnv, { [key]: value });
    const request = jest.spyOn(global, 'fetch');
    await expect(prefetchAuthBodies(review)).rejects.toThrow('DIFC proxy');
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects a mismatched review repository before fetching in Actions', async () => {
    Object.assign(process.env, runnerEnv);
    const request = jest.spyOn(global, 'fetch');
    await expect(prefetchAuthBodies({ ...review, repository: 'other/repo' })).rejects.toThrow('DIFC proxy');
    expect(request).not.toHaveBeenCalled();
  });

  it('creates private evidence exclusively without following an existing symlink', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-bodies-test-'));
    try {
      const file = path.join(dir, 'auth-bodies.json');
      const target = path.join(dir, 'target');
      const result = { blocked: 0, rows: [] };
      writeAuthBodies(file, result);
      expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(result));
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(() => writeAuthBodies(file, result)).toThrow();
      fs.unlinkSync(file);
      fs.writeFileSync(target, 'unchanged');
      fs.symlinkSync(target, file);
      expect(() => writeAuthBodies(file, result)).toThrow();
      expect(fs.readFileSync(target, 'utf8')).toBe('unchanged');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
