/**
 * Parameter suffix handling for model names and resolution results.
 */

function splitModelParameters(model) {
  if (typeof model !== 'string') return { baseModel: model, parameterSuffix: '' };
  const queryIndex = model.indexOf('?');
  if (queryIndex === -1) return { baseModel: model, parameterSuffix: '' };
  return {
    baseModel: model.slice(0, queryIndex),
    parameterSuffix: model.slice(queryIndex),
  };
}

function appendModelParameters(model, parameterSuffix) {
  if (!parameterSuffix || typeof model !== 'string' || model.includes('?')) return model;
  return `${model}${parameterSuffix}`;
}

function applyModelParametersToResolution(resolution, parameterSuffix) {
  if (!resolution || !parameterSuffix) return resolution;
  return {
    ...resolution,
    resolvedModel: appendModelParameters(resolution.resolvedModel, parameterSuffix),
    ...(Array.isArray(resolution.candidates)
      ? { candidates: resolution.candidates.map(candidate => appendModelParameters(candidate, parameterSuffix)) }
      : {}),
  };
}

function extractQueryEffort(parameterSuffix) {
  if (typeof parameterSuffix !== 'string' || !parameterSuffix.startsWith('?')) return null;
  const params = new URLSearchParams(parameterSuffix.slice(1));
  if (!params.has('effort')) return null;
  return params.get('effort');
}

function normalizeEffortProtocol(protocol) {
  if (protocol === 'responses' || protocol === '/responses') return 'responses';
  if (protocol === 'messages' || protocol === '/v1/messages' || protocol === 'anthropic_messages') return 'messages';
  if (
    protocol === 'chat' ||
    protocol === 'chat/completions' ||
    protocol === 'chat-completions' ||
    protocol === 'chat_completions' ||
    protocol === '/chat/completions'
  ) return 'chat';
  return null;
}

function extractBodyEffort(parsed, protocol) {
  if (!parsed || typeof parsed !== 'object') return null;
  const normalized = normalizeEffortProtocol(protocol);
  if (normalized === 'responses') {
    return typeof parsed.reasoning?.effort === 'string' ? parsed.reasoning.effort : null;
  }
  if (normalized === 'messages') {
    return typeof parsed.output_config?.effort === 'string' ? parsed.output_config.effort : null;
  }
  if (normalized === 'chat') {
    return typeof parsed.reasoning_effort === 'string' ? parsed.reasoning_effort : null;
  }
  return null;
}

function applyBodyEffort(parsed, protocol, effort) {
  if (!parsed || typeof parsed !== 'object') return parsed;
  const normalized = normalizeEffortProtocol(protocol);
  if (!normalized) return parsed;
  if (effort === null || effort === undefined) {
    if (normalized === 'responses') {
      if (parsed.reasoning && typeof parsed.reasoning === 'object' && !Array.isArray(parsed.reasoning)) {
        const nextReasoning = { ...parsed.reasoning };
        delete nextReasoning.effort;
        if (Object.keys(nextReasoning).length === 0) delete parsed.reasoning;
        else parsed.reasoning = nextReasoning;
      }
    } else if (normalized === 'messages') {
      if (parsed.output_config && typeof parsed.output_config === 'object' && !Array.isArray(parsed.output_config)) {
        const nextOutputConfig = { ...parsed.output_config };
        delete nextOutputConfig.effort;
        if (Object.keys(nextOutputConfig).length === 0) delete parsed.output_config;
        else parsed.output_config = nextOutputConfig;
      }
    } else if (normalized === 'chat') {
      delete parsed.reasoning_effort;
    }
    return parsed;
  }

  if (normalized === 'responses') {
    const existing = parsed.reasoning && typeof parsed.reasoning === 'object' && !Array.isArray(parsed.reasoning)
      ? parsed.reasoning
      : {};
    parsed.reasoning = { ...existing, effort };
  } else if (normalized === 'messages') {
    const existing = parsed.output_config && typeof parsed.output_config === 'object' && !Array.isArray(parsed.output_config)
      ? parsed.output_config
      : {};
    parsed.output_config = { ...existing, effort };
  } else if (normalized === 'chat') {
    parsed.reasoning_effort = effort;
  }
  return parsed;
}

module.exports = {
  splitModelParameters,
  appendModelParameters,
  applyModelParametersToResolution,
  extractQueryEffort,
  extractBodyEffort,
  applyBodyEffort,
};
