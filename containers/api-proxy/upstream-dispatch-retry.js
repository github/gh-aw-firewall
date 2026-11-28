'use strict';

/**
 * Backoff delays (ms) between successive model-not-supported retries.
 * Index 0 → delay before the 1st retry, index 1 → delay before the 2nd retry.
 */
const MODEL_NOT_SUPPORTED_RETRY_DELAYS_MS = [1000, 2000];

function createDispatchRetryHandlers({ requestHeaders, cancellation, ...context }, {
  sleep, sendUpstreamRequest,
}) {
  const { modelNotSupportedRetryCount } = context;
  return {
    onRetry: (retryHeaders) => sendUpstreamRequest(retryHeaders, {
      ...context,
      hasRetried: true,
    }),
    onModelNotSupportedRetry: () => {
      const delayMs = MODEL_NOT_SUPPORTED_RETRY_DELAYS_MS[modelNotSupportedRetryCount] ?? 2000;
      sleep(delayMs).then(() => {
        if (cancellation.cancelled) return;
        sendUpstreamRequest(requestHeaders, {
          ...context,
          modelNotSupportedRetryCount: modelNotSupportedRetryCount + 1,
        });
      });
    },
  };
}

module.exports = { createDispatchRetryHandlers, MODEL_NOT_SUPPORTED_RETRY_DELAYS_MS };
