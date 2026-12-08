'use strict';

const { rememberErrorFields } = require('./routing-observation-telemetry');
const { recordNativeFailure } = require('./routing-observation-response');

// Protocol-level terminal success events: Responses `response.completed` and
// Messages `message_stop`. Chat Completions ends with the `[DONE]` sentinel.
const TERMINAL_SUCCESS_EVENTS = new Set(['response.completed', 'message_stop']);
const TERMINAL_PROTOCOL_EVENTS = new Set([...TERMINAL_SUCCESS_EVENTS, 'response.incomplete']);

// A /responses request served by a Chat-only model is translated back to the
// client by createChatToResponsesSseTransform(), which emits
// `response.completed` on the upstream usage-only chunk, before `[DONE]`.
function isTranslatedResponses(telemetry) {
  return telemetry.requested_endpoint === '/responses' && telemetry.upstream_endpoint === '/chat/completions';
}

// Mirrors the condition under which that translator emits `response.completed`
// for a parsed upstream Chat Completions chunk.
function isChatUsageOnlyChunk(event) {
  return !!event && !event.error && !event.choices?.[0] && !!event.usage;
}

function observeSseData(state, line) {
  if (line === '[DONE]') {
    if (state.telemetry.upstream_endpoint === '/chat/completions') {
      state.upstreamCompleted = true;
      state.upstreamTerminated = true;
    }
    return;
  }
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  if (TERMINAL_PROTOCOL_EVENTS.has(event?.type)
    || (isTranslatedResponses(state.telemetry) && isChatUsageOnlyChunk(event))) {
    state.upstreamTerminated = true;
  }
  if (TERMINAL_SUCCESS_EVENTS.has(event?.type)
    || (isTranslatedResponses(state.telemetry) && isChatUsageOnlyChunk(event))) {
    state.upstreamCompleted = true;
  }
  if (event?.error || event?.type === 'response.failed' || event?.type === 'error') {
    state.sseFailed = true;
    rememberErrorFields(state, event);
    if (state.selectedModel) {
      const error = event.error || event.response?.error || event;
      recordNativeFailure(state, error.code || error.type);
    }
  }
}

module.exports = { observeSseData };
