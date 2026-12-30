'use strict';

/**
 * Regression test for the shared model-discovery buildRequest() dial path:
 * the Squid proxyAgent must be attached for both http:// and https:// targets
 * (it tunnels via CONNECT regardless of scheme, only upgrading to TLS when
 * dispatched through the `https` module), otherwise an explicit http://
 * target — already allowlisted on port 80 by the runner — would bypass
 * Squid and dial the host directly.
 */

it('starts without a runner proxy and honors an explicit HTTP_PROXY fallback', () => {
  expect(require('./http-client').proxyAgent).toBeUndefined();
  try {
    process.env.HTTP_PROXY = 'http://127.0.0.1:3128';
    jest.isolateModules(() => {
      const { HTTPS_PROXY, proxyAgent } = require('./http-client');
      expect(HTTPS_PROXY).toBe(process.env.HTTP_PROXY);
      expect(proxyAgent).toBeDefined();
    });
  } finally {
    delete process.env.HTTP_PROXY;
  }
});

describe('model-discovery buildRequest proxyAgent attachment', () => {
  const originalHttpsProxy = process.env.HTTPS_PROXY;

  beforeEach(() => {
    jest.resetModules();
    process.env.HTTPS_PROXY = 'http://127.0.0.1:3128';
  });

  afterEach(() => {
    if (originalHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = originalHttpsProxy;
  });

  function mockResponse() {
    const { EventEmitter } = require('events');
    const res = new EventEmitter();
    res.statusCode = 200;
    res.resume = jest.fn(() => setImmediate(() => res.emit('end')));
    return res;
  }

  it('rejects a CONNECT 403 instead of reporting a provider HTTP status', async () => {
    const proxy = require('http').createServer();
    proxy.on('connect', (_req, socket) => {
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    });
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = proxy.address();
      process.env.HTTPS_PROXY = `http://127.0.0.1:${port}`;
      const { httpProbe } = require('./model-discovery');
      await expect(httpProbe(`https://127.0.0.1:${port}/v1/models`, {
        method: 'GET', headers: {},
      }, 1000)).rejects.toThrow('Probe could not connect through the egress proxy (HTTP 403)');
    } finally {
      await new Promise(resolve => proxy.close(resolve));
    }
  });

  it.each([
    ['http', 11434],
    ['https', 8443],
  ])('preserves explicit %s target ports through the proxy', async (scheme, port) => {
    const { proxyAgent } = require('./http-client');
    const { httpProbe } = require('./model-discovery');
    const requestSpy = jest.spyOn(require(scheme), 'request').mockImplementation((_opts, cb) => {
      setImmediate(() => cb(mockResponse()));
      return { on: jest.fn(), end: jest.fn(), write: jest.fn() };
    });
    try {
      await httpProbe(`${scheme}://gateway.example.com:${port}/v1/models`, {
        method: 'GET', headers: {},
      }, 1000);
      expect(requestSpy).toHaveBeenCalledWith(expect.objectContaining({
        hostname: 'gateway.example.com', port: String(port), path: '/v1/models', agent: proxyAgent,
      }), expect.any(Function));
    } finally {
      requestSpy.mockRestore();
    }
  });

  it('attaches the proxy agent for an https:// target', async () => {
    const { proxyAgent } = require('./http-client');
    const { httpProbe } = require('./model-discovery');
    const https = require('https');

    let capturedOpts;
    jest.spyOn(https, 'request').mockImplementation((opts, cb) => {
      capturedOpts = opts;
      const req = { on: jest.fn(), end: jest.fn(), write: jest.fn() };
      setImmediate(() => cb(mockResponse()));
      return req;
    });

    await httpProbe('https://api.openai.com/v1/models', { method: 'GET', headers: {} }, 1000);

    expect(capturedOpts.agent).toBe(proxyAgent);
    expect(capturedOpts.port).toBe(443);
  });

  it('also attaches the proxy agent for an explicit http:// target', async () => {
    const { proxyAgent } = require('./http-client');
    const { httpProbe } = require('./model-discovery');
    const http = require('http');

    let capturedOpts;
    jest.spyOn(http, 'request').mockImplementation((opts, cb) => {
      capturedOpts = opts;
      const req = { on: jest.fn(), end: jest.fn(), write: jest.fn() };
      setImmediate(() => cb(mockResponse()));
      return req;
    });

    await httpProbe('http://gateway.example.com/v1/models', { method: 'GET', headers: {} }, 1000);

    expect(capturedOpts.agent).toBe(proxyAgent);
    expect(capturedOpts.port).toBe(80);
  });
});
