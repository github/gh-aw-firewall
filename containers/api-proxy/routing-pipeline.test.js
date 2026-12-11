'use strict';

const { finalizeReceipt, persistReceipt } = require('./routing-pipeline-receipts');
const { selectRoute } = require('./routing-pipeline-stages');

describe('routing pipeline stages', () => {
  it('does not publish a winner when the deadline expires during its guard', async () => {
    const choice = { id: 'm1', model: 'gpt-test' };
    const clock = { now: jest.fn().mockReturnValue(0) };
    const state = {
      pool: { byId: { m1: { choice, provider: 'openai', wireModel: choice.model, protocol: 'responses' } } },
      route: { ranked_choices: [choice] },
      deadline: 100,
      eligibilityRequest: {},
      stages: { runPhase: operation => operation({}) },
    };
    const executor = { checkBeforePrimary: () => clock.now.mockReturnValue(state.deadline) };

    await expect(selectRoute(state, { executor, clock })).rejects.toMatchObject({ code: 'routing_timeout' });
    expect(state.winner).toBeUndefined();
  });

  it('finalizes the receipt without writing until persistence is requested', () => {
    const state = { adaptiveReceipt: { role: 'ordinary' } };
    const dependencies = { adaptive: {}, writeAdaptiveReceipt: jest.fn() };

    finalizeReceipt(state, dependencies);
    expect(Object.isFrozen(state.adaptiveReceipt)).toBe(true);
    expect(dependencies.writeAdaptiveReceipt).not.toHaveBeenCalled();

    persistReceipt(state, dependencies);
    expect(dependencies.writeAdaptiveReceipt).toHaveBeenCalledWith(state.adaptiveReceipt);
  });
});
