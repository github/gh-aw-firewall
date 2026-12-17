'use strict';

const { WebSocketUsageAccumulator } = require('./websocket-usage-accumulator');
const { normalizeUsage } = require('./token-parsers');

test.each([
  ['a', 'a', false],
  ['a', 'b', true],
  [undefined, undefined, false],
])('tracks response boundaries from %s to %s', (startId, endId, multiple) => {
  const state = new WebSocketUsageAccumulator();
  state.addMessage(JSON.stringify({ type: 'response.created', response: { id: startId } }));
  state.addMessage(JSON.stringify({ type: 'response.completed', response: { id: endId } }));
  expect(state.multipleResponses).toBe(multiple);
  state.addMessage(JSON.stringify({ type: 'response.completed', response: {} }));
  expect(state.multipleResponses).toBe(true);
});

test('keeps the first model and peak cache reads while later usage overrides earlier fields', () => {
  const state = new WebSocketUsageAccumulator();
  for (const [model, cached] of [['first', 20], ['second', 0]]) {
    state.addMessage(JSON.stringify({
      type: 'response.completed',
      response: {
        model,
        usage: { input_tokens: 100, output_tokens: 10, prompt_tokens_details: { cached_tokens: cached } },
      },
    }));
  }
  expect(state.model).toBe('first');
  expect(state.observedCacheReadTokens).toBe(20);
  expect(normalizeUsage(state.usage).cache_read_tokens).toBe(0);
});
