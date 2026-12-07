'use strict';

const {
  createSteeringDeliveryState, selectSteeringThreshold, claimSteeringThreshold,
  MAX_STEERING_CONVERSATIONS, STORED_RESPONSE_CONVERSATION, steeringConversationKey,
} = require('./steering-thresholds');

const THRESHOLDS = [50, 75];
const HIT_RANK = 100;
const isLimitFinish = reason => ['length', 'max_tokens', 'incomplete'].includes(reason);
const conversations = new Map();
const responseConversations = new Map();
const recorded = new Set();

function outputConversation(target, body) {
  if (!target || target.conversation !== STORED_RESPONSE_CONVERSATION) return target?.conversation ?? null;
  try {
    const request = JSON.parse(body);
    const id = typeof request.conversation === 'string' ? request.conversation : request.conversation?.id;
    if (typeof id === 'string' && id) return steeringConversationKey(`responses-conversation:${id}`);
    return responseConversations.get(request.previous_response_id) ?? null;
  } catch { return null; }
}

function requestOutputCap(body) {
  try {
    const request = JSON.parse(body);
    for (const cap of [
      request.max_completion_tokens, request.max_output_tokens, request.max_tokens,
      request.generationConfig?.maxOutputTokens,
    ]) {
      if (Number.isSafeInteger(cap) && cap > 0) return cap;
    }
  } catch { /* An unparseable request has no known cap. */ }
  return null;
}

function responseFinish(data) {
  if (!data || typeof data !== 'object') return undefined;
  const response = data.response || data;
  if (response.status === 'incomplete' && response.incomplete_details?.reason === 'max_output_tokens') return 'incomplete';
  if (Array.isArray(response.candidates) &&
      response.candidates.some(candidate => candidate?.finishReason === 'MAX_TOKENS')) return 'max_tokens';
  const reasons = [
    ...(Array.isArray(response.choices) ? response.choices.map(choice => choice?.finish_reason) : []),
    ...(Array.isArray(response.candidates) ? response.candidates.map(candidate => candidate?.finishReason) : []),
    response.stop_reason, data.delta?.stop_reason,
  ];
  return reasons.find(isLimitFinish) ?? reasons.find(reason => typeof reason === 'string' && reason.length > 0) ??
    (reasons.includes(null) ? null : undefined);
}

function mergeOutputFinish(previous, next) {
  // Limit finishes are sticky across choices and chunks. A terminal reason
  // replaces a provisional null, but usage-only chunks cannot erase it.
  return isLimitFinish(previous) || (previous !== undefined && next == null) ? previous : next;
}

function recordOutputUsage(conversation, cap, output, finish, responseId) {
  if (!conversation || process.env.AWF_ENABLE_TOKEN_STEERING !== 'true') return;
  if (typeof responseId === 'string' && responseId.length > 0 && responseId.length <= 256) {
    responseConversations.delete(responseId);
    responseConversations.set(responseId, conversation);
    while (responseConversations.size > MAX_STEERING_CONVERSATIONS) {
      responseConversations.delete(responseConversations.keys().next().value);
    }
  }
  const validOutput = Number.isSafeInteger(output) && output >= 0;
  const hit = isLimitFinish(finish) ||
    (finish === null && cap && validOutput && output >= cap);
  const threshold = cap && validOutput
    ? THRESHOLDS.filter(value => output / cap >= value / 100).pop() : undefined;
  const rank = hit ? HIT_RANK : threshold;
  if (rank === undefined) return;
  let state = conversations.get(conversation);
  if (!state) {
    state = { crossed: new Set(), delivery: createSteeringDeliveryState(), facts: new Map() };
    state.delivery.recorded = recorded;
  }
  conversations.delete(conversation);
  conversations.set(conversation, state);
  while (conversations.size > MAX_STEERING_CONVERSATIONS) conversations.delete(conversations.keys().next().value);
  state.crossed.add(rank);
  state.delivery.pending.add(rank);
  state.facts.set(rank, { output: validOutput ? output : null, cap });
}

function getPendingOutputTokenWarning(conversation) {
  const state = conversations.get(conversation);
  if (!state) return null;
  const rank = selectSteeringThreshold(state.delivery, state.crossed, conversation);
  if (rank === null) return null;
  const { output, cap } = state.facts.get(rank);
  const facts = output !== null && cap
    ? `A recent response used ${output} of ${cap} output tokens`
    : 'A recent response reached its output-token limit';
  return {
    rank, trigger: rank === HIT_RANK ? 'hit' : 'threshold',
    threshold: rank === HIT_RANK ? null : rank,
    outputTokens: output, outputCap: cap,
    message: `[AWF OUTPUT TOKEN WARNING] ${facts}. Keep reasoning brief, write large files in several smaller tool calls, and emit your terminal safe output before starting long generation.`,
  };
}

function claimOutputTokenWarning(rank, conversation) {
  return claimSteeringThreshold(conversations.get(conversation).delivery, rank, conversation);
}

function resetOutputTokenSteeringForTests() {
  conversations.clear();
  responseConversations.clear();
  recorded.clear();
}

module.exports = {
  requestOutputCap, responseFinish, mergeOutputFinish, outputConversation, recordOutputUsage, getPendingOutputTokenWarning,
  claimOutputTokenWarning, resetOutputTokenSteeringForTests,
};
