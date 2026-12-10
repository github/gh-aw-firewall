'use strict';

function getReflectState(hasMainRouting, failure, selection) {
  if (!hasMainRouting) return null;
  if (failure) return { status: 'failed', failure_code: failure.code, selection: null };
  if (!selection) return { status: 'pending', selection: null };
  const provider = selection.provider || 'copilot';
  const effort = Object.hasOwn(selection.choice, 'effort') ? selection.choice.effort : null;
  return {
    status: 'selected',
    selection: {
      provider,
      model: selection.choice.model,
      wire_model: selection.wire_model,
      effort,
      endpoint: selection.endpoint || (provider === 'anthropic' ? '/v1/messages' : (effort === null ? '/chat/completions' : '/responses')),
    },
  };
}

module.exports = { getReflectState };
