'use strict';

const { observeSseData } = require('./routing-observation-sse');

function state(requested = '/responses', upstream = requested, selectedModel = true) {
  return {
    telemetry: { requested_endpoint: requested, upstream_endpoint: upstream },
    selectedModel,
    upstreamCompleted: false,
    upstreamTerminated: false,
    sseFailed: false,
  };
}

describe('routing SSE classification', () => {
  it.each(['response.completed', 'message_stop'])('recognizes %s as terminal success', type => {
    const current = state();
    observeSseData(current, JSON.stringify({ type }));
    expect(current).toMatchObject({ upstreamCompleted: true, upstreamTerminated: true, sseFailed: false });
  });

  it('recognizes incomplete responses as terminal but not successful', () => {
    const current = state();
    observeSseData(current, '{"type":"response.incomplete"}');
    expect(current).toMatchObject({ upstreamCompleted: false, upstreamTerminated: true });
  });

  it('only treats the chat sentinel and translated usage-only chunks as chat success', () => {
    const responses = state();
    observeSseData(responses, '[DONE]');
    observeSseData(responses, '{"usage":{"total_tokens":1}}');
    expect(responses).toMatchObject({ upstreamCompleted: false, upstreamTerminated: false });

    const translated = state('/responses', '/chat/completions');
    observeSseData(translated, '{"choices":[{}],"usage":{"total_tokens":1}}');
    expect(translated.upstreamCompleted).toBe(false);
    observeSseData(translated, '{"choices":[],"usage":{"total_tokens":1}}');
    expect(translated).toMatchObject({ upstreamCompleted: true, upstreamTerminated: true });

    const chat = state('/chat/completions');
    observeSseData(chat, '[DONE]');
    expect(chat).toMatchObject({ upstreamCompleted: true, upstreamTerminated: true });
  });

  it('records the first provider error but only counts selected-model failures', () => {
    const current = state();
    observeSseData(current, 'invalid');
    observeSseData(current, '{"type":"response.failed","response":{"error":{"code":"first"}}}');
    observeSseData(current, '{"error":{"code":"second"}}');
    expect(current).toMatchObject({
      sseFailed: true, failureCode: 'first', errorFields: { error_code: 'first' },
    });
    const deviated = state('/responses', '/responses', false);
    observeSseData(deviated, '{"error":{"code":"unavailable"}}');
    expect(deviated).toMatchObject({ sseFailed: true, errorFields: { error_code: 'unavailable' } });
    expect(deviated.failureCode).toBeUndefined();
  });
});
