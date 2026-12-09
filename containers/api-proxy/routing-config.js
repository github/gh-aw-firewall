'use strict';

const { createRoutingError } = require('./routing-errors');
const {
  assertValidTopK,
  normalizePolicyList,
  normalizeRoutingAllowNoEffort,
  normalizeRoutingEndpoints,
  normalizeRoutingSupportedEfforts,
} = require('./routing-candidates');

const ROUTING_GOALS = new Set(['cost']);
const ROUTING_MODES = new Set(['economy', 'balanced', 'robust', 'auto']);
const ROUTING_PROVIDERS = new Set(['copilot', 'openai', 'anthropic']);
const MAIN_ONLY_KEYS = [
  'provider',
  'candidateModels',
  'endpoints',
  'supportedEfforts',
  'allowNoEffort',
  'topK',
  'adaptiveSummaryFile',
];

function configurationError(detail) {
  return createRoutingError('routing_configuration_error', detail);
}

function requireClosedObject(value, path, requiredKeys, allowedKeys = requiredKeys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw configurationError(`${path} must be an object`);
  }

  const keys = Object.keys(value);
  const unknown = keys.find(key => !allowedKeys.includes(key));
  if (unknown) {
    throw configurationError(`${path}.${unknown} is not supported`);
  }
  const missing = requiredKeys.find(key => !Object.hasOwn(value, key));
  if (missing) {
    throw configurationError(`${path}.${missing} is required`);
  }
}

function requireNonblankString(value, path) {
  if (typeof value !== 'string' || !value.trim()) {
    throw configurationError(`${path} must be a nonblank string`);
  }
  return value;
}

function parseMainRoutingFields(value) {
  requireClosedObject(value.objective, 'routing.objective', ['goal', 'mode']);
  requireClosedObject(value.task, 'routing.task', ['conversationFile']);

  if (!ROUTING_GOALS.has(value.objective.goal)) {
    throw configurationError('routing.objective.goal is not supported');
  }
  if (!ROUTING_MODES.has(value.objective.mode)) {
    throw configurationError('routing.objective.mode is not supported');
  }
  const provider = value.provider === undefined ? 'copilot' : value.provider;
  if (!ROUTING_PROVIDERS.has(provider)) {
    throw configurationError('routing.provider is not supported');
  }
  let candidateModels;
  if (Object.hasOwn(value, 'candidateModels')) {
    if (!Array.isArray(value.candidateModels) || value.candidateModels.length === 0) {
      throw configurationError('routing.candidateModels must be a non-empty array');
    }
    candidateModels = normalizePolicyList(value.candidateModels, 'routing.candidateModels');
  }
  let endpoints;
  if (Object.hasOwn(value, 'endpoints')) {
    endpoints = normalizeRoutingEndpoints(value.endpoints, 'routing.endpoints');
  }
  let supportedEfforts;
  if (Object.hasOwn(value, 'supportedEfforts')) {
    supportedEfforts = normalizeRoutingSupportedEfforts(value.supportedEfforts, 'routing.supportedEfforts');
  }
  let allowNoEffort;
  if (Object.hasOwn(value, 'allowNoEffort')) {
    allowNoEffort = normalizeRoutingAllowNoEffort(value.allowNoEffort, 'routing.allowNoEffort');
  }
  if (Object.hasOwn(value, 'topK')) assertValidTopK(value.topK);

  return {
    provider,
    ...(candidateModels ? { candidateModels: Object.freeze(candidateModels) } : {}),
    ...(endpoints ? { endpoints } : {}),
    ...(supportedEfforts ? { supportedEfforts } : {}),
    ...(allowNoEffort !== undefined ? { allowNoEffort } : {}),
    ...(value.topK !== undefined ? { topK: value.topK } : {}),
    ...(value.adaptiveSummaryFile !== undefined ? {
      adaptiveSummaryFile: requireNonblankString(value.adaptiveSummaryFile, 'routing.adaptiveSummaryFile'),
    } : {}),
    objective: Object.freeze({
      goal: value.objective.goal,
      mode: value.objective.mode,
    }),
    task: Object.freeze({
      conversationFile: requireNonblankString(
        value.task.conversationFile,
        'routing.task.conversationFile',
      ),
    }),
  };
}

function parseRoutingConfig(raw) {
  if (raw === undefined) return null;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw configurationError('AWF_ROUTING_CONFIG must contain JSON');
  }

  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw configurationError('AWF_ROUTING_CONFIG must contain valid JSON');
  }

  requireClosedObject(
    value,
    'routing',
    [],
    ['objective', 'task', 'subagentsFile', ...MAIN_ONLY_KEYS],
  );

  const hasTask = Object.hasOwn(value, 'task');
  const hasObjective = Object.hasOwn(value, 'objective');
  const hasSubagents = Object.hasOwn(value, 'subagentsFile');
  if (hasTask && !hasObjective) {
    throw configurationError('routing.objective is required');
  }
  if (!hasTask && hasObjective) {
    throw configurationError('routing.task is required');
  }
  if (!hasTask && !hasSubagents) {
    throw configurationError('routing.task or routing.subagentsFile is required');
  }
  if (!hasTask) {
    const mainOnlyKey = MAIN_ONLY_KEYS.find(key => Object.hasOwn(value, key));
    if (mainOnlyKey) {
      throw configurationError(`routing.${mainOnlyKey} requires routing.task`);
    }
  }

  const config = {
    ...(hasTask ? parseMainRoutingFields(value) : {}),
    ...(hasSubagents ? {
      subagentsFile: requireNonblankString(value.subagentsFile, 'routing.subagentsFile'),
    } : {}),
  };
  return Object.freeze(config);
}

module.exports = {
  parseRoutingConfig,
};
