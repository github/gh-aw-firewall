'use strict';

jest.mock('./model-eligibility', () => ({ isModelEligible: jest.fn() }));
jest.mock('./model-recovery', () => ({
  getFallbackSource: jest.fn(),
  recoveryRecords: jest.fn(),
  protocolForUrl: jest.fn(),
}));

const { isModelEligible } = require('./model-eligibility');
const { getFallbackSource, recoveryRecords, protocolForUrl } = require('./model-recovery');
const { createRecoveryPermission, getAttemptRecoveryEligibility } = require('./attempt-recovery-eligibility');

beforeEach(() => {
  jest.resetAllMocks();
  isModelEligible.mockReturnValue(true);
  getFallbackSource.mockImplementation((_provider, _req, chain) => (
    Array.isArray(chain) && chain.length > 0 ? 'explicit' : 'none'
  ));
  protocolForUrl.mockReturnValue('chat-completions');
  recoveryRecords.mockReturnValue([{ id: 'next' }]);
});

function setup(overrides = {}, chain = ['next']) {
  const context = {
    body: Buffer.from('{"model":"first"}'), upstreamPath: '/v1/chat/completions',
    provider: 'openai', req: { url: '/v1/chat/completions' }, ...overrides,
  };
  const getFallbackModels = jest.fn(() => chain);
  return { context, getFallbackModels };
}

test('permission requires native model eligibility before consulting the external policy', () => {
  const req = {};
  const policy = jest.fn(() => true);
  const isPermitted = createRecoveryPermission(req, policy);
  isModelEligible.mockReturnValue(false);
  expect(isPermitted('next', 'anthropic')).toBe(false);
  expect(isModelEligible).toHaveBeenCalledWith('next', 'anthropic', req, { inputMode: 'native' });
  expect(policy).not.toHaveBeenCalled();

  isModelEligible.mockReturnValue(true);
  expect(isPermitted('next', 'anthropic')).toBe(true);
  expect(policy).toHaveBeenCalledWith('next', 'anthropic', req);
  policy.mockReturnValue(false);
  expect(isPermitted('next', 'anthropic')).toBe(false);
});

test('native eligibility remains mandatory without an external policy', () => {
  const isPermitted = createRecoveryPermission({});
  expect(isPermitted('next', 'openai')).toBe(true);
  isModelEligible.mockReturnValue(false);
  expect(isPermitted('next', 'openai')).toBe(false);
});

test.each([
  { awfScopedAuto: true },
  { awfTrustedService: true },
  { awfRequestContext: { purpose: 'routing_classification' } },
])('internal request %j is excluded before reading recovery configuration', req => {
  const { context, getFallbackModels } = setup({ req });
  expect(getAttemptRecoveryEligibility(context, { getFallbackModels })).toBeNull();
  expect(getFallbackModels).not.toHaveBeenCalled();
  expect(getFallbackSource).not.toHaveBeenCalled();
});

test('explicit chains suppress automatic recovery even when automatic recovery is enabled', () => {
  const { context, getFallbackModels } = setup();
  expect(getAttemptRecoveryEligibility(context, { getFallbackModels })).toEqual({
    fallbackSource: 'explicit',
    chain: ['next'], automaticRecovery: false,
    current: { model: 'first', location: 'body' },
    attempted: [{ provider: 'openai', model: 'first' }],
  });
  expect(getFallbackSource).toHaveBeenCalledWith('openai', context.req, ['next']);
});

test.each([
  { source: 'none', protocol: 'chat-completions', records: [{ id: 'next' }], eligible: false },
  { source: 'automatic', protocol: null, records: [{ id: 'next' }], eligible: false },
  { source: 'automatic', protocol: 'chat-completions', records: [], eligible: false },
  { source: 'automatic', protocol: 'chat-completions', records: [{ id: 'next' }], eligible: true },
])('automatic-only eligibility requires automatic source, protocol and records: %j', ({
  source, protocol, records, eligible,
}) => {
  getFallbackSource.mockReturnValue(source);
  protocolForUrl.mockReturnValue(protocol);
  recoveryRecords.mockReturnValue(records);
  const { context, getFallbackModels } = setup({}, []);
  const result = getAttemptRecoveryEligibility(context, { getFallbackModels });
  expect(Boolean(result)).toBe(eligible);
  if (eligible) {
    expect(result.fallbackSource).toBe('automatic');
    expect(result.automaticRecovery).toBe(true);
    expect(recoveryRecords).toHaveBeenCalledWith('openai', context.req);
  }
});

test('recovery requires a model in either the body or the upstream path', () => {
  const { context, getFallbackModels } = setup({ body: Buffer.from('{}') });
  expect(getAttemptRecoveryEligibility(context, { getFallbackModels })).toBeNull();
  context.upstreamPath = '/v1/models/first:generateContent';
  expect(getAttemptRecoveryEligibility(context, { getFallbackModels }).current).toEqual({
    model: 'first', location: 'path',
  });
});

test('explicit attempted models take precedence over request recovery history', () => {
  const history = [{ provider: 'copilot', model: 'original' }];
  const { context, getFallbackModels } = setup({
    attemptedModels: ['first', { provider: 'anthropic', model: 'second' }],
    req: { url: '/v1/chat/completions', awfRecoveryAttempts: history },
  });
  expect(getAttemptRecoveryEligibility(context, { getFallbackModels }).attempted).toEqual([
    { provider: 'openai', model: 'first' }, { provider: 'anthropic', model: 'second' },
  ]);
  context.attemptedModels = [];
  expect(getAttemptRecoveryEligibility(context, { getFallbackModels }).attempted).toBe(history);
});
