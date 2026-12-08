'use strict';

const metrics = require('./metrics');
const { buildRequestHeaders } = require('./request-headers');
const { enforceGuards } = require('./proxy-guards');
const { replaceUpstreamEndpoint } = require('./wire-api-compat');

function dispatchRequest(context, sendUpstreamRequest) {
  const {
    body, inboundBytes, req, res, provider, requestId, startTime, span, targetHost, targetScheme,
    injectHeaders, requestSigner, codexCompatibility, wireApiCompatibility, wireApiSourceBody,
  } = context;
  let { upstreamPath } = context;
  if (wireApiCompatibility) {
    upstreamPath = replaceUpstreamEndpoint(upstreamPath, wireApiCompatibility.upstreamEndpoint);
  }
  const requestBytes = body.length;
  metrics.increment('request_bytes_total', { provider }, requestBytes);
  const headers = buildRequestHeaders(body, inboundBytes, req, {
    injectHeaders, provider, targetHost, requestId, codexCompatibility, wireApiCompatibility,
  });
  if (enforceGuards({ body, provider, req, res, requestId, startTime, span, inboundBytes, upstreamPath, targetHost, targetScheme })) {
    return false;
  }
  sendUpstreamRequest(headers, {
    body, targetHost, upstreamPath, req, res, provider, requestId, startTime, span, requestBytes, requestSigner,
    targetScheme, codexCompatibility, wireApiCompatibility, wireApiSourceBody,
  });
  return true;
}

module.exports = { dispatchRequest };
