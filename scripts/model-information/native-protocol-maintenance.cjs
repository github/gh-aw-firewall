'use strict';

const approvedSources = require('./maintenance-sources.json');
const { quoteMentionsModel } = require('./native-reasoning-maintenance.cjs');

const file = 'shared/model-information/sources/native-protocols.json';
const exactId = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i;
const validStates = new Set(['supported', 'unsupported', 'unknown', 'conditional']);
const agentProtocols = new Set(['chat_completions', 'responses', 'messages', 'generate_content']);
const providerProtocols = Object.freeze({
  openai: new Set(['chat_completions', 'responses']),
  anthropic: new Set(['messages']),
  gemini: new Set(['generate_content']),
});
const providerSourceIds = Object.freeze({
  openai: new Set(['openai-models', 'openai-responses', 'openai-reasoning']),
  anthropic: new Set(['anthropic-models']),
  gemini: new Set(['gemini-models', 'gemini-thinking']),
});
const approvedUrlsBySource = new Map(approvedSources.map(source => [source.id, source.urls]));

function quoteMentionsToolCalling(quote) {
  if (typeof quote !== 'string') return false;
  return /\b(?:tool(?:_|\s+)call(?:s|ing)?|tool\s+use|function(?:_|\s+)call(?:s|ing)?)\b/i.test(quote);
}

function validateToolCallsFact(toolCalls, sourceFile, key, protocol) {
  if (toolCalls === undefined) return null;
  if (!toolCalls || typeof toolCalls !== 'object' || Array.isArray(toolCalls)) {
    throw new Error(`${sourceFile}: invalid tool_calls feature fact for ${key} ${protocol}`);
  }
  const state = toolCalls.state;
  if (!validStates.has(state)) {
    throw new Error(`${sourceFile}: invalid tool_calls feature state ${key} ${protocol}=${state}`);
  }
  if (state === 'conditional') {
    if (typeof toolCalls.condition !== 'string' || !toolCalls.condition.trim()) {
      throw new Error(`${sourceFile}: conditional tool_calls fact for ${key} ${protocol} requires a non-empty condition`);
    }
  } else if (toolCalls.condition !== undefined) {
    throw new Error(`${sourceFile}: non-conditional tool_calls fact for ${key} ${protocol} must not set condition`);
  }
  return toolCalls;
}

function protocolEntries(document, sourceFile, { strict = sourceFile === file } = {}) {
  const entries = new Map();
  for (const model of document?.models || []) {
    const provider = model?.identity?.provider;
    const rawId = model?.identity?.rawId;
    const key = model?.identity?.key;
    if (!Object.hasOwn(providerProtocols, provider)) {
      if (strict) throw new Error(`${sourceFile}: unsupported native protocol provider ${provider}`);
      continue;
    }
    const allowedProtocols = providerProtocols[provider];
    const seen = new Set();
    for (const item of model.protocols || []) {
      const protocol = item?.protocol;
      const state = item?.support?.state;
      if (!strict && !agentProtocols.has(protocol)) continue;
      if (typeof rawId !== 'string' || !exactId.test(rawId) || key !== `${provider}/${rawId}`) {
        throw new Error(`${sourceFile}: expected exact provider-qualified model ID, got ${key}`);
      }
      if (!allowedProtocols.has(protocol) || !validStates.has(state)) {
        throw new Error(`${sourceFile}: invalid protocol fact ${key} ${protocol}=${state}`);
      }
      if (seen.has(protocol)) {
        throw new Error(`${sourceFile}: duplicate protocol ${protocol} for ${key}`);
      }
      seen.add(protocol);
      const toolCalls = validateToolCallsFact(item.features?.tool_calls, sourceFile, key, protocol);
      entries.set(`${key}\0${protocol}`, {
        model: key,
        provider,
        rawId,
        protocol,
        state,
        provenance: item.support?.provenance || null,
        toolCalls,
        raw: item,
      });
    }
    if (strict && (typeof rawId !== 'string' || !exactId.test(rawId) || key !== `${provider}/${rawId}`)) {
      throw new Error(`${sourceFile}: expected exact provider-qualified model ID, got ${key}`);
    }
  }
  return entries;
}

