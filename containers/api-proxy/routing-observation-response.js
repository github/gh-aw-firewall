'use strict';

const {
  MAX_ERROR_INSPECTION_BYTES,
  parseEncodedErrorBody,
  rememberErrorFields,
  requestErrorFields,
} = require('./routing-observation-telemetry');

/**
 * Record a per-request routing observation. Never throws: observability must
 * not change the live request or response.
 *
 * @param {{ record: (record: object) => void }} [observer]
 * @param {object} record
 */
function safeRecord(observer, record) {
  try {
    observer?.record?.(Object.freeze(record));
  } catch {
    // Observability must not change the live request or response.
  }
}

function trackResponse(req, res, state, { active, waiters, observer, recordFailure, recordSuccess }) {
  active.add(res);
  function finalize() {
    if (!active.has(res)) return;
    active.delete(res);
    res.removeListener('finish', complete);
    res.removeListener('close', complete);
    // A client may close its connection once it has read the terminal
    // success event, before AWF finishes writing (Codex stops reading at
    // response.completed). Other downstream closes are cancellations, not
    // evidence that the upstream provider failed.
    // Decoding may reveal terminal success after the upstream has torn down.
    const upstreamFailed = state.upstreamFailed && !state.upstreamCompleted;
    const clientClosed = !res.writableFinished && state.upstreamCompleted && !state.sseFailed
      && !upstreamFailed
      && res.statusCode >= 200 && res.statusCode < 300;
    const incompleteStream = state.streaming && !state.upstreamTerminated
      && (res.writableFinished || state.upstreamEnded);
    const requestFailed = res.statusCode >= 400 || state.upstreamStatusCode >= 400
      || state.sseFailed || upstreamFailed || incompleteStream;
    const outcome = clientClosed ? 'client_closed'
      : !res.writableFinished ? 'aborted'
      : req.awfRouting.rejected ? 'rejected'
        : requestFailed ? 'failed' : 'completed';
    safeRecord(observer, {
      ...state.telemetry,
      request_id: req.awfRouting.requestId || res.getHeader?.('X-Request-ID') || null,
      outcome,
      status: res.statusCode,
      ...(outcome === 'failed' ? requestErrorFields(req.awfRouting.localError, state.errorFields) : {}),
    });
    if (state.selectedModel && !req.awfRouting.rejected) {
      if (state.failureCode || requestFailed) {
        recordFailure(state.failureCode || 'provider_unavailable');
      } else if ((outcome === 'completed' || outcome === 'client_closed')
        && res.statusCode >= 200 && res.statusCode < 300
        && (!state.streaming || state.upstreamCompleted)) {
        recordSuccess();
      }
    }
    if (active.size === 0) {
      for (const resolve of waiters) {
        resolve();
      }
      waiters.clear();
    }
  }
  function complete() {
    if (!active.has(res)) return;
    if (!res.writableFinished) state.downstreamClosed = true;
    if (state.sseInspectionPending) {
      state.responseComplete = true;
      return;
    }
    finalize();
  }
  res.once('finish', complete);
  res.once('close', complete);
  return {
    sseInspectionStart() {
      state.streaming = true;
      state.sseInspectionPending = true;
    },
    sseInspectionComplete() {
      state.sseInspectionPending = false;
      if (state.responseComplete) finalize();
    },
  };
}

function observeFailure(res, state, recordsRoutingFailure) {
  const originalWrite = res.write;
  const originalEnd = res.end;
  const chunks = [];
  let bytes = 0;
  function collect(chunk, encoding) {
    if (res.statusCode < 400 || !chunk || bytes > MAX_ERROR_INSPECTION_BYTES) {
      return;
    }
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8');
    bytes += buffer.length;
    if (bytes <= MAX_ERROR_INSPECTION_BYTES) {
      chunks.push(buffer);
    }
  }
  res.write = function(chunk, encoding, callback) {
    collect(chunk, encoding);
    return originalWrite.call(this, chunk, encoding, callback);
  };
  res.end = function(chunk, encoding, callback) {
    collect(chunk, encoding);
    if (res.statusCode >= 400) {
      let parsed = null;
      try {
        parsed = bytes <= MAX_ERROR_INSPECTION_BYTES ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      } catch {}
      try {
        // The client receives the bytes unchanged; a compressed upstream
        // body is inspected only through a bounded, decoded copy.
        rememberErrorFields(state, parsed ?? (bytes <= MAX_ERROR_INSPECTION_BYTES
          ? parseEncodedErrorBody(Buffer.concat(chunks), state.upstreamContentEncoding) : null));
      } catch {
        // Observability must not change the live response.
      }
      if (recordsRoutingFailure && state.selectedModel) {
        const error = parsed?.error;
        recordNativeFailure(state, error?.code || error?.type);
      }
    }
    return originalEnd.call(this, chunk, encoding, callback);
  };
}

function recordNativeFailure(state, code) {
  state.failureCode ||= typeof code === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(code) ? code : 'provider_unavailable';
}

module.exports = { observeFailure, recordNativeFailure, trackResponse };
