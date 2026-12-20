'use strict';

const { rebuildBodyFramingHeaders } = require('./upstream-request-utils');
const {
  rejectInvalidModelRequest, rejectAttemptError, enforceCodexAttempt, rejectEnclaveBudgetAttempt,
} = require('./upstream-dispatch-guards');

function prepareDispatchAttempt({
  body, requestHeaders, requestBytes, provider, upstreamPath, req, res, targetHost, targetScheme,
  requestId, startTime, span, cancellation,
}, { getProviderAdapter, modelBudget, metrics, otel, logRequest }) {
  try {
    const enforcedBody = enforceCodexAttempt(body, provider, upstreamPath, req, getProviderAdapter);
    if (enforcedBody !== body) {
      body = enforcedBody;
      requestHeaders = rebuildBodyFramingHeaders(requestHeaders, body.length);
      requestBytes = body.length;
    }
  } catch (err) {
    rejectAttemptError(err, { provider, req, res, requestId, startTime, span }, { metrics, otel, logRequest });
    return null;
  }
  if (rejectInvalidModelRequest({
    body, provider, upstreamPath, req, res, targetHost, targetScheme, requestId, startTime, span,
  }, { metrics, otel, logRequest })) return null;
  const budgetAttempt = modelBudget.beginAttempt({
    authorization: req.headers?.authorization,
    method: req.method,
    path: upstreamPath,
    body,
  });
  if (rejectEnclaveBudgetAttempt(budgetAttempt, {
    req, res, provider, requestId, span,
  }, { metrics, otel, logRequest })) return null;
  cancellation.activeAttempt = budgetAttempt;
  if (cancellation.cancelled) {
    budgetAttempt.settleMissing();
    return null;
  }
  if (budgetAttempt.body) {
    body = budgetAttempt.body;
    requestHeaders = rebuildBodyFramingHeaders(requestHeaders, body.length);
    requestBytes = body.length;
  }
  req.awfEnclaveModelBudgetAttempt = budgetAttempt;
  return { body, requestHeaders, requestBytes, budgetAttempt };
}

module.exports = { prepareDispatchAttempt };
