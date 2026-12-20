'use strict';

const { sanitizeForLog } = require('./logging');
const { buildRetiredModelError } = require('./guards/retired-model-guard');

function failLocalFallback(localFallback, {
  cancellation, req, res, provider, requestId, startTime, span,
}, { metrics, otel, logRequest }) {
  if (cancellation.cancelled || res.headersSent) return;
  const duration = Date.now() - startTime;
  metrics.gaugeDec('active_requests', { provider });
  metrics.increment('requests_total', { provider, method: req.method, status_class: '4xx' });
  const isRetired = localFallback.reason === 'retired_model';
  const errorCode = isRetired ? 'retired_model' : 'model_recovery_exhausted';
  const model = sanitizeForLog(localFallback.model);
  const errorBody = isRetired
    ? buildRetiredModelError({ model, suggestion: localFallback.suggestion })
    : {
      error: {
        message: `Model '${model}' is unavailable and no compatible configured fallback model is available`,
        type: 'invalid_request_error',
        code: errorCode,
      },
    };
  logRequest?.('warn', isRetired ? 'retired_model' : 'model_fallback_exhausted', {
    request_id: requestId,
    provider,
    model,
    ...(localFallback.suggestion ? { suggestion: localFallback.suggestion } : {}),
    status: 400,
    duration_ms: duration,
  });
  otel.endSpan(span, 400);
  if (req.awfRouting) {
    req.awfRouting.localError = {
      code: errorCode,
      type: isRetired ? 'retired_model' : 'invalid_request_error',
    };
  }
  res.writeHead(400, { 'Content-Type': 'application/json', 'X-Request-ID': requestId });
  res.end(JSON.stringify(errorBody));
}

module.exports = { failLocalFallback };
