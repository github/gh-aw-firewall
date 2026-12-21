/**
 * Tests for proxyWebSocket: request validation, proxy configuration errors,
 * and CONNECT tunnel / auth injection.
 *
 * Extracted from server.proxy.test.js.
 */

const http = require('http');
const tls = require('tls');
const { EventEmitter } = require('events');
const { makeRes, setupServerTestEnv } = require('./test-helpers/server-mock-factories');
const { collectLogOutput } = require('./test-helpers/log-test-helpers');

let proxyWebSocket;

setupServerTestEnv(() => {
  ({ proxyWebSocket } = require('./server'));
  return { proxyWebSocket };
});


/** Create a minimal mock socket with write/destroy spies. */
function makeMockSocket() {
  const s = new EventEmitter();
  s.write = jest.fn();
  s.destroy = jest.fn();
  s.pipe = jest.fn(destination => destination);
  s.writable = true;
  s.destroyed = false;
  return s;
}

/** Create a mock HTTP request for a WebSocket upgrade. */
function makeUpgradeReq(overrides = {}) {
  return {
    url: '/v1/responses',
    headers: {
      'upgrade': 'websocket',
      'connection': 'Upgrade',
      'sec-websocket-key': 'test-ws-key==',
      'sec-websocket-version': '13',
      'host': '172.30.0.30',
      ...overrides.headers,
    },
    ...overrides,
  };
}

