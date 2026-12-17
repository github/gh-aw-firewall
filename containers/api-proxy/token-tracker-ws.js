/**
 * WebSocket token usage tracker for AWF API Proxy.
 */

'use strict';

const { logRequest } = require('./logging');
const { normalizeUsage } = require('./token-parsers');
const { parseWebSocketFrames, WebSocketFrameParser } = require('./websocket-frame-parser');
const { WebSocketUsageAccumulator } = require('./websocket-usage-accumulator');
const {
  writeTokenUsage,
  buildTokenUsageRecord,
  incrementTokenMetrics,
  diag,
  auditTrack,
} = require('./token-persistence');
const { warnCacheReadRollupMismatch, mergeBudgetFields } = require('./token-tracker-shared');
const { hasCompleteModelUsage } = require('./token-usage-extraction');

function logTrackingEnd({ requestId, provider }, { totalBytes, messageCount }, { usage, model }) {
  const usageKeys = Object.keys(usage);
  const hasUsage = usageKeys.length > 0;
  // Both legacy counters count complete text messages, not individual fragments.
  auditTrack('WS_TRACK_END', {
    rid: requestId, result: hasUsage ? 'ok' : 'no_usage', frames: messageCount, msgs: messageCount, bytes: totalBytes,
  });
  const details = {
    request_id: requestId,
    provider,
    total_bytes: totalBytes,
    frame_count: messageCount,
    text_message_count: messageCount,
    has_usage: hasUsage,
    usage_keys: usageKeys,
    model,
  };
  logRequest('debug', 'ws_token_track_end', details);
  diag('WS_TRACK_END', details);
}

function finalizeUsage(opts, parser, state) {
  const { requestId, provider, path: reqPath, startTime, metrics, onUsage, requestModel, caller } = opts;
  const { usage, model, multipleResponses, observedCacheReadTokens } = state;
  const duration = Date.now() - startTime;
  const normalized = normalizeUsage(usage);
  if (!normalized) return;
  const cacheMismatch = warnCacheReadRollupMismatch({
    logRequest, diag, requestId, provider, model, observedCacheReadTokens,
    normalizedCacheReadTokens: normalized.cache_read_tokens, streaming: true, transport: 'websocket',
  });
  const resolvedModel = model || requestModel || 'unknown';
  let budgetResult;
  if (typeof onUsage === 'function') {
    try {
      budgetResult = onUsage(normalized, resolvedModel);
    } catch {
      // best-effort callback
    }
  }

  incrementTokenMetrics(metrics, provider, normalized);

  const record = buildTokenUsageRecord(normalized, {
    requestId,
    provider,
    model: model || requestModel,
    reqPath,
    status: 101,
    streaming: true,
    duration,
    responseBytes: parser.totalBytes - parser.headerBytes,
    caller,
  });

  // The existing connection rollup cannot attribute a quote to multiple responses.
  mergeBudgetFields(record, budgetResult, !multipleResponses && !cacheMismatch && hasCompleteModelUsage(usage));
  writeTokenUsage(record);

  logRequest('info', 'token_usage', {
    request_id: requestId,
    provider,
    model: resolvedModel,
    input_tokens: normalized.input_tokens,
    output_tokens: normalized.output_tokens,
    cache_read_tokens: normalized.cache_read_tokens,
    cache_write_tokens: normalized.cache_write_tokens,
    streaming: true,
    transport: 'websocket',
  });
}

/**
 * Attach token usage tracking to a WebSocket upstream connection.
 *
 * @param {import('tls').TLSSocket} upstreamSocket - Upstream TLS socket
 * @param {object} opts
 * @param {string} opts.requestId - Request ID for correlation
 * @param {string} opts.provider - Provider name (anthropic, copilot, etc.)
 * @param {string} opts.path - Request path
 * @param {number} opts.startTime - Request start time (Date.now())
 * @param {object} opts.metrics - Metrics module reference
 * @param {string|null} [opts.requestModel] - Model extracted from the request context, used when response metadata omits model
 * @param {object|null} [opts.caller] - Parsed x-awf-caller (req.awfCaller), attribution metadata only
 * @param {(normalizedUsage: object, model: string|null) => Record<string, number>|void} [opts.onUsage] - Optional callback invoked after normalized usage is extracted
 */
function trackWebSocketTokenUsage(upstreamSocket, { ...opts }) {
  const { requestId, provider, path } = opts;
  const parser = new WebSocketFrameParser();
  const state = new WebSocketUsageAccumulator();
  let finalized = false;

  auditTrack('WS_TRACK_START', { rid: requestId, provider, path });
  const details = { request_id: requestId, provider, path };
  logRequest('debug', 'ws_token_track_start', details);
  diag('WS_TRACK_START', details);

  function onResponse(status) {
    auditTrack('WS_UPSTREAM_RESPONSE', { rid: requestId, provider, path, status });
  }

  upstreamSocket.on('data', (chunk) => {
    for (const text of parser.push(chunk, onResponse)) {
      const { usage, model } = state.addMessage(text);
      if (usage) {
        logRequest('debug', 'ws_token_usage_found', {
          request_id: requestId,
          provider,
          usage_keys: Object.keys(usage),
          model,
        });
      }
    }
  });

  function doFinalize() {
    if (finalized) return;
    finalized = true;
    logTrackingEnd(opts, parser, state);
    if (Object.keys(state.usage).length > 0) finalizeUsage(opts, parser, state);
  }

  upstreamSocket.on('close', doFinalize);
  upstreamSocket.on('end', doFinalize);
}

module.exports = { parseWebSocketFrames, trackWebSocketTokenUsage };
