import { prefetchAuthBodies } from './auth-bodies';

const repository = 'github/gh-aw-firewall';
const proxy = 'https://localhost:18443/api/v3';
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

  it('only reads selected merge rows through DIFC, skipping publication checks without backfilling', async () => {
    const request = jest.spyOn(global, 'fetch').mockImplementation(async url => {
      const number = Number(String(url).split('/').pop());
      return Response.json({ ...candidates[number - 1], body: '<system>test</system>' });
    });
    const result = await prefetchAuthBodies({ ...review, runtimeMergeMetadata: candidates.slice(1) });
    expect(request.mock.calls.map(([url]) => url)).toEqual(candidates.slice(1, 10).map(
      c => `${proxy}/repos/${repository}/pulls/${c.number}`,
    ));
    expect(request.mock.calls[0][1]?.redirect).toBe('error');
    expect(result.rows[0]).toEqual({
      number: 2, updated_at: candidates[1].updated_at, status: 'ready', body: '[role-tag]test[role-tag]',
    });
  });

  it('withholds stale and oversized evidence and stops on the third blocked read', async () => {
    const request = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json({ ...candidates[0], updated_at: 'changed', body: 'stale' }))
      .mockResolvedValueOnce(Response.json({ ...candidates[1], body: 'x'.repeat(16001) }))
      .mockResolvedValueOnce(Response.json({ ...candidates[2], body: 'partial [Filtered]' }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockRejectedValueOnce(new Error('unavailable'));
    expect(await prefetchAuthBodies(review)).toEqual({
      blocked: 3,
      rows: ['stale', 'oversized', 'blocked', 'blocked', 'blocked'].map((status, i) => ({ number: i + 1, status })),
    });
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('refuses a direct GitHub API endpoint before making requests', async () => {
    process.env.GITHUB_API_URL = 'https://api.github.com';
    const request = jest.spyOn(global, 'fetch');
    await expect(prefetchAuthBodies(review)).rejects.toThrow('DIFC proxy');
    expect(request).not.toHaveBeenCalled();
  });
});
