'use strict';

jest.mock('./model-discovery', () => ({
  ...jest.requireActual('./model-discovery'),
  fetchJson: jest.fn(),
}));

const { fetchJson } = require('./model-discovery');
const { fetchPaginatedModels } = require('./model-pagination');

const config = { url: 'https://api.example.com/v1/models', opts: {}, cacheKey: 'copilot' };

beforeEach(() => fetchJson.mockReset());

test.each([null, undefined])('a %s response does not change renewable auth readiness', async response => {
  const adapter = { renewableAuth: true, recordAuthReadiness: jest.fn() };
  fetchJson.mockResolvedValue(response);

  await expect(fetchPaginatedModels('copilot', config, adapter)).resolves.toEqual({
    ok: false, reason: 'fetch_failed', pagesFetched: 0,
  });
  expect(adapter.recordAuthReadiness).not.toHaveBeenCalled();
});

test('sanitizes renewable-auth fetch errors without revoking readiness', async () => {
  const adapter = { renewableAuth: true, recordAuthReadiness: jest.fn() };
  fetchJson.mockRejectedValue(new Error('sensitive upstream detail'));

  await expect(fetchPaginatedModels('copilot', config, adapter)).resolves.toEqual({
    ok: false,
    reason: 'fetch_error',
    pagesFetched: 0,
    error: 'Copilot token broker model fetch unavailable',
  });
  expect(adapter.recordAuthReadiness).not.toHaveBeenCalled();
});

test('accepts renewable auth and merges models across pages', async () => {
  const adapter = { renewableAuth: true, recordAuthReadiness: jest.fn() };
  fetchJson
    .mockResolvedValueOnce({ data: [{ id: 'model-a' }], has_more: true, last_id: 'model-a' })
    .mockResolvedValueOnce({ data: [{ id: 'model-b' }], has_more: false });

  const result = await fetchPaginatedModels('copilot', config, adapter);
  expect(result).toMatchObject({ ok: true, models: ['model-a', 'model-b'], pagesFetched: 2 });
  expect(new URL(fetchJson.mock.calls[1][0]).searchParams.get('after_id')).toBe('model-a');
  expect(adapter.recordAuthReadiness).toHaveBeenCalledTimes(2);
  expect(adapter.recordAuthReadiness).toHaveBeenCalledWith(true);
});

test('rejects a cumulative inventory exceeding the entry limit', async () => {
  const entries = Array.from({ length: 10_000 }, (_, i) => ({ id: `model-${i}` }));
  fetchJson
    .mockResolvedValueOnce({ data: entries, has_more: true, last_id: 'first' })
    .mockResolvedValueOnce({ data: entries, has_more: true, last_id: 'second' })
    .mockResolvedValueOnce({ data: [{ id: 'extra' }], has_more: false });

  await expect(fetchPaginatedModels('copilot', config)).resolves.toEqual({
    ok: false, reason: 'inventory_limit_exceeded', pagesFetched: 3,
  });
});

test('accepts an inventory at the entry limit', async () => {
  fetchJson.mockResolvedValue({ data: Array(20_000).fill({ id: 'model' }) });
  const result = await fetchPaginatedModels('copilot', config);
  expect(result).toMatchObject({ ok: true, models: ['model'], pagesFetched: 1 });
});

test('handles a page exceeding the JavaScript argument limit without throwing', async () => {
  fetchJson.mockResolvedValue({ data: Array(200_000).fill({ id: 'model' }) });
  await expect(fetchPaginatedModels('copilot', config)).resolves.toEqual({
    ok: false, reason: 'inventory_limit_exceeded', pagesFetched: 1,
  });
});