describe('proxyWebSocket', () => {
  afterEach(() => {
    require('./runtime-model-catalog').clearRuntimeModels();
    jest.restoreAllMocks();
  });

  // ── Request validation ─────────────────────────────────────────────────────

  describe('request validation', () => {
    it('fails explicitly instead of rewriting a model in an opaque WebSocket session', () => {
      require('./runtime-model-catalog').replaceRuntimeModels('copilot', [{
        id: 'available', supportedEndpoints: ['/responses'],
      }]);
      const req = makeUpgradeReq({ url: '/v1/responses?model=unavailable' });
      const socket = makeMockSocket();
      proxyWebSocket(req, socket, Buffer.alloc(0), 'api.githubcopilot.com', {}, 'copilot');
      expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('model_recovery_requires_http'));
      expect(socket.destroy).toHaveBeenCalled();
      expect(req.url).toBe('/v1/responses?model=unavailable');
    });

    it('rejects a non-WebSocket upgrade (e.g. h2c) with 400', () => {
      const socket = makeMockSocket();
      proxyWebSocket(makeUpgradeReq({ headers: { 'upgrade': 'h2c' } }), socket, Buffer.alloc(0), 'api.openai.com', {}, 'openai');
      expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 400 Bad Request'));
      expect(socket.destroy).toHaveBeenCalled();
    });

    it('rejects an upgrade with no Upgrade header with 400', () => {
      const socket = makeMockSocket();
      const req = makeUpgradeReq();
      delete req.headers['upgrade'];
      proxyWebSocket(req, socket, Buffer.alloc(0), 'api.openai.com', {}, 'openai');
      expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 400 Bad Request'));
      expect(socket.destroy).toHaveBeenCalled();
    });

    it('rejects an absolute URL with 400 (SSRF prevention)', () => {
      const socket = makeMockSocket();
      proxyWebSocket(makeUpgradeReq({ url: 'https://evil.com/v1/responses' }), socket, Buffer.alloc(0), 'api.openai.com', {}, 'openai');
      expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 400 Bad Request'));
      expect(socket.destroy).toHaveBeenCalled();
    });

    it('rejects a protocol-relative URL with 400 (SSRF prevention)', () => {
      const socket = makeMockSocket();
      proxyWebSocket(makeUpgradeReq({ url: '//evil.com/v1/responses' }), socket, Buffer.alloc(0), 'api.openai.com', {}, 'openai');
      expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 400 Bad Request'));
      expect(socket.destroy).toHaveBeenCalled();
    });

    it('rejects a null URL with 400', () => {
      const socket = makeMockSocket();
      proxyWebSocket(makeUpgradeReq({ url: null }), socket, Buffer.alloc(0), 'api.openai.com', {}, 'openai');
      expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 400 Bad Request'));
      expect(socket.destroy).toHaveBeenCalled();
    });
  });

  // ── Proxy config errors ────────────────────────────────────────────────────

  describe('proxy configuration errors', () => {
    it('returns 502 when HTTPS_PROXY is not configured', () => {
      const socket = makeMockSocket();
      proxyWebSocket(makeUpgradeReq(), socket, Buffer.alloc(0), 'api.openai.com', {}, 'openai');
      expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 502 Bad Gateway'));
      expect(socket.destroy).toHaveBeenCalled();
    });
  });

  // ── Network tunnel tests (module loaded with HTTPS_PROXY set) ─────────────

  describe('CONNECT tunnel and auth injection', () => {
    let wsProxy;
    let socket, connectReq, tunnel, tlsSocket;

    beforeAll(() => {
      // Re-require server with HTTPS_PROXY so proxyWebSocket uses the proxy URL.
      process.env.HTTPS_PROXY = 'http://127.0.0.1:3128';
      jest.resetModules();
      wsProxy = require('./server').proxyWebSocket;
    });

    afterAll(() => {
      delete process.env.HTTPS_PROXY;
      jest.resetModules();
    });

    afterEach(() => {
      delete process.env.GITHUB_RUN_ID;
      delete process.env.GITHUB_RUN_ATTEMPT;
      require('./request-headers').resetCopilotInteractionIdForTests();
    });

    beforeEach(() => {
      socket = makeMockSocket();
      connectReq = new EventEmitter();
      connectReq.end = jest.fn();
      tunnel = makeMockSocket();
      tlsSocket = new EventEmitter();
      tlsSocket.write = jest.fn();
      tlsSocket.destroy = jest.fn();
      tlsSocket.pipe = jest.fn(destination => destination);
    });

    it('returns 502 when the CONNECT response is not 200', () => {
      jest.spyOn(http, 'request').mockReturnValue(connectReq);
      setImmediate(() => connectReq.emit('connect', { statusCode: 407 }, tunnel));

      wsProxy(makeUpgradeReq(), socket, Buffer.alloc(0), 'api.openai.com', { 'Authorization': 'Bearer key' }, 'openai');

      return new Promise(resolve => setImmediate(() => {
        expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 502 Bad Gateway'));
        expect(socket.destroy).toHaveBeenCalled();
        expect(tunnel.destroy).toHaveBeenCalled();
        resolve();
      }));
    });

    it('returns 502 when the CONNECT request emits an error', () => {
      jest.spyOn(http, 'request').mockReturnValue(connectReq);
      setImmediate(() => connectReq.emit('error', new Error('connection refused')));

      wsProxy(makeUpgradeReq(), socket, Buffer.alloc(0), 'api.openai.com', { 'Authorization': 'Bearer key' }, 'openai');

      return new Promise(resolve => setImmediate(() => {
        expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 502 Bad Gateway'));
        expect(socket.destroy).toHaveBeenCalled();
        resolve();
      }));
    });

    it('returns 502 when TLS handshake fails', () => {
      jest.spyOn(http, 'request').mockReturnValue(connectReq);
      jest.spyOn(tls, 'connect').mockReturnValue(tlsSocket);

      setImmediate(() => {
        connectReq.emit('connect', { statusCode: 200 }, tunnel);
        setImmediate(() => tlsSocket.emit('error', new Error('certificate unknown')));
      });

      wsProxy(makeUpgradeReq(), socket, Buffer.alloc(0), 'api.openai.com', { 'Authorization': 'Bearer key' }, 'openai');

      return new Promise(resolve => {
        tlsSocket.once('error', () => setImmediate(() => {
          expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 502 Bad Gateway'));
          expect(socket.destroy).toHaveBeenCalled();
          resolve();
        }));
      });
    });

    it('injects Authorization header and fixes Host header in the upgrade request', () => {
      jest.spyOn(http, 'request').mockReturnValue(connectReq);
      jest.spyOn(tls, 'connect').mockReturnValue(tlsSocket);

      setImmediate(() => {
        connectReq.emit('connect', { statusCode: 200 }, tunnel);
        setImmediate(() => tlsSocket.emit('secureConnect'));
      });

      wsProxy(makeUpgradeReq(), socket, Buffer.alloc(0), 'api.openai.com', { 'Authorization': 'Bearer secret' }, 'openai');

      return new Promise(resolve => {
        tlsSocket.once('secureConnect', () => setImmediate(() => {
          const upgradeWrite = tlsSocket.write.mock.calls.find(
            c => typeof c[0] === 'string' && c[0].startsWith('GET ')
          );
          expect(upgradeWrite).toBeDefined();
          const upgradeReqStr = upgradeWrite[0];
          expect(upgradeReqStr).toMatch(/Authorization:\s+Bearer\s+\S+/);
          expect(upgradeReqStr).toContain('host: api.openai.com');
          expect(tlsSocket.pipe).toHaveBeenCalledWith(expect.objectContaining({ pipe: expect.any(Function) }));
          expect(socket.pipe).toHaveBeenCalledWith(tlsSocket);
          resolve();
        }));
      });
    });

    it('strips client-supplied auth headers before forwarding', () => {
      jest.spyOn(http, 'request').mockReturnValue(connectReq);
      jest.spyOn(tls, 'connect').mockReturnValue(tlsSocket);

      setImmediate(() => {
        connectReq.emit('connect', { statusCode: 200 }, tunnel);
        setImmediate(() => tlsSocket.emit('secureConnect'));
      });

      const req = makeUpgradeReq({
        headers: {
          'upgrade': 'websocket',
          'authorization': 'Bearer client-supplied',  // must be stripped
          'x-api-key': 'client-api-key',              // must be stripped
          'sec-websocket-key': 'ws-key==',
          'sec-websocket-version': '13',
        },
      });

      wsProxy(req, socket, Buffer.alloc(0), 'api.openai.com', { 'Authorization': 'Bearer injected' }, 'openai');

      return new Promise(resolve => {
        tlsSocket.once('secureConnect', () => setImmediate(() => {
          const upgradeWrite = tlsSocket.write.mock.calls.find(
            c => typeof c[0] === 'string' && c[0].startsWith('GET ')
          );
          expect(upgradeWrite).toBeDefined();
          const upgradeReqStr = upgradeWrite[0];
          expect(upgradeReqStr).not.toContain('client-supplied');
          expect(upgradeReqStr).not.toContain('client-api-key');
          expect(upgradeReqStr).toContain('Bearer injected');
          resolve();
        }));
      });
    });

    it('replaces Codex placeholder auth from the OpenAI adapter in the WSS transport', async () => {
      jest.spyOn(http, 'request').mockReturnValue(connectReq);
      jest.spyOn(tls, 'connect').mockReturnValue(tlsSocket);
      const { createOpenAIAdapter } = require('./providers/openai');
      const adapter = createOpenAIAdapter({ OPENAI_API_KEY: 'test-only-sidecar-key' });
      const placeholder = 'sk-placeholder-for-api-proxy';
      const req = makeUpgradeReq();
      req.headers.authorization = 'Bearer ' + placeholder;
      req.headers['proxy-authorization'] = 'Bearer ' + placeholder;
      req.headers['x-api-key'] = placeholder;

      wsProxy(req, socket, Buffer.alloc(0), adapter.getTargetHost(req),
        adapter.getAuthHeaders(req), adapter.name, adapter.getBasePath(req));
      connectReq.emit('connect', { statusCode: 200 }, tunnel);
      tlsSocket.emit('secureConnect');
      const upgrade = tlsSocket.write.mock.calls.find(
        ([data]) => typeof data === 'string' && data.startsWith('GET ')
      )[0];
      expect(upgrade.startsWith('GET /v1/responses HTTP/1.1\r\n')).toBe(true);
      expect(upgrade).not.toContain(placeholder);
      expect(upgrade).toContain('Authorization: ' + adapter.getAuthHeaders().Authorization);
      expect(upgrade.match(/^authorization:/gim)).toHaveLength(1);
      expect(upgrade).not.toMatch(/^(proxy-authorization|x-api-key):/im);
      expect(upgrade).toContain('host: api.openai.com\r\n');
      expect(http.request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'CONNECT', path: 'api.openai.com:443', host: '127.0.0.1', port: 3128,
      }));
      expect(tls.connect).toHaveBeenCalledWith(expect.objectContaining({
        servername: 'api.openai.com', rejectUnauthorized: true,
      }));
    });

    it('forwards the CONNECT request to the configured Squid proxy host/port', () => {
      let capturedOptions;
      jest.spyOn(http, 'request').mockImplementation((options) => {
        capturedOptions = options;
        return connectReq;
      });

      wsProxy(makeUpgradeReq(), socket, Buffer.alloc(0), 'api.openai.com', {}, 'openai');

      expect(capturedOptions).toBeDefined();
      expect(capturedOptions.method).toBe('CONNECT');
      expect(capturedOptions.path).toBe('api.openai.com:443');
      expect(capturedOptions.host).toBe('127.0.0.1');
      expect(capturedOptions.port).toBe(3128);
    });

    it('CONNECTs to port 80 and skips TLS for an explicit http:// target scheme', () => {
      let capturedOptions;
      jest.spyOn(http, 'request').mockImplementation((options) => {
        capturedOptions = options;
        return connectReq;
      });
      const tlsSpy = jest.spyOn(tls, 'connect');

      setImmediate(() => connectReq.emit('connect', { statusCode: 200 }, tunnel));

      wsProxy(
        makeUpgradeReq(), socket, Buffer.alloc(0), 'gateway.example.com', { 'Authorization': '******' }, 'openai',
        '', { targetScheme: 'http' }
      );

      return new Promise(resolve => setImmediate(() => setImmediate(() => {
        expect(capturedOptions.path).toBe('gateway.example.com:80');
        expect(tlsSpy).not.toHaveBeenCalled();
        const upgradeWrite = tunnel.write.mock.calls.find(
          c => typeof c[0] === 'string' && c[0].startsWith('GET ')
        );
        expect(upgradeWrite).toBeDefined();
        expect(tunnel.pipe).toHaveBeenCalledWith(expect.objectContaining({ pipe: expect.any(Function) }));
        expect(socket.pipe).toHaveBeenCalledWith(tunnel);
        resolve();
      })));
    });

    it('forwards buffered head bytes to the upstream after upgrade', () => {
      jest.spyOn(http, 'request').mockReturnValue(connectReq);
      jest.spyOn(tls, 'connect').mockReturnValue(tlsSocket);

      setImmediate(() => {
        connectReq.emit('connect', { statusCode: 200 }, tunnel);
        setImmediate(() => tlsSocket.emit('secureConnect'));
      });

      const headBytes = Buffer.from([0x81, 0x05, 0x48, 0x65, 0x6c, 0x6c, 0x6f]); // WS text frame: FIN=1, opcode=1, len=5, payload='Hello'
      wsProxy(makeUpgradeReq(), socket, headBytes, 'api.openai.com', { 'Authorization': 'Bearer k' }, 'openai');

      return new Promise(resolve => {
        tlsSocket.once('secureConnect', () => setImmediate(() => {
          const bufWrite = tlsSocket.write.mock.calls.find(c => Buffer.isBuffer(c[0]));
          expect(bufWrite).toBeDefined();
          expect(bufWrite[0]).toEqual(headBytes);
          resolve();
        }));
      });
    });

    it('normalizes Copilot attribution headers in the upgrade request', () => {
      process.env.GITHUB_RUN_ID = '12345';
      process.env.GITHUB_RUN_ATTEMPT = '2';
      jest.spyOn(http, 'request').mockReturnValue(connectReq);
      jest.spyOn(tls, 'connect').mockReturnValue(tlsSocket);

      setImmediate(() => {
        connectReq.emit('connect', { statusCode: 200 }, tunnel);
        setImmediate(() => tlsSocket.emit('secureConnect'));
      });

      const req = makeUpgradeReq({
        headers: {
          'upgrade': 'websocket',
          'connection': 'Upgrade',
          'sec-websocket-key': 'test-ws-key==',
          'sec-websocket-version': '13',
          'X-Interaction-Id': '  ',
          'copilot-integration-id': 'caller-integration',
        },
      });

      wsProxy(req, socket, Buffer.alloc(0), 'api.githubcopilot.com', { 'Copilot-Integration-Id': 'agentic-workflows' }, 'copilot');

      return new Promise(resolve => {
        tlsSocket.once('secureConnect', () => setImmediate(() => {
          const upgradeWrite = tlsSocket.write.mock.calls.find(
            c => typeof c[0] === 'string' && c[0].startsWith('GET ')
          );
          expect(upgradeWrite).toBeDefined();
          const upgradeReqStr = upgradeWrite[0];
          expect(upgradeReqStr).toContain('x-interaction-id: 12345-2');
          expect(upgradeReqStr.match(/^copilot-integration-id:/gim)).toHaveLength(1);
          expect(upgradeReqStr).toContain('copilot-integration-id: caller-integration');
          expect(upgradeReqStr).not.toContain('Copilot-Integration-Id: agentic-workflows');
          resolve();
        }));
      });
    });

    it('omits adapter Copilot attribution headers on non-Copilot upgrade targets', () => {
      jest.spyOn(http, 'request').mockReturnValue(connectReq);
      jest.spyOn(tls, 'connect').mockReturnValue(tlsSocket);

      setImmediate(() => {
        connectReq.emit('connect', { statusCode: 200 }, tunnel);
        setImmediate(() => tlsSocket.emit('secureConnect'));
      });

      wsProxy(
        makeUpgradeReq(),
        socket,
        Buffer.alloc(0),
        'my-resource.openai.azure.com',
        { 'Authorization': '******', 'Copilot-Integration-Id': 'agentic-workflows' },
        'copilot'
      );

      return new Promise(resolve => {
        tlsSocket.once('secureConnect', () => setImmediate(() => {
          const upgradeWrite = tlsSocket.write.mock.calls.find(
            c => typeof c[0] === 'string' && c[0].startsWith('GET ')
          );
          expect(upgradeWrite).toBeDefined();
          const upgradeReqStr = upgradeWrite[0];
          expect(upgradeReqStr).toContain('Authorization: ******');
          expect(upgradeReqStr).not.toMatch(/^Copilot-Integration-Id:/gim);
          expect(upgradeReqStr).not.toMatch(/^x-interaction-id:/gim);
          resolve();
        }));
      });
    });
  });
});

