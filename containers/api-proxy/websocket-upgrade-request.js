'use strict';

const { applyCopilotHostHeaders, mergeInjectedHeaders, applyRequestTraceHeaders } = require('./request-headers');

function buildWebSocketUpgradeRequest({
  headers, shouldStripHeader, injectHeaders, provider, targetHost, targetScheme, upstreamPath,
}) {
  const forwardHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    // Compression is optional in WebSockets; keep payloads inspectable.
    if (!shouldStripHeader(name) && name.toLowerCase() !== 'sec-websocket-extensions') forwardHeaders[name] = value;
  }
  mergeInjectedHeaders(forwardHeaders, injectHeaders, targetHost);
  applyRequestTraceHeaders(forwardHeaders, { provider, targetHost, targetScheme });
  applyCopilotHostHeaders(forwardHeaders, targetHost);
  forwardHeaders.host = targetHost;

  let request = `GET ${upstreamPath} HTTP/1.1\r\n`;
  for (const [name, value] of Object.entries(forwardHeaders)) {
    request += `${name}: ${value}\r\n`;
  }
  return request + '\r\n';
}

module.exports = { buildWebSocketUpgradeRequest };
