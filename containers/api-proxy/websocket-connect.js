'use strict';

const http = require('http');
const tls = require('tls');
const { URL } = require('url');

function connectWebSocket({ HTTPS_PROXY, targetHost, targetScheme, abort }, onConnected) {
  if (!HTTPS_PROXY) {
    abort('No Squid proxy configured (HTTPS_PROXY not set)');
    return;
  }

  let proxyUrl;
  try {
    proxyUrl = new URL(HTTPS_PROXY);
  } catch (err) {
    abort(`Invalid proxy URL: ${err.message}`);
    return;
  }

  const isHttps = targetScheme !== 'http';
  const targetUrl = new URL(`${targetScheme}://${targetHost}`);
  const targetPort = targetUrl.port || (isHttps ? 443 : 80);
  const targetAuthority = `${targetUrl.hostname}:${targetPort}`;

  const connectReq = http.request({
    host: proxyUrl.hostname,
    port: parseInt(proxyUrl.port, 10) || 3128,
    method: 'CONNECT',
    path: targetAuthority,
    headers: { Host: targetAuthority },
  });

  connectReq.once('error', (err) => abort(`CONNECT error: ${err.message}`));
  connectReq.once('connect', (connectRes, tunnel) => {
    if (connectRes.statusCode !== 200) {
      abort(`CONNECT failed: HTTP ${connectRes.statusCode}`, tunnel);
      return;
    }

    if (!isHttps) {
      onConnected(tunnel);
      return;
    }

    const tlsSocket = tls.connect({
      socket: tunnel,
      servername: targetUrl.hostname.replace(/^\[|\]$/g, ''),
      rejectUnauthorized: true,
    });
    const onTlsError = (err) => abort(`TLS handshake error: ${err.message}`, tunnel);
    tlsSocket.once('error', onTlsError);
    tlsSocket.once('secureConnect', () => {
      tlsSocket.removeListener('error', onTlsError);
      onConnected(tlsSocket);
    });
  });

  connectReq.end();
}

module.exports = { connectWebSocket };