// ── Security guard tests ──────────────────────────────────────────────────────
//
// These tests verify that common and query-model-specific security guards are
// enforced on the WebSocket upgrade path using the shared buildCommonGuardChecks
// factory.
// Guards are triggered by directly calling their apply functions (same
// technique used in guards/*.test.js unit tests).

describe('proxyWebSocket security guards', () => {
  let wsProxy, getGuardChecks;
  let applyMaxRunsInvocation, resetMaxRunsGuardForTests;
  let applyMaxCacheMissesUsage, resetMaxCacheMissesGuardForTests;
  let applyPermissionDenied, resetPermissionDeniedGuardForTests;
  let applyAiCreditsUsage, resetAiCreditsGuardForTests;
  let resetMaxModelMultiplierGuardForTests;

  beforeAll(() => {
    jest.resetModules();
    getGuardChecks = jest.spyOn(require('./guards/current-guard-checks'), 'getCurrentGuardChecks');
    wsProxy = require('./server').proxyWebSocket;
    ({ applyMaxRunsInvocation, resetMaxRunsGuardForTests } = require('./guards/max-runs-guard'));
    ({ applyMaxCacheMissesUsage, resetMaxCacheMissesGuardForTests } = require('./guards/max-cache-misses-guard'));
    ({ applyPermissionDenied, resetPermissionDeniedGuardForTests } = require('./guards/max-permission-denied-guard'));
    ({ applyAiCreditsUsage, resetAiCreditsGuardForTests } = require('./guards/ai-credits-guard'));
    ({ resetMaxModelMultiplierGuardForTests } = require('./guards/max-model-multiplier-guard'));
  });

  afterAll(() => {
    jest.resetModules();
  });

  afterEach(() => {
    delete process.env.AWF_MAX_RUNS;
    delete process.env.AWF_MAX_CACHE_MISSES;
    delete process.env.AWF_MAX_PERMISSION_DENIED;
    delete process.env.AWF_MAX_AI_CREDITS;
    delete process.env.AWF_MAX_MODEL_MULTIPLIER;
    resetMaxRunsGuardForTests();
    resetMaxCacheMissesGuardForTests();
    resetPermissionDeniedGuardForTests();
    resetAiCreditsGuardForTests();
    resetMaxModelMultiplierGuardForTests();
    jest.restoreAllMocks();
  });

  it('shares the max-runs block across upgrades, HTTP and fallback with per-request pricing', () => {
    process.env.AWF_MAX_RUNS = '1';
    applyMaxRunsInvocation(); // consume the single allowed run

    const socket = makeMockSocket();
    const upgrade = makeUpgradeReq();
    wsProxy(upgrade, socket, Buffer.alloc(0), 'api.openai.com', {}, 'openai');

    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 429 Too Many Requests'));
    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('"max_runs_exceeded"'));
    expect(socket.destroy).toHaveBeenCalled();
    expect(getGuardChecks).toHaveBeenLastCalledWith(null, 'openai', {
      catalogue: upgrade.awfCatalogue, runtimeCatalog: upgrade.awfRuntimePricing,
    });

    const { enforceGuards } = require('./proxy-guards');
    const req = { method: 'POST', url: '/v1/responses', awfCatalogue: {}, awfRuntimePricing: {} };
    const res = makeRes();
    expect(enforceGuards({
      req, res, provider: 'openai', requestId: 'quota', startTime: Date.now(),
      body: Buffer.from('{"model":"gpt-4o"}'),
    })).toBe(true);
    expect(res.writeHead).toHaveBeenCalledWith(429, expect.any(Object));
    expect(res.end).toHaveBeenCalledWith(socket.write.mock.calls[1][0]);
    expect(getGuardChecks).toHaveBeenLastCalledWith('gpt-4o', 'openai', {
      catalogue: req.awfCatalogue, runtimeCatalog: req.awfRuntimePricing,
    });

    const { evaluateModelAdmission, ADMISSION_MODES } = require('./model-admission');
    const pricingOptions = { allowMedianEstimate: false };
    expect(evaluateModelAdmission('gpt-4.1', 'openai', {
      mode: ADMISSION_MODES.LIVE, pricingOptions,
    })).toMatchObject({ admitted: false, code: 'max_runs_exceeded' });
    expect(getGuardChecks).toHaveBeenLastCalledWith('gpt-4.1', 'openai', pricingOptions);
  });

  it('blocks with 403 when max-cache-misses limit is exceeded', () => {
    process.env.AWF_MAX_CACHE_MISSES = '1';
    applyMaxCacheMissesUsage({ input_tokens: 100, cache_read_tokens: 0 });

    const socket = makeMockSocket();
    wsProxy(makeUpgradeReq(), socket, Buffer.alloc(0), 'api.openai.com', {}, 'openai');

    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 403 Forbidden'));
    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('"max_cache_misses_exceeded"'));
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('blocks with 403 when permission-denied limit is exceeded', () => {
    process.env.AWF_MAX_PERMISSION_DENIED = '1';
    applyPermissionDenied(); // consume the single allowed denial

    const socket = makeMockSocket();
    wsProxy(makeUpgradeReq(), socket, Buffer.alloc(0), 'api.openai.com', {}, 'openai');

    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 403 Forbidden'));
    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('"permission_denied_limit_exceeded"'));
    expect(socket.destroy).toHaveBeenCalled();
  });

  it.each(['/v1/responses', '/v1/responses?model=bogus'])(
    'blocks with 403 when ai-credits limit is exceeded for %s', url => {
      process.env.AWF_MAX_AI_CREDITS = '0.000001'; // tiny cap — any real usage will exceed it
      applyAiCreditsUsage({ input_tokens: 1_000_000, output_tokens: 1_000_000 }, 'gpt-5-mini', 'openai');

      const socket = makeMockSocket();
      wsProxy(makeUpgradeReq({ url }), socket, Buffer.alloc(0), 'api.openai.com', {}, 'openai');

      expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 403 Forbidden'));
      expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('"ai_credits_limit_exceeded"'));
      expect(socket.destroy).toHaveBeenCalled();
    },
  );

  it.each([undefined, '10'])(
    'warns and allows an estimated WebSocket query model with maxAiCredits=%s', max => {
      if (max === undefined) delete process.env.AWF_MAX_AI_CREDITS;
      else process.env.AWF_MAX_AI_CREDITS = max;

      const { lines } = collectLogOutput();
      const socket = makeMockSocket();
      wsProxy(makeUpgradeReq({ url: '/v1/responses?model=bogus' }), socket, Buffer.alloc(0), 'api.openai.com', {}, 'copilot');

      expect(socket.write).not.toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 400 Bad Request'));
      expect(lines).toEqual(expect.arrayContaining([
        expect.objectContaining({ level: 'warn', event: 'estimated_model_ai_credits_pricing', basis: 'backend' }),
      ]));
      // No upstream proxy is configured here; reaching this error proves the guards passed.
      expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 502 Bad Gateway'));
    },
  );

  it('rejects an unverifiable Copilot auto WebSocket model multiplier', () => {
    process.env.AWF_MAX_MODEL_MULTIPLIER = '1';

    const socket = makeMockSocket();
    wsProxy(makeUpgradeReq({ url: '/v1/responses?model=auto' }), socket, Buffer.alloc(0), 'api.openai.com', {}, 'copilot');

    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 400 Bad Request'));
    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('"model_multiplier_cap_unverifiable"'));
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('allows the upgrade when no guards are triggered', () => {
    // No guard env vars set and no usage applied — all guards pass.
    // Without HTTPS_PROXY the upgrade will fail with 502, but the key point is
    // that it gets past the guard checks (no 429/403 is written).
    const socket = makeMockSocket();
    wsProxy(makeUpgradeReq(), socket, Buffer.alloc(0), 'api.openai.com', {}, 'openai');

    const guardStatuses = ['HTTP/1.1 429', 'HTTP/1.1 403 Forbidden'];
    for (const status of guardStatuses) {
      expect(socket.write).not.toHaveBeenCalledWith(expect.stringContaining(status));
    }
    // The 502 from missing HTTPS_PROXY confirms we got past the guards.
    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('HTTP/1.1 502 Bad Gateway'));
  });
});
