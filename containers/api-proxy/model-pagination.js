'use strict';

const { fetchJson, extractModelIds, extractModelMetadata, parseModelsPage } = require('./model-discovery');
const { getReasoningScope } = require('./model-reasoning');

const MODELS_PAGE_TIMEOUT_MS = 10_000;
const MODELS_MAX_PAGES = 10;
const MODELS_MAX_DURATION_MS = 15_000;
const MODELS_MAX_ENTRIES = 20_000;

function getModelMetadataScope(provider, url) {
  try {
    const target = new URL(url);
    return getReasoningScope(provider, target.host, target.protocol.slice(0, -1));
  } catch {
    return undefined;
  }
}

async function fetchPaginatedModels(provider, config, adapter) {
  const startedAt = performance.now();
  const seenCursors = new Set();
  const entries = [];
  let listKey = null;
  let nextUrl = config.url;

  for (let page = 1; page <= MODELS_MAX_PAGES; page++) {
    const remainingMs = MODELS_MAX_DURATION_MS - (performance.now() - startedAt);
    if (remainingMs <= 0) {
      return { ok: false, reason: 'time_budget_exceeded', pagesFetched: page - 1 };
    }
    const timeoutMs = Math.max(1, Math.floor(Math.min(MODELS_PAGE_TIMEOUT_MS, remainingMs)));

    let json;
    try {
      json = await fetchJson(nextUrl, config.opts, timeoutMs);
    } catch (err) {
      return {
        ok: false,
        reason: 'fetch_error',
        pagesFetched: page - 1,
        error: adapter?.renewableAuth
          ? 'Copilot token broker model fetch unavailable'
          : String(err && err.message ? err.message : err),
      };
    }

    // A null model response carries no status, so it cannot revoke accepted auth.
    if (adapter?.renewableAuth && json !== null && json !== undefined) {
      adapter.recordAuthReadiness?.(true);
    }

    if (performance.now() - startedAt > MODELS_MAX_DURATION_MS) {
      return { ok: false, reason: 'time_budget_exceeded', pagesFetched: page - 1 };
    }

    const parsed = parseModelsPage(json, listKey);
    if (!parsed) {
      return {
        ok: false,
        reason: json === null || json === undefined ? 'fetch_failed' : 'invalid_response',
        pagesFetched: page - 1,
      };
    }

    listKey = parsed.listKey;
    if (parsed.entries.length > MODELS_MAX_ENTRIES - entries.length) {
      return { ok: false, reason: 'inventory_limit_exceeded', pagesFetched: page };
    }
    for (const entry of parsed.entries) entries.push(entry);

    if (!parsed.hasMore) {
      const merged = { [listKey]: entries };
      return {
        ok: true,
        models: extractModelIds(merged),
        metadata: extractModelMetadata(provider, merged, {
          format: config.modelMetadataFormat,
          apiVersion: config.apiVersion,
          scope: getModelMetadataScope(provider, config.url),
        }),
        pagesFetched: page,
      };
    }

    if (!parsed.cursor) {
      return { ok: false, reason: 'missing_pagination_cursor', pagesFetched: page };
    }
    if (seenCursors.has(parsed.cursor)) {
      return { ok: false, reason: 'duplicate_pagination_cursor', pagesFetched: page };
    }
    if (page === MODELS_MAX_PAGES) break;

    seenCursors.add(parsed.cursor);
    try {
      const pageUrl = new URL(config.url);
      pageUrl.searchParams.set(parsed.cursorParam, parsed.cursor);
      nextUrl = pageUrl.toString();
    } catch {
      return { ok: false, reason: 'invalid_pagination_url', pagesFetched: page };
    }
  }

  return { ok: false, reason: 'page_limit_exceeded', pagesFetched: MODELS_MAX_PAGES };
}

module.exports = { fetchPaginatedModels };
