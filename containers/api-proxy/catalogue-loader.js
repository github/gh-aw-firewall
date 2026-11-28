'use strict';

const { logRequest } = require('./logging');
const { createCatalogueSource, getBytes } = require('./catalogue-source');
const { createCatalogueCache } = require('./catalogue-cache');
const { json, digest, readPointer } = require('./catalogue-contract/publication-contract.cjs');

const DEFAULT_AGE = 30 * 24 * 3600;

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function immutable(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(immutable);
    Object.freeze(value);
  }
  return value;
}

function positive(value, fallback, minimum, maximum) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < minimum || value > maximum) fail('catalogue_option_invalid');
  return value;
}

function optionsFromEnv(env = process.env) {
  return env.AWF_MODEL_CATALOGUE ? JSON.parse(env.AWF_MODEL_CATALOGUE) : {};
}

function createCatalogueLoader(options = {}, deps = {}) {
  const now = deps.now || Date.now;
  const read = deps.getBytes || getBytes;
  const report = deps.report || ((level, data) => logRequest(level, 'model_catalogue', data));
  const source = options.source || 'github';
  const enabled = options.enabled !== false;
  const offline = options.offline === true;
  const maxAge = positive(options.maxAgeSeconds, DEFAULT_AGE, 1, 365 * 24 * 3600) * 1000;
  const interval = positive(options.refreshSeconds, 3600, 60, 24 * 3600) * 1000;
  const timeoutMs = positive(options.timeoutMs, 5000, 100, 30000);
  const local = options.localSnapshot;
  if ((source !== 'github' || local) && options.trustSource !== true) fail('catalogue_operator_trust_required');
  if (source !== 'github') {
    const url = new URL(source);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) fail('catalogue_source_invalid');
  }
  const fetchCandidate = createCatalogueSource({ source, timeoutMs }, { getBytes: read });
  const { read: readCache, save, validateCandidate } = createCatalogueCache({
    source, local, maxAge, cacheDirectory: options.cacheDirectory,
  }, { now });
  let active = null;
  let acceptedSource = null;
  const sourceLabel = local ? `local:${digest(json(local)).slice(0, 16)}`
    : source === 'github' ? 'github/gh-aw-firewall' : `operator:${digest(source).slice(0, 16)}`;
  let status = { source: sourceLabel, state: enabled ? 'pending' : 'disabled' };
  let pending = null;
  let timer = null;
  let stopped = false;
  let controller = null;
  let started = null;

  function activate(candidate, origin) {
    const snapshot = validateCandidate(candidate);
    active = immutable({ ...candidate, value: snapshot, acceptedAt: now() });
    acceptedSource = candidate.pointer?.sourceCommit || null;
    status = { ...status, state: 'active', origin, revision: snapshot.revision,
      sourceCommit: candidate.pointer?.sourceCommit || snapshot.sourceCommit,
      publishedAt: snapshot.publishedAt, observedAt: snapshot.observedAt, failure: null };
    report('info', status);
  }
  function failure(error, unusable = false) {
    // Never log transport exception strings: they can contain configured URLs or credentials.
    const reason = /^catalogue_[a-z0-9_]+$/.test(error.message) ? error.message : 'catalogue_invalid_or_unavailable';
    const state = active && !unusable ? 'fallback_cache' : 'fallback_bundled';
    const unchanged = status.failure === reason && status.state === state;
    status = { ...status, failure: reason, state };
    if (unchanged) return;
    report('warn', status);
  }
  function refresh() {
    if (pending) return pending;
    if (!enabled || offline || local || stopped) return Promise.resolve();
    controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), timeoutMs);
    pending = (async () => {
      try {
        let candidate;
        let acceptedSourceBeforeFetch;
        do {
          acceptedSourceBeforeFetch = acceptedSource;
          candidate = await fetchCandidate({ signal: controller.signal, getAcceptedSource: () => acceptedSource });
          if (stopped) return;
        } while (source === 'github' && acceptedSourceBeforeFetch !== acceptedSource);
        validateCandidate(candidate);
        if (stopped) return;
        if (active?.value.revision === JSON.parse(candidate.snapshot).revision &&
            active.snapshot !== candidate.snapshot) fail('catalogue_immutable_revision_changed');
        save(candidate);
        activate(candidate, 'network');
      } catch (error) {
        if (!stopped) failure(error);
      } finally {
        clearTimeout(deadline);
        pending = null;
      }
    })();
    return pending;
  }
  async function initialize() {
    if (!enabled || stopped) return;
    if (local) {
      try { activate({ snapshot: json(local) }, 'local'); } catch (error) { failure(error); }
      return;
    }
    try {
      const candidate = readCache();
      if (source === 'github') acceptedSource = readPointer(json(candidate.pointer)).sourceCommit;
      activate(candidate, 'cache');
    } catch (error) {
      if (error.code !== 'ENOENT') failure(error);
    }
    if (offline) {
      status = { ...status, state: active ? 'offline_cache' : 'offline_bundled' };
      report('info', status);
      return;
    }
    await refresh();
    if (!stopped && !timer) {
      timer = setInterval(refresh, interval);
      timer.unref();
    }
  }
  function start() {
    if (!started) started = initialize();
    return started;
  }
  async function stop() {
    stopped = true;
    clearInterval(timer);
    controller?.abort();
    await pending;
  }
  function capture() {
    const candidate = active;
    if (!candidate) return null;
    try { validateCandidate(candidate); } catch (error) {
      failure(error, true);
      return null;
    }
    return Object.freeze({ snapshot: candidate.value, time: now(), maxAge,
      source: status.source, revision: candidate.value.revision });
  }
  function reflect() {
    if (active) {
      try { validateCandidate(active); } catch (error) { failure(error, true); }
    }
    return { ...status,
      ageSeconds: active ? Math.max(0, Math.floor((now() - Date.parse(active.value.publishedAt)) / 1000)) : null };
  }
  return { start, refresh, stop, capture, reflect };
}

let singleton;
function getCatalogueLoader() {
  if (!singleton) singleton = createCatalogueLoader(optionsFromEnv());
  return singleton;
}

module.exports = { createCatalogueLoader, getCatalogueLoader, getBytes, optionsFromEnv };
