'use strict';

const { Writable } = require('stream');
const { readDocument } = require('./enclave-json-stream-reader');
const { extractUsageFromJson, normalizeUsage } = require('./token-parsers');
const { hasCompleteModelUsage } = require('./token-usage-extraction');

function validCopilotBreakdown(document) {
  for (const usage of [document.copilot_usage, document.response?.copilot_usage]) {
    if (!Array.isArray(usage?.token_details)) continue;
    for (const entry of usage.token_details) {
      if (entry && ['input', 'output', 'cache_read', 'cache_write'].includes(entry.token_type) &&
          (!Number.isSafeInteger(entry.token_count) || entry.token_count < 0)) return false;
    }
  }
  return true;
}

function trackEnclaveJsonUsage(response, decompressor, attempt) {
  const encoding = response.headers['content-encoding']?.toLowerCase();
  if (!(response.statusCode >= 200 && response.statusCode < 300) ||
      (encoding && encoding !== 'identity' && !decompressor)) {
    attempt.settleMissing();
    return;
  }

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const reader = readDocument();
  reader.next();
  let ended = false;
  let settled = false;
  const missing = () => {
    if (settled) return;
    settled = true;
    attempt.settleMissing();
  };
  response.once('aborted', missing);
  response.once('error', missing);
  response.once('close', () => { if (!ended) missing(); });
  response.once('end', () => { ended = true; });
  decompressor?.once('error', missing);

  const decoded = decompressor || response;
  let batchBytes = 0;
  const sink = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      let offset = 0;
      function batch() {
        if (settled) return callback();
        try {
          const end = Math.min(offset + 16384 - batchBytes, chunk.length);
          reader.next(decoder.decode(chunk.subarray(offset, end), { stream: true }));
          batchBytes += end - offset;
          offset = end;
        } catch { missing(); return callback(); }
        if (batchBytes === 16384) {
          batchBytes = 0;
          setImmediate(offset < chunk.length ? batch : callback);
        }
        else callback();
      }
      batch();
    },
  });
  sink.once('finish', () => {
    if (settled) return;
    if (!ended || response.complete === false) return missing();
    try {
      decoder.decode();
      const { value, done } = reader.next(null);
      if (!done) return missing();
      if (!validCopilotBreakdown(value)) return missing();
      const { usage } = extractUsageFromJson(JSON.stringify(value));
      if (!hasCompleteModelUsage(usage)) return missing();
      attempt.settle(normalizeUsage(usage));
      settled = true;
    } catch { missing(); }
  });
  decoded.pipe(sink);
}

module.exports = { trackEnclaveJsonUsage };
