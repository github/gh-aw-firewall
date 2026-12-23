'use strict';

jest.mock('./model-discovery', () => ({
  ...jest.requireActual('./model-discovery'),
  fetchJson: jest.fn(),
  httpProbe: jest.fn(),
}));
jest.mock('./logging', () => ({ logRequest: jest.fn() }));
// The production clock sleeps through this module; tests must not wait for real.
jest.mock('timers/promises', () => ({ setTimeout: jest.fn().mockResolvedValue(undefined) }));

const fs = require('fs');
const os = require('os');
const path = require('path');
const discovery = require('./model-discovery');
const validation = require('./key-validation');
const { createCopilotAdapter } = require('./providers/copilot');
const { MODEL_LIST_RETRY_DELAY_MS, ensureModelList } = require('./routing-model-list');
const { createProductionRoutingSession } = require('./routing-runtime');

const LIVE_LIST = {
  data: [{
    id: 'gpt-5.3-codex',
    model_picker_enabled: true,
    supported_endpoints: ['/responses'],
    capabilities: {
      type: 'chat',
      supports: { tool_calls: true, reasoning_effort: ['low', 'medium', 'high'] },
      limits: { max_context_window_tokens: 400_000 },
    },
  }],
};
const EMPTY_LIST = { data: [] };

const adapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'test-token' });

/** Run startup with these model list responses in order; `null` is a failed request. */
async function startUp({ lists, probeStatus = 200 }) {
  discovery.httpProbe.mockResolvedValue(probeStatus);
  for (const list of lists) discovery.fetchJson.mockResolvedValueOnce(list);
  await Promise.all([validation.validateApiKeys([adapter]), validation.fetchStartupModels([adapter])]);
}

beforeEach(() => {
  discovery.httpProbe.mockReset();
  discovery.fetchJson.mockReset().mockResolvedValue(null);
  validation.resetKeyValidationState();
  validation.resetModelCacheState();
  validation.configureKeyValidation({ getRegisteredAdapters: () => [adapter] });
});

describe('ensureModelList', () => {
  function ensure(overrides = {}) {
    const clock = {
      now: () => Date.now(),
      setTimer: setTimeout,
      clearTimer: clearTimeout,
      sleep: jest.fn().mockResolvedValue(undefined),
    };
    const options = {
      provider: 'copilot', adapter, clock,
      signal: new AbortController().signal, deadline: Date.now() + 60_000,
      onReloaded: jest.fn(),
      ...overrides,
    };
    return { options, clock: options.clock, done: ensureModelList(options) };
  }

  test('waits briefly, asks once more, and reports the list only after it is in place', async () => {
    await startUp({ lists: [null, LIVE_LIST] });
    const onReloaded = jest.fn(() => expect(validation.cachedModels.copilot).toEqual(['gpt-5.3-codex']));
    const { clock, done } = ensure({ onReloaded });
    await expect(done).resolves.toEqual({ attempts: 2, result: 'loaded' });
    expect(clock.sleep).toHaveBeenCalledWith(MODEL_LIST_RETRY_DELAY_MS, expect.any(AbortSignal));
    expect(onReloaded).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['the first list loaded', { lists: [LIVE_LIST] }, { attempts: 1, result: 'loaded' }],
    ['the credential was rejected', { lists: [null], probeStatus: 401 }, { attempts: 1, result: 'auth_rejected' }],
    ['both requests failed', { lists: [null, null] }, { attempts: 2, result: 'error' }],
    ['both lists were empty', { lists: [EMPTY_LIST, EMPTY_LIST] }, { attempts: 2, result: 'empty' }],
    ['an empty list was followed by a real one', { lists: [EMPTY_LIST, LIVE_LIST] }, { attempts: 2, result: 'loaded' }],
  ])('when %s', async (_name, startup, expected) => {
    await startUp(startup);
    const { options, done } = ensure();
    await expect(done).resolves.toEqual(expected);
    expect(discovery.fetchJson).toHaveBeenCalledTimes(expected.attempts);
    expect(options.onReloaded).toHaveBeenCalledTimes(expected.attempts - 1);
  });

  test('does not ask again once the job is cancelled during the wait', async () => {
    await startUp({ lists: [null] });
    const controller = new AbortController();
    const { done } = ensure({
      signal: controller.signal,
      clock: {
        now: () => Date.now(), setTimer: setTimeout, clearTimer: clearTimeout,
        sleep: (_ms, signal) => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('cancelled')));
          controller.abort();
        }),
      },
    });
    await expect(done).resolves.toEqual({ attempts: 1, result: 'error' });
    expect(discovery.fetchJson).toHaveBeenCalledTimes(1);
  });

  test('stops waiting at the routing deadline and does not report a list that arrives later', async () => {
    await startUp({ lists: [null] });
    let answer;
    discovery.fetchJson.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    const { options, done } = ensure({ deadline: Date.now() + 50 });
    await expect(done).resolves.toEqual({ attempts: 2, result: 'error' });

    answer(LIVE_LIST);
    await new Promise(resolve => setImmediate(resolve));
    expect(validation.cachedModels.copilot).toEqual(['gpt-5.3-codex']);
    expect(options.onReloaded).not.toHaveBeenCalled();
  });

  test('reports nothing for a provider that was never asked', async () => {
    const { done } = ensure({ adapter: createCopilotAdapter({}) });
    await expect(done).resolves.toBeUndefined();
    expect(discovery.fetchJson).not.toHaveBeenCalled();
  });
});

describe('routed startup', () => {
  let directory;
  let savedLogDir;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-model-list-'));
    savedLogDir = process.env.AWF_TOKEN_LOG_DIR;
    process.env.AWF_TOKEN_LOG_DIR = directory;
  });

  afterEach(() => {
    if (savedLogDir === undefined) delete process.env.AWF_TOKEN_LOG_DIR;
    else process.env.AWF_TOKEN_LOG_DIR = savedLogDir;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function route(lists) {
    await startUp({ lists });
    const outputDir = path.join(directory, 'output');
    fs.mkdirSync(outputDir);
    const conversationFile = path.join(directory, 'conversation.json');
    fs.writeFileSync(conversationFile, JSON.stringify([{ role: 'user', parts: [{ text: 'Fix the test.' }] }]));
    const result = await createProductionRoutingSession({
      rawConfig: JSON.stringify({ objective: { goal: 'cost', mode: 'balanced' }, task: { conversationFile } }),
      getAdapter: () => adapter,
      outputDir,
      // Without a router, the pick comes from the model list alone.
      routerTransport: { request() { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); } },
    }).start();
    const records = fs.readFileSync(path.join(directory, 'model-routing.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    return { result, record: records.at(-1) };
  }

  test('starts the agent on a model from a list that loads on the second request', async () => {
    const { result, record } = await route([null, LIVE_LIST]);
    expect(result).toMatchObject({ ok: true, selection: { wire_model: 'gpt-5.3-codex' } });
    expect(record).toMatchObject({ stage: 'selection', model_list_attempts: 2, model_list_result: 'loaded' });
  });

  test('stops with the existing error when both requests fail', async () => {
    const { result, record } = await route([null, null]);
    expect(result).toMatchObject({ ok: false, failure: { code: 'provider_unavailable' } });
    expect(record).toMatchObject({
      stage: 'failure', code: 'provider_unavailable', model_list_attempts: 2, model_list_result: 'error',
    });
  });
});
