'use strict';

const { parseBodyAsObject } = require('./body-utils');
const { getFallbackUpstreamEndpoint, protocolForPath } = require('./cross-provider-fallback');
const { attemptKey, selectNextFallbackModel } = require('./model-fallback-chain');
const { rebuildBodyFramingHeaders } = require('./upstream-request-utils');
const { applyCandidateEffortToBuffer, candidateEffort, rebuildModelBody } = require('./upstream-fallback-body');
const { rebuildCopilotWireApiFallback } = require('./upstream-fallback-wire-api');

function selectModelEndpointFallback(retryContext) {
  const {
    body, targetHost, targetScheme, upstreamPath, req, provider, wireApiSourceBody,
    origin, requestHeaders, cancellation, assessCandidate, observeDecision, isPermitted, onModelFallback,
  } = retryContext;
  if (cancellation.cancelled) return null;
  const candidates = req.awfModelCandidates;
  if (!Array.isArray(candidates) || candidates.length < 2) return null;

  const parsed = parseBodyAsObject(body);
  const currentModel = parsed && parsed.model;
  if (!currentModel) return null;

  const currentIdx = candidates.indexOf(currentModel);
  if (currentIdx < 0 || currentIdx >= candidates.length - 1) return null;

  const candidateEntries = Array.isArray(req.awfModelCandidateEntries)
    ? new Map(req.awfModelCandidateEntries
      .filter(entry => entry && typeof entry.model === 'string')
      .map(entry => [entry.model.toLowerCase(), entry]))
    : null;
  const candidateWireSpelling = new Map(
    candidates
      .filter(candidate => typeof candidate === 'string')
      .map(candidate => [candidate.toLowerCase(), candidate]),
  );
  const retryProtocol = protocolForPath(upstreamPath) || origin.protocol;
  const exclude = [currentModel];
  let lastDecision = null;
  const skipped = new Set();
  const permitCandidate = (model, route) => {
    let permitted = false;
    try { permitted = isPermitted(model, route); } catch { /* fail closed */ }
    const key = attemptKey(route, model);
    if (!permitted && !skipped.has(key)) {
      skipped.add(key);
      exclude.push(model);
      const candidate = { provider: route, model: null };
      lastDecision = { candidate, assessment: assessCandidate(candidate, null) };
      observeDecision(candidate, 'skipped', lastDecision.assessment);
    }
    return permitted;
  };
  for (;;) {
    const selectedModel = selectNextFallbackModel(candidates.slice(currentIdx + 1), exclude, provider, permitCandidate);
    if (!selectedModel) {
      if (lastDecision && !onModelFallback) observeDecision(lastDecision.candidate, 'exhausted', lastDecision.assessment);
      return null;
    }
    exclude.push(selectedModel);
    const selectedKey = selectedModel.toLowerCase();
    const candidateEntry = candidateEntries?.get(selectedKey) || null;
    const nextModel = candidateEntry?.model || candidateWireSpelling.get(selectedKey) || selectedModel;
    if (nextModel !== selectedModel) exclude.push(nextModel);
    const candidate = { provider, model: nextModel };
    const candidateSourceBody = applyCandidateEffortToBuffer(origin.sourceBody, origin.protocol, candidateEntry);
    let assessment;
    try {
      assessment = assessCandidate(
        candidate,
        provider === 'copilot' && wireApiSourceBody
          ? getFallbackUpstreamEndpoint(provider, nextModel, req.url, false, req.awfRuntimePricing)
          : upstreamPath,
        targetHost,
        targetScheme,
        candidateSourceBody,
      );
    } catch {
      assessment = assessCandidate(candidate, null, targetHost, targetScheme, candidateSourceBody);
    }
    lastDecision = { candidate, assessment };
    if (assessment.compatibility.status !== 'compatible') {
      observeDecision(candidate, 'skipped', assessment);
      continue;
    }
    const effort = candidateEffort(candidateEntry);
    let wireFallback = null;
    if (provider === 'copilot' && wireApiSourceBody) {
      try {
        wireFallback = rebuildCopilotWireApiFallback(
          wireApiSourceBody, nextModel, req, upstreamPath, false, effort,
        );
      } catch {
        lastDecision = { candidate, assessment: assessCandidate(candidate, null, targetHost, targetScheme, candidateSourceBody) };
        observeDecision(candidate, 'skipped', lastDecision.assessment);
        continue;
      }
    }

    const newBody = wireFallback?.body || rebuildModelBody(parsed, nextModel, retryProtocol, effort);
    const retryPath = wireFallback?.upstreamPath || upstreamPath;
    const retryHeaders = rebuildBodyFramingHeaders(requestHeaders, newBody.length);
    const actualAssessment = assessCandidate(candidate, retryPath, targetHost, targetScheme, candidateSourceBody);
    if (actualAssessment.compatibility.status !== 'compatible') {
      lastDecision = { candidate, assessment: actualAssessment };
      observeDecision(candidate, 'skipped', actualAssessment);
      continue;
    }
    return { currentModel, nextModel, candidate, assessment: actualAssessment, wireFallback, newBody, retryPath, retryHeaders };
  }
}

module.exports = { selectModelEndpointFallback };
