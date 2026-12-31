'use strict';

jest.mock('./guards/current-guard-checks', () => ({ getCurrentGuardChecks: jest.fn() }));
jest.mock('./blocked-request-diagnostics', () => ({ writeBlockedRequestDiag: jest.fn() }));

const { getCurrentGuardChecks } = require('./guards/current-guard-checks');
const { enforceGuards } = require('./proxy-guards');
const { makeReq, makeRes } = require('./test-helpers/server-mock-factories');

describe('HTTP guard descriptor local fallback deferral', () => {
  beforeEach(() => {
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it.each([
    ['new event with accepting predicate', 'new_deferrable_guard', true, true, false],
    ['new event with rejecting predicate', 'new_deferrable_guard', false, true, true],
    ['new event without predicate', 'new_deferrable_guard', undefined, true, true],
    ['legacy event without predicate', 'retired_model', undefined, true, true],
    ['missing fallback', 'new_deferrable_guard', true, undefined, true],
    ['different provider', 'new_deferrable_guard', true, { provider: 'anthropic', model: 'gpt-4o' }, true],
    ['different model', 'new_deferrable_guard', true, { provider: 'openai', model: 'gpt-4.1' }, true],
  ])('%s', (_name, eventName, canDefer, fallback, expectedBlocked) => {
    const block = { model: 'gpt-4o', reason: 'fixture_rejection' };
    const error = { error: { type: eventName, reason: block.reason } };
    const guard = {
      block,
      isBlocked: value => !!value,
      statusCode: 403,
      eventName,
      buildError: jest.fn(() => error),
      buildLogFields: value => ({ model: value.model, reason: value.reason }),
      ...(canDefer === undefined ? {} : {
        canDeferForLocalFallback: jest.fn(() => canDefer),
      }),
    };
    getCurrentGuardChecks.mockReturnValue([guard]);
    const req = makeReq('/v1/chat/completions');
    if (fallback) {
      req.awfLocalFallbackState = fallback === true
        ? { provider: 'openai', model: 'gpt-4o' }
        : fallback;
    }
    const res = makeRes();

    expect(enforceGuards({
      body: Buffer.from('{"model":"gpt-4o","messages":[]}'),
      provider: 'openai', req, res, requestId: 'descriptor-test', startTime: Date.now(),
    })).toBe(expectedBlocked);

    if (expectedBlocked) {
      expect(res.writeHead).toHaveBeenCalledWith(403, expect.objectContaining({
        'Content-Type': 'application/json', 'X-Request-ID': 'descriptor-test',
      }));
      expect(guard.buildError).toHaveBeenCalledWith(block);
      expect(res.end).toHaveBeenCalledWith(JSON.stringify(error));
    } else {
      expect(res.writeHead).not.toHaveBeenCalled();
      expect(res.end).not.toHaveBeenCalled();
      expect(guard.buildError).not.toHaveBeenCalled();
    }
    if (guard.canDeferForLocalFallback) {
      if (fallback === true) {
        expect(guard.canDeferForLocalFallback).toHaveBeenCalledWith(block);
      } else {
        expect(guard.canDeferForLocalFallback).not.toHaveBeenCalled();
      }
    }
  });
});