function changes(before, after, sourceFile = file) {
  const strict = sourceFile === file;
  const old = protocolEntries(before, sourceFile, { strict });
  const next = protocolEntries(after, sourceFile, { strict });
  const result = [];
  for (const entryKey of [...new Set([...old.keys(), ...next.keys()])].sort()) {
    const prev = old.get(entryKey);
    const curr = next.get(entryKey);
    const from = prev?.state ?? null;
    const to = curr?.state ?? null;
    if (prev && curr && JSON.stringify(prev.raw) === JSON.stringify(curr.raw)) continue;
    const meta = curr || prev;
    if (curr && curr.state === 'supported' && !curr.toolCalls) {
      throw new Error(`${sourceFile}: supported agent protocol ${curr.model} ${curr.protocol} requires a features.tool_calls fact`);
    }
    const supportChanged = Boolean(curr) && (
      !prev || JSON.stringify(prev.raw?.support) !== JSON.stringify(curr.raw?.support)
    );
    const toolCallsBefore = prev?.toolCalls?.state ?? null;
    const toolCallsAfter = curr?.toolCalls?.state ?? null;
    const toolCallsChanged = JSON.stringify(prev?.toolCalls ?? null) !== JSON.stringify(curr?.toolCalls ?? null);
    const changedOtherFeatureProvenances = [];
    if (curr?.raw?.features && typeof curr.raw.features === 'object') {
      for (const [featureName, featureValue] of Object.entries(curr.raw.features)) {
        if (featureName === 'tool_calls') continue;
        if (JSON.stringify(prev?.raw?.features?.[featureName]) !== JSON.stringify(featureValue)) {
          changedOtherFeatureProvenances.push({
            feature: featureName,
            provenance: featureValue?.provenance || null,
          });
        }
      }
    }
    result.push({
      model: meta.model,
      provider: meta.provider,
      rawId: meta.rawId,
      protocol: meta.protocol,
      before: from,
      after: to,
      supportChanged,
      provenance: curr?.provenance ?? null,
      toolCallsBefore,
      toolCallsAfter,
      toolCallsChanged,
      toolCallsCondition: curr?.toolCalls?.condition ?? null,
      toolCallsProvenance: curr?.toolCalls?.provenance ?? null,
      changedOtherFeatureProvenances,
    });
  }
  return result;
}

function needsSupportReceipt(change) {
  return change.supportChanged || change.after === null || change.changedOtherFeatureProvenances.length > 0;
}

function matchesSupportReceipt(change, receipt) {
  return Boolean(receipt) &&
    receipt.feature === undefined &&
    receipt.model === change.model &&
    receipt.protocol === change.protocol &&
    receipt.after === change.after;
}

function matchesToolCallsReceipt(change, receipt) {
  return Boolean(receipt) &&
    receipt.feature === 'tool_calls' &&
    receipt.model === change.model &&
    receipt.protocol === change.protocol &&
    receipt.after === change.toolCallsAfter;
}

function isNativeProtocolReceipt(receipt) {
  if (!receipt) return false;
  if (receipt.protocol !== undefined && !agentProtocols.has(receipt.protocol)) return false;
  return receipt.model !== undefined ||
    receipt.protocol !== undefined ||
    receipt.feature !== undefined ||
    receipt.after !== undefined;
}

function matchesProvenance(provenance, evidence) {
  return evidence.some(item => provenance?.source === item.url && provenance?.revision === item.sha256);
}

