'use strict';

const { createRoutingController } = require('./routing-controller');
const rankFixture = require('./fixtures/routing-options/three-efforts.json');

const CONVERSATION = [{ role: 'user', parts: [{ text: 'add a test' }] }];

function capabilities(models = []) {
  return {
    name: 'gh-aw-router',
    version: '1.0.0',
    routing_profiles: [
      { goal: 'cost', mode: 'economy' },
      { goal: 'cost', mode: 'balanced' },
      { goal: 'cost', mode: 'robust' },
    ],
    execution_catalogue: { models },
  };
}

function snapshot(models, provider = 'copilot') {
  return {
    provider, configured: true, discovery: 'complete', models,
    ...(provider === 'copilot' ? { systemOneUpstreamPath: '/v1/systemone' } : {}),
  };
}

function classifierBody(text) {
  return Buffer.from(JSON.stringify({ output_text: text }), 'utf8');
}

const VALID_CLASSIFICATION = {
  labels: { task_type: 'implement', scope: 'local', task_complexity: 'easy' },
  mode: 'balanced',
};

function createHarness(overrides = {}) {
  const models = overrides.models || [
    { id: 'gpt-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 },
  ];
  const calls = { classify: [], route: [], execute: [], checkBeforePrimary: [] };
  const records = [];
  const planner = {
    health: jest.fn(async () => 204),
    capabilities: jest.fn(async () => capabilities(overrides.catalogueModels || [])),
    classify: jest.fn(async request => {
      calls.classify.push(request);
      return overrides.classifyResponse
        ? overrides.classifyResponse(request)
        : {
          system_prompt: 'classify the task',
          prompt: 'add a test',
          ranked_choices: request.models.map(choice => ({ ...choice })),
        };
    }),
    route: jest.fn(async request => {
      calls.route.push(request);
      if (overrides.routeResponse) return overrides.routeResponse(request);
      return { ranked_choices: [{ ...request.models[0], context_window: undefined }].map(choice => {
        const copy = { id: choice.id, model: choice.model };
        if (Object.hasOwn(choice, 'effort')) copy.effort = choice.effort;
        return copy;
      }) };
    }),
    ...overrides.planner,
  };
  const executor = {
    execute: jest.fn(async request => {
      calls.execute.push(request);
      return overrides.executeResult
        ? overrides.executeResult(calls.execute.length)
        : { statusCode: 200, body: classifierBody(JSON.stringify(VALID_CLASSIFICATION)) };
    }),
    checkBeforePrimary: jest.fn(async request => {
      calls.checkBeforePrimary.push(request);
      if (overrides.checkBeforePrimary) return overrides.checkBeforePrimary(request);
      return undefined;
    }),
    ...overrides.executor,
  };
  const controller = createRoutingController({
    config: {
      provider: overrides.provider || 'copilot',
      objective: { goal: 'cost', mode: 'balanced' },
      task: { conversationFile: '/tmp/conversation.json' },
      ...overrides.config,
    },
    planner,
    catalogue: { getSnapshot: jest.fn(async () => snapshot(models, overrides.provider || 'copilot')) },
    loadConversation: overrides.loadConversation || jest.fn(async () => JSON.parse(JSON.stringify(CONVERSATION))),
    executor,
    observer: { record: record => records.push(record) },
    routerIdentity: overrides.routerIdentity || {},
    ...overrides.dependencies,
  });
  return { controller, planner, executor, calls, records };
}

function replayRank(overrides = {}) {
  const model = (id, efforts) => ({ id, efforts, protocols: ['responses'], contextWindow: 128_000 });
  return createHarness({
    models: [model('model-a', ['low', 'medium', 'high']), model('model-b', ['high']),
      model('model-c', ['medium']), model('outside', ['high'])],
    routeResponse: () => ({ ranked_choices: rankFixture.fullRank }),
    ...overrides,
    config: { candidateModels: ['model-*'], ...overrides.config },
  });
}

module.exports = {
  CONVERSATION,
  VALID_CLASSIFICATION,
  classifierBody,
  createHarness,
  rankFixture,
  replayRank,
  snapshot,
};
