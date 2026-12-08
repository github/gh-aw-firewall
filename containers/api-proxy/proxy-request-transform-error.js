'use strict';

function getTransformErrorResponse(err) {
  const statusCode = Number.isInteger(err && err.statusCode) ? err.statusCode : 400;
  const code = err && err.code ? err.code : 'request_transform_failed';
  const type = err && err.type ? err.type : 'invalid_request_error';
  return {
    statusCode,
    code,
    type,
    body: {
      error: {
        message: err && err.message ? err.message : 'Request body transform failed',
        type,
        code,
        ...(typeof err?.retryable === 'boolean' ? { retryable: err.retryable } : {}),
      },
    },
  };
}

module.exports = { getTransformErrorResponse };