function finalizeChange(change, { supportEvidence, protocolEvidence, toolCallsEvidence, errorFor }) {
  if (needsSupportReceipt(change)) {
    if (!supportEvidence.length) throw new Error(errorFor('support'));
    if (change.after !== null) {
      if (change.supportChanged && !matchesProvenance(change.provenance, supportEvidence)) {
        throw new Error(errorFor('supportProvenance'));
      }
      for (const { feature, provenance } of change.changedOtherFeatureProvenances) {
        if (!matchesProvenance(provenance, protocolEvidence)) {
          throw new Error(errorFor('otherFeatureProvenance', feature));
        }
      }
    }
  }
  if (change.toolCallsChanged) {
    if (!toolCallsEvidence.length) throw new Error(errorFor('toolCalls'));
    if (change.after !== null && change.toolCallsAfter !== null &&
        !matchesProvenance(change.toolCallsProvenance, toolCallsEvidence)) {
      throw new Error(errorFor('toolCallsProvenance'));
    }
  }
  const evidence = change.changedOtherFeatureProvenances.length ? protocolEvidence : supportEvidence;
  return {
    model: change.model,
    provider: change.provider,
    rawId: change.rawId,
    protocol: change.protocol,
    before: change.before,
    after: change.after,
    ...(change.toolCallsChanged ? {
      toolCallsBefore: change.toolCallsBefore,
      toolCallsAfter: change.toolCallsAfter,
      ...(change.toolCallsCondition !== null ? { toolCallsCondition: change.toolCallsCondition } : {}),
    } : {}),
    evidence,
    ...(toolCallsEvidence.length ? { toolCallsEvidence } : {}),
  };
}

function verifyChanges(before, after, receipts, captures, sourceFile = file) {
  const strict = sourceFile === file;
  const delta = changes(before, after, sourceFile);
  if (!delta.length) {
    if (strict) {
      const allProviderSources = new Set(
        Object.values(providerSourceIds).flatMap(set => [...set]),
      );
      for (const receipt of receipts) {
        if (!allProviderSources.has(receipt.source)) {
          throw new Error(`${sourceFile}: ${receipt.source} is not an approved native provider evidence source`);
        }
      }
    }
    return [];
  }
  const relevantReceipts = strict ? receipts : receipts.filter(isNativeProtocolReceipt);
  for (const receipt of relevantReceipts) {
    let change;
    if (receipt.feature === 'tool_calls') {
      change = delta.find(item => item.toolCallsChanged && matchesToolCallsReceipt(item, receipt));
      if (!change) {
        throw new Error('Native protocol tool_calls receipt must bind a changed model, protocol, and tool_calls state to its captured citation');
      }
    } else if (receipt.feature === undefined) {
      change = delta.find(item => needsSupportReceipt(item) && matchesSupportReceipt(item, receipt));
      if (!change) {
        throw new Error('Native protocol receipt must bind a changed model, protocol, and state to its captured citation');
      }
    } else {
      throw new Error(`${sourceFile}: unsupported native protocol feature receipt ${receipt.feature}`);
    }
    if (!providerSourceIds[change.provider].has(receipt.source)) {
      throw new Error(`${change.model}: ${receipt.source} is not an approved ${change.provider} protocol evidence source`);
    }
    const capture = captures.find(item => item.id === receipt.source);
    if (!capture || !approvedUrlsBySource.get(receipt.source)?.includes(receipt.url) || receipt.url !== capture.url) {
      throw new Error(`${change.model}: native protocol receipt URL must match captured ${receipt.source}`);
    }
    if (receipt.feature === 'tool_calls') {
      if (!quoteMentionsModel(receipt.quote, change.rawId)) {
        throw new Error(`${change.model}: captured tool_calls evidence quote must name ${change.rawId}`);
      }
      if (!quoteMentionsToolCalling(receipt.quote)) {
        throw new Error(`${change.model}: captured tool_calls evidence quote must state tool or function calling support`);
      }
    } else if (change.provider === 'gemini' && !quoteMentionsModel(receipt.quote, change.rawId)) {
      throw new Error(`${change.model}: captured evidence quote must name ${change.rawId}`);
    }
  }
  const toEvidence = matching => matching.map(receipt => {
    const capture = captures.find(item => item.id === receipt.source);
    return {
      source: receipt.source,
      url: capture.url,
      quote: receipt.quote,
      sha256: capture.sha256,
    };
  });
  return delta.map(change => {
    const supportEvidence = toEvidence(relevantReceipts.filter(receipt => matchesSupportReceipt(change, receipt)));
    const toolCallsEvidence = toEvidence(relevantReceipts.filter(receipt => matchesToolCallsReceipt(change, receipt)));
    return finalizeChange(change, {
      supportEvidence,
      protocolEvidence: supportEvidence,
      toolCallsEvidence,
      errorFor: (kind, feature) => {
        if (kind === 'support') return `${change.model}: missing provider-qualified evidence for ${change.protocol} (${change.before} -> ${change.after})`;
        if (kind === 'supportProvenance') return `${change.model}: stored provenance for ${change.protocol} must match captured source URL and revision`;
        if (kind === 'otherFeatureProvenance') return `${change.model}: stored provenance for ${change.protocol} feature ${feature} must match captured source URL and revision`;
        if (kind === 'toolCalls') return `${change.model}: missing provider-qualified tool_calls evidence for ${change.protocol} (${change.toolCallsBefore} -> ${change.toolCallsAfter})`;
        return `${change.model}: stored provenance for ${change.protocol} feature tool_calls must match captured source URL and revision`;
      },
    });
  });
}

