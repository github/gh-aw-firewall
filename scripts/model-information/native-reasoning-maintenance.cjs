'use strict';

const approvedSources = require('./maintenance-sources.json');

const file = 'shared/model-information/sources/mapping.json';
const exactModelId = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i;
const openaiSources = new Set(['openai-models', 'openai-responses', 'openai-reasoning']);
const geminiSources = new Set(['gemini-models', 'gemini-thinking']);
const providerSources = Object.freeze({
  openai: openaiSources,
  gemini: geminiSources,
});
const providerLabels = Object.freeze({
  openai: 'OpenAI',
  gemini: 'Gemini',
});
const exactReasoningProviders = Object.freeze(Object.keys(providerSources));
const approvedUrlsBySource = new Map(approvedSources.map(source => [source.id, source.urls]));

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function hasExactRoutingPatterns(entry) {
  return Array.isArray(entry?.routingPatterns) &&
    entry.routingPatterns.length > 0 &&
    entry.routingPatterns.every(pattern => typeof pattern === 'string' && exactModelId.test(pattern));
}

function isValidRoutingMetadata(entry, provider) {
  const routing = entry?.routing;
  if (!routing || typeof routing !== 'object' || Array.isArray(routing)) return false;
  const exact = hasExactRoutingPatterns(entry);
  if (Object.hasOwn(providerSources, provider) && !exact) return false;
  if (!Array.isArray(routing.reasoningEfforts) ||
      routing.reasoningEfforts.some(effort => typeof effort !== 'string' || !effort)) {
    return false;
  }
  const invalidContextWindow = routing.contextWindowTokens !== undefined
    ? (!Number.isSafeInteger(routing.contextWindowTokens) || routing.contextWindowTokens < 1)
    : !(exact && routing.reasoningEfforts.length > 0);
  if (invalidContextWindow) return false;
  if (routing.reasoningMode !== undefined &&
      !['optional', 'required', 'forbidden', 'unknown'].includes(routing.reasoningMode)) {
    return false;
  }
  if ((routing.reasoningMode === 'forbidden' && routing.reasoningEfforts.length > 0) ||
      (routing.reasoningMode === 'required' && routing.reasoningEfforts.length === 0)) {
    return false;
  }
  if (routing.defaultEffort !== undefined &&
      (!routing.reasoningEfforts.includes(routing.defaultEffort) || routing.reasoningMode === 'forbidden')) {
    return false;
  }
  return true;
}

