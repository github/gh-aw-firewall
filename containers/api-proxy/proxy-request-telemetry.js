'use strict';

const metrics = require('./metrics');
const { logRequest, sanitizeForLog } = require('./logging');

function getUrlPathForSpan(requestUrl) {
  if (typeof requestUrl !== 'string' || !requestUrl) return '/';
  try {
    return new URL(requestUrl, 'http://localhost').pathname || '/';
  } catch {
    return '/';
  }
}

function startRequestTelemetry({ req, res, provider, targetHost, requestId, otel }) {
  const span = otel.startRequestSpan({
    provider, method: req.method, path: getUrlPathForSpan(req.url), requestId,
  });
  res.setHeader('X-Request-ID', requestId);
  metrics.gaugeInc('active_requests', { provider });
  logRequest('info', 'request_start', {
    request_id: requestId, provider, method: req.method,
    path: sanitizeForLog(req.url), upstream_host: targetHost,
  });
  return span;
}

function recordRequestFailure({ req, provider, requestId, startTime, span, otel, statusCode, event, details }) {
  const duration = Date.now() - startTime;
  metrics.gaugeDec('active_requests', { provider });
  metrics.increment('requests_total', { provider, method: req.method, status_class: `${Math.floor(statusCode / 100)}xx` });
  logRequest('warn', event, {
    request_id: requestId, provider, method: req.method,
    path: sanitizeForLog(req.url), status: statusCode, duration_ms: duration, ...details,
  });
  otel.endSpan(span, statusCode);
}

module.exports = { startRequestTelemetry, recordRequestFailure };