function samePendingFact(change, item) {
  return Boolean(item) &&
    item.model === change.model &&
    item.protocol === change.protocol &&
    item.after === change.after;
}

function samePendingProtocol(change, item) {
  return Boolean(item) &&
    item.model === change.model &&
    item.protocol === change.protocol;
}

function samePendingToolCalls(change, item) {
  return Boolean(item) &&
    item.model === change.model &&
    item.protocol === change.protocol &&
    item.toolCallsAfter === change.toolCallsAfter &&
    (item.toolCallsCondition ?? null) === change.toolCallsCondition;
}

function collectEvidence(facts, field = 'evidence') {
  const seen = new Set();
  const evidence = [];
  for (const fact of facts) {
    if (!Array.isArray(fact?.[field])) continue;
    for (const item of fact[field]) {
      const key = JSON.stringify(item);
      if (seen.has(key)) continue;
      seen.add(key);
      evidence.push(item);
    }
  }
  return evidence;
}

function pendingChanges(before, after, current, previous, sourceFile = file) {
  const combined = [...current, ...previous];
  return changes(before, after, sourceFile).map(change => {
    const supportEvidence = collectEvidence(combined.filter(item => samePendingFact(change, item)), 'evidence');
    const protocolEvidence = collectEvidence(combined.filter(item => samePendingProtocol(change, item)), 'evidence');
    const toolCallsEvidence = collectEvidence(combined.filter(item => samePendingToolCalls(change, item)), 'toolCallsEvidence');
    const isValidReceipt = item => Boolean(item) &&
      providerSourceIds[change.provider].has(item.source) &&
      Boolean(approvedUrlsBySource.get(item.source)?.includes(item.url)) &&
      typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/.test(item.sha256) &&
      typeof item.quote === 'string' && item.quote.trim().length >= 20 &&
      (change.provider !== 'gemini' || quoteMentionsModel(item.quote, change.rawId));
    const activeSupport = change.changedOtherFeatureProvenances.length ? protocolEvidence : supportEvidence;
    if (needsSupportReceipt(change) && (!activeSupport.length || activeSupport.some(item => !isValidReceipt(item)))) {
      throw new Error(`${change.model}: missing evidence for pending ${change.protocol}`);
    }
    if (change.toolCallsChanged && toolCallsEvidence.some(item =>
      !isValidReceipt(item) || !quoteMentionsModel(item.quote, change.rawId) || !quoteMentionsToolCalling(item.quote))) {
      throw new Error(`${change.model}: missing evidence for pending ${change.protocol} tool_calls`);
    }
    return finalizeChange(change, {
      supportEvidence,
      protocolEvidence,
      toolCallsEvidence,
      errorFor: kind => (kind === 'toolCalls' || kind === 'toolCallsProvenance'
        ? `${change.model}: missing evidence for pending ${change.protocol} tool_calls`
        : `${change.model}: missing evidence for pending ${change.protocol}`),
    });
  });
}

module.exports = { file, providerProtocols, providerSourceIds, changes, verifyChanges, pendingChanges };
