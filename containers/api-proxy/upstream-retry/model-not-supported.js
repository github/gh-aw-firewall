'use strict';

function retryModelNotSupported(responseBody, {
  provider, requestId, modelNotSupportedRetryCount, maxModelNotSupportedRetries,
  onModelNotSupportedRetry, parseModelNotSupportedFromBody, logRequest,
}) {
  if (
    provider === 'copilot' &&
    modelNotSupportedRetryCount < maxModelNotSupportedRetries &&
    onModelNotSupportedRetry &&
    parseModelNotSupportedFromBody(responseBody)
  ) {
    logRequest('warn', 'model_not_supported_retry', {
      request_id: requestId,
      provider,
      retry_attempt: modelNotSupportedRetryCount + 1,
      max_retries: maxModelNotSupportedRetries,
      message: `Copilot returned 400 model not supported (transient); retrying (attempt ${modelNotSupportedRetryCount + 1}/${maxModelNotSupportedRetries})`,
    });
    onModelNotSupportedRetry();
    return true;
  }
  return false;
}

function logModelUnavailable(proxyRes, responseBody, {
  provider, requestId, modelNotSupportedRetryCount, authErrCtx,
  parseModelNotSupportedFromBody, logRequest, sanitizeForLog,
}) {
  if (proxyRes.statusCode === 400 && parseModelNotSupportedFromBody(responseBody)) {
    const { req } = authErrCtx;
    logRequest('error', 'model_unavailable', {
      request_id: requestId,
      provider,
      status: proxyRes.statusCode,
      path: sanitizeForLog(req.url),
      retries_attempted: modelNotSupportedRetryCount,
      message: `Model is unavailable or retired — the requested model is not supported by ${provider}. ` +
        'Check that the model name is correct and not deprecated. ' +
        'If using model aliases, verify the alias resolves to an available model.',
    });
  }
}

module.exports = { retryModelNotSupported, logModelUnavailable };
