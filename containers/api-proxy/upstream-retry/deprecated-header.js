'use strict';

function retryDeprecatedHeader(requestHeaders, responseBody, {
  provider, requestId, hasRetried, onRetry,
  parseDeprecatedHeaderFromBody, learnAndStripDeprecatedHeaderValue,
}) {
  if (hasRetried || (provider !== 'anthropic' && provider !== 'copilot')) return false;
  const deprecated = parseDeprecatedHeaderFromBody(responseBody);
  if (!deprecated) return false;

  const retryHeaders = { ...requestHeaders };
  const stripped = learnAndStripDeprecatedHeaderValue(
    retryHeaders, deprecated.header, deprecated.value, requestId, provider,
  );
  if (!stripped) return false;
  onRetry(retryHeaders);
  return true;
}

module.exports = { retryDeprecatedHeader };
