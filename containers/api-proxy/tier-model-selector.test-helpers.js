'use strict';

const http = require('http');

const { createManagementHandlers } = require('./management');
const { createRoutingCatalogue } = require('./routing-catalogue');
const { createRoutingController } = require('./routing-controller');
const { createRoutingError } = require('./routing-errors');
const { createRoutingProviderExecutor } = require('./routing-provider-executor');
const { resetProviderPricingOverlaysForTests } = require('./provider-pricing-overlays');
const { resetMaxModelMultiplierGuardForTests } = require('./guards/max-model-multiplier-guard');
const { resetAiCreditsGuardForTests } = require('./guards/ai-credits-guard');
const { resetMaxRunsGuardForTests } = require('./guards/max-runs-guard');
const { MAX_SELECT_MODEL_BODY_BYTES } = require('./tier-model-selector');

const CONVERSATION = [{ role: 'user', parts: [{ text: 'fix the failing test' }] }];

function createTestServer(handlers) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (!handlers.handleManagementEndpoint(req, res)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        port: address.port,
        close: () => new Promise(done => server.close(done)),
      });
    });
  });
}

function sendHttpRequest(port, { method = 'POST', path = '/select-model', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = typeof body === 'string' || Buffer.isBuffer(body)
      ? body
      : (body !== undefined ? JSON.stringify(body) : undefined);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(raw);
        } catch {
          // leave null
        }
        resolve({ statusCode: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function makeManagementHandlers({
  adapters,
  cachedModels = {},
  routingModelMetadata = {},
  discoveryStates = {},
  waitForProviderDiscovery,
  waitForPricingCatalogue,
  modelPolicy = null,
  selectModelDiscoveryWaitMs = 50,
  selectModelBodyReadTimeoutMs = 500,
  selectModelMaxBodyBytes = MAX_SELECT_MODEL_BODY_BYTES,
  routerClient = null,
  selectModelRouterTimeoutMs,
  getSubagentClassification,
  recordSubagentSelection,
  codingTiers,
} = {}) {
  return createManagementHandlers({
    getAdapters: () => adapters,
    getCachedModels: () => cachedModels,
    getRuntimeModelMetadata: () => ({}),
    getRoutingModelMetadata: () => routingModelMetadata,
    isModelFetchComplete: () => true,
    getProviderDiscoveryState: provider => discoveryStates[provider] ?? 'ready',
    waitForProviderDiscovery: waitForProviderDiscovery || (async provider => discoveryStates[provider] ?? 'ready'),
    ...(waitForPricingCatalogue ? { waitForPricingCatalogue } : {}),
    selectModelDiscoveryWaitMs,
    selectModelBodyReadTimeoutMs,
    selectModelMaxBodyBytes,
    routerClient,
    ...(selectModelRouterTimeoutMs !== undefined ? { selectModelRouterTimeoutMs } : {}),
    ...(getSubagentClassification !== undefined ? { getSubagentClassification } : {}),
    ...(recordSubagentSelection !== undefined ? { recordSubagentSelection } : {}),
    modelPolicy,
    codingTiers,
    getKeyValidationState: () => ({ complete: true, results: {} }),
    getLimiter: () => ({ getAllStatus: () => ({}) }),
    getModelAliases: () => null,
    getModelFallback: () => ({ enabled: false, strategy: 'none' }),
    getEffectiveModelFallback: () => ({}),
    getAiCreditsUsage: () => ({}),
    getMaxRunsUsage: () => ({}),
    getMaxCacheMissesUsage: () => ({}),
    getPermissionDeniedUsage: () => ({}),
  });
}

async function runRoutingControllerFallback({
  provider,
  adapter,
  discoveredModels,
  runtimeModels,
  policy = {},
  candidateModels,
  endpoints,
  supportedEfforts,
  allowNoEffort,
  objective = { goal: 'cost', mode: 'balanced' },
  codingTiers,
}) {
  const catalogue = createRoutingCatalogue({
    getAdapter: name => (name === provider ? adapter : null),
    getDiscoveredModels: name => (name === provider ? discoveredModels : null),
    getRuntimeModels: name => (name === provider ? runtimeModels : null),
  });
  const executor = createRoutingProviderExecutor({
    getAdapter: name => (name === provider ? adapter : null),
    proxyRequest: jest.fn(),
    checkRateLimit: () => false,
  });
  const unavailablePlanner = {
    health: async () => { throw createRoutingError('router_unavailable', 'router down'); },
    capabilities: async () => { throw createRoutingError('router_unavailable', 'router down'); },
    classify: async () => { throw createRoutingError('router_unavailable', 'router down'); },
    route: async () => { throw createRoutingError('router_unavailable', 'router down'); },
  };
  const controller = createRoutingController({
    config: {
      provider,
      objective,
      task: { conversationFile: '/unused' },
      ...(candidateModels ? { candidateModels } : {}),
      ...(endpoints ? { endpoints } : {}),
      ...(supportedEfforts ? { supportedEfforts } : {}),
      ...(allowNoEffort !== undefined ? { allowNoEffort } : {}),
    },
    planner: unavailablePlanner,
    catalogue,
    policy,
    loadConversation: async () => CONVERSATION,
    executor,
    observer: { record: jest.fn() },
    ...(codingTiers ? { codingTiers } : {}),
  });
  return controller.run();
}

function setupTierModelSelectorTests() {
  const savedEnv = {};
  const ENV_KEYS = [
    'AWF_MAX_MODEL_MULTIPLIER',
    'AWF_MODEL_MULTIPLIERS',
    'AWF_DEFAULT_MODEL_MULTIPLIER',
    'AWF_MAX_AI_CREDITS',
    'AWF_DEFAULT_AI_CREDITS_PRICING',
    'AWF_API_PROXY_PROVIDERS',
    'AWF_MAX_RUNS',
  ];

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    resetMaxModelMultiplierGuardForTests();
    resetAiCreditsGuardForTests();
    resetProviderPricingOverlaysForTests();
    resetMaxRunsGuardForTests();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    resetMaxModelMultiplierGuardForTests();
    resetAiCreditsGuardForTests();
    resetProviderPricingOverlaysForTests();
    resetMaxRunsGuardForTests();
    jest.restoreAllMocks();
  });
}

module.exports = {
  CONVERSATION,
  createTestServer,
  sendHttpRequest,
  makeManagementHandlers,
  runRoutingControllerFallback,
  setupTierModelSelectorTests,
};
