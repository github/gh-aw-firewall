'use strict';

const { selectNextFallbackCandidate } = require('./model-fallback-chain');
const { getCrossProviderRejection } = require('./cross-provider-fallback');
const { getAutomaticRecoveryCandidates } = require('./model-recovery');
const { MAX_AUTOMATIC_RECOVERIES, automaticRecoveryCount } = require('./recovery-state');

function getRouteRejection(candidate, { provider, origin, getProviderAdapter }) {
  if (candidate.provider === provider || candidate.provider === origin.provider) return null;
  return getCrossProviderRejection({
    protocol: origin.protocol,
    targetProvider: candidate.provider,
    adapter: typeof getProviderAdapter === 'function' ? getProviderAdapter(candidate.provider) : null,
  });
}

function selectFallbackCandidate(candidates, {
  origin, provider, attempted, isPermitted, getProviderAdapter, exclude, onSkip,
}) {
  return selectNextFallbackCandidate(candidates, attempted, origin.provider, {
    isPermitted,
    getProviderAdapter,
    getRouteRejection: candidate => getRouteRejection(candidate, { provider, origin, getProviderAdapter }),
    exclude,
    onSkip,
  });
}

function buildFallbackCandidates({
  fallbackSource, chain, reason, req, attempted, provider, origin, isPermitted,
}) {
  if (fallbackSource === 'explicit') return [...chain];
  if (fallbackSource === 'none') return [];
  if (fallbackSource !== 'automatic') throw new TypeError('Invalid retry fallback source');
  return ['model_not_supported', 'model_endpoint_incompatible'].includes(reason) &&
    automaticRecoveryCount(req) < MAX_AUTOMATIC_RECOVERIES
    ? getAutomaticRecoveryCandidates({
      model: attempted[0].model, provider, fallbackSource,
      body: origin.sourceBody, url: req.url, req, isPermitted,
    }).map(model => `${provider}/${model}`)
    : [];
}

module.exports = { getRouteRejection, selectFallbackCandidate, buildFallbackCandidates };
