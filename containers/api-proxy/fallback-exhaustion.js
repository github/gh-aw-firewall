'use strict';

function giveUp({ req, res, provider, requestId, startTime, span }, { metrics, otel, logRequest }, {
  recordExhaustion, abandon, handleUnsupportedModel,
}) {
  recordExhaustion();
  if (!handleUnsupportedModel && typeof abandon === 'function') {
    abandon();
    return;
  }
  if (res.headersSent) return;
  const duration = Date.now() - startTime;
  metrics.gaugeDec('active_requests', { provider });
  metrics.increment('requests_total', { provider, method: req.method, status_class: '5xx' });
  logRequest?.('error', 'model_fallback_exhausted', {
    request_id: requestId, provider, status: 502, duration_ms: duration,
  });
  otel.endSpan(span, 502);
  if (req.awfRouting) {
    req.awfRouting.localError = { code: 'model_fallback_exhausted', type: 'model_fallback_exhausted' };
  }
  res.writeHead(502, { 'Content-Type': 'application/json', 'X-Request-ID': requestId });
  res.end(JSON.stringify({
    error: {
      message: 'Upstream request failed and no fallback model could be dispatched',
      type: 'model_fallback_exhausted',
      code: 'model_fallback_exhausted',
    },
  }));
}

module.exports = { giveUp };