function quoteMentionsModel(quote, rawId) {
  if (typeof quote !== 'string' || typeof rawId !== 'string' || !rawId) return false;
  const escaped = rawId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_-])(?<![A-Za-z0-9]\\.)${escaped}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`).test(quote);
}

function reasoningEntries(document) {
  const entries = new Map();
  for (const provider of exactReasoningProviders) {
    const models = document?.mapping?.providers?.[provider]?.models;
    if (!Array.isArray(models)) continue;
    for (const entry of models) {
      if (!entry?.routing) continue;
      if (!hasExactRoutingPatterns(entry)) {
        throw new Error(`${file}: ${providerLabels[provider]} routingPatterns must contain exact model IDs for ${entry.family || '<unknown>'}`);
      }
      if (!isValidRoutingMetadata(entry, provider)) {
        throw new Error(`${file}: invalid ${providerLabels[provider]} routing metadata for ${entry.family || '<unknown>'}`);
      }
      const routing = {
        reasoningEfforts: [...entry.routing.reasoningEfforts],
        ...(entry.routing.contextWindowTokens === undefined ? {} : { contextWindowTokens: entry.routing.contextWindowTokens }),
        ...(entry.routing.reasoningMode === undefined ? {} : { reasoningMode: entry.routing.reasoningMode }),
        ...(entry.routing.defaultEffort === undefined ? {} : { defaultEffort: entry.routing.defaultEffort }),
      };
      for (const pattern of entry.routingPatterns) {
        const key = `${provider}/${pattern}`;
        if (entries.has(key)) {
          throw new Error(`${file}: duplicate ${provider} routing model ID ${key}`);
        }
        entries.set(key, {
          model: key,
          provider,
          rawId: pattern,
          family: entry.family || null,
          routing,
          routingEvidence: entry.routingEvidence || null,
        });
      }
    }
  }
  return entries;
}

function changes(before, after) {
  const old = reasoningEntries(before);
  const next = reasoningEntries(after);
  const result = [];
  for (const key of [...new Set([...old.keys(), ...next.keys()])].sort()) {
    const prev = old.get(key);
    const curr = next.get(key);
    if (prev && curr &&
        canonicalJson(prev.routing) === canonicalJson(curr.routing) &&
        canonicalJson(prev.routingEvidence) === canonicalJson(curr.routingEvidence)) {
      continue;
    }
    const meta = curr || prev;
    result.push({
      model: meta.model,
      provider: meta.provider,
      rawId: meta.rawId,
      before: prev?.routing ?? null,
      after: curr?.routing ?? null,
      routingEvidence: curr?.routingEvidence ?? null,
    });
  }
  return result;
}

function isReasoningReceipt(receipt) {
  return Boolean(receipt) && receipt.field === 'reasoning';
}

function matchesReceipt(change, receipt) {
  return isReasoningReceipt(receipt) &&
    receipt.model === change.model &&
    canonicalJson(receipt.after ?? null) === canonicalJson(change.after ?? null);
}

function validateRoutingEvidence(change, evidence) {
  const label = providerLabels[change.provider] || change.provider;
  const meta = change.routingEvidence;
  if (!meta || typeof meta !== 'object' ||
      meta.scope?.provider !== change.provider || meta.scope?.channel !== 'native-api' ||
      !Array.isArray(meta.modelIds) || !meta.modelIds.includes(change.rawId) ||
      !Array.isArray(meta.sources) || !meta.sources.length) {
    throw new Error(`${change.model}: ${label} routing entry requires native-api routingEvidence naming ${change.rawId} and its source URL`);
  }
  if (!evidence.some(item => meta.sources.includes(item.url))) {
    throw new Error(`${change.model}: stored routingEvidence.sources must include the captured ${label} evidence URL`);
  }
}

function verifyChanges(before, after, receipts, captures) {
  const delta = changes(before, after);
  const relevantReceipts = receipts.filter(isReasoningReceipt);
  if (!delta.length) {
    if (relevantReceipts.length) {
      throw new Error('Native reasoning receipt must bind a changed model and routing object');
    }
    return [];
  }
  for (const receipt of relevantReceipts) {
    const change = delta.find(item => matchesReceipt(item, receipt));
    if (!change) {
      throw new Error('Native reasoning receipt must bind a changed model and routing object to its captured citation');
    }
    const label = providerLabels[change.provider] || change.provider;
    if (!providerSources[change.provider].has(receipt.source)) {
      throw new Error(`${change.model}: ${receipt.source} is not an approved ${label} reasoning evidence source`);
    }
    const capture = captures.find(item => item.id === receipt.source);
    if (!capture || !approvedUrlsBySource.get(receipt.source)?.includes(receipt.url) || receipt.url !== capture.url) {
      throw new Error(`${change.model}: native ${label} reasoning receipt URL must match captured ${receipt.source}`);
    }
    if (!quoteMentionsModel(receipt.quote, change.rawId)) {
      throw new Error(`${change.model}: captured evidence quote must name ${change.rawId}`);
    }
  }
  return delta.map(change => {
    const label = providerLabels[change.provider] || change.provider;
    const matching = relevantReceipts.filter(receipt => matchesReceipt(change, receipt));
    if (!matching.length) {
      throw new Error(`${change.model}: missing ${label}-scoped reasoning evidence`);
    }
    const evidence = matching.map(receipt => {
      const capture = captures.find(item => item.id === receipt.source);
      return {
        source: receipt.source,
        url: capture.url,
        quote: receipt.quote,
        sha256: capture.sha256,
      };
    });
    if (change.after !== null) validateRoutingEvidence(change, evidence);
    return { ...change, evidence };
  });
}

function samePendingFact(change, item) {
  return Boolean(item) &&
    item.model === change.model &&
    canonicalJson(item.after ?? null) === canonicalJson(change.after ?? null) &&
    canonicalJson(item.routingEvidence ?? null) === canonicalJson(change.routingEvidence ?? null);
}

function collectEvidence(facts) {
  const seen = new Set();
  const evidence = [];
  for (const fact of facts) {
    if (!Array.isArray(fact?.evidence)) continue;
    for (const item of fact.evidence) {
      const key = JSON.stringify(item);
      if (seen.has(key)) continue;
      seen.add(key);
      evidence.push(item);
    }
  }
  return evidence;
}

function pendingChanges(before, after, current, previous) {
  const combined = [...current, ...previous];
  return changes(before, after).map(change => {
    const evidence = collectEvidence(combined.filter(item => samePendingFact(change, item)));
    const allowedSources = providerSources[change.provider];
    const isValidReceipt = item => Boolean(item) &&
      allowedSources.has(item.source) &&
      Boolean(approvedUrlsBySource.get(item.source)?.includes(item.url)) &&
      typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/.test(item.sha256) &&
      typeof item.quote === 'string' && item.quote.trim().length >= 20 &&
      quoteMentionsModel(item.quote, change.rawId);
    if (!evidence.length || evidence.some(item => !isValidReceipt(item))) {
      const label = providerLabels[change.provider] || change.provider;
      throw new Error(`${change.model}: missing evidence for pending native ${label} reasoning change`);
    }
    if (change.after !== null) validateRoutingEvidence(change, evidence);
    return { ...change, evidence };
  });
}

module.exports = {
  file, openaiSources, geminiSources, providerSources, hasExactRoutingPatterns, isValidRoutingMetadata,
  quoteMentionsModel, changes, verifyChanges, pendingChanges,
};
