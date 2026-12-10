'use strict';

const {
  SELECTOR_ENDPOINT_PROTOCOLS,
  normalizeRoutingAllowNoEffort,
  normalizeRoutingEffortOverride,
  normalizeRoutingEndpoints,
  normalizeRoutingSupportedEfforts,
} = require('./routing-candidates');
const { isValidSubagentRole } = require('./routing-contract');
const { RoutingError } = require('./routing-errors');

const SELECTOR_OBJECTIVES = Object.freeze(['default', 'balanced', 'economy', 'robust', 'auto']);
const VALID_ENDPOINTS = Object.freeze(Object.keys(SELECTOR_ENDPOINT_PROTOCOLS));
const VALID_OBJECTIVE_SET = new Set(SELECTOR_OBJECTIVES);
const SELECT_MODEL_ALLOWED_KEYS = new Set([
  'provider',
  'endpoints',
  'candidate_models',
  'supported_efforts',
  'allow_no_effort',
  'effort_override',
  'objective',
  'role',
]);

const MAX_PROVIDER_LENGTH = 64;
const MAX_CANDIDATE_MODEL_PATTERNS = 64;
const MAX_CANDIDATE_MODEL_PATTERN_LENGTH = 128;
const MAX_SELECT_MODEL_BODY_BYTES = 16 * 1024;
const SELECT_MODEL_BODY_READ_TIMEOUT_MS = 5_000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

class SelectModelValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SelectModelValidationError';
    this.statusCode = 400;
    this.type = 'invalid_request_error';
  }
}

function runRoutingValidator(fn) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof RoutingError) {
      throw new SelectModelValidationError(error.message);
    }
    throw error;
  }
}

/**
 * Strictly validate a closed-schema POST /select-model request body.
 *
 * @param {unknown} raw
 * @returns {object} Normalized frozen request parameters
 */
function validateSelectModelRequest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SelectModelValidationError('Request body must be a JSON object');
  }

  for (const key of Object.keys(raw)) {
    if (!SELECT_MODEL_ALLOWED_KEYS.has(key)) {
      throw new SelectModelValidationError(`Unknown field: ${key}`);
    }
  }

  if (!Object.hasOwn(raw, 'provider')) {
    throw new SelectModelValidationError('provider is required');
  }
  const provider = raw.provider;
  if (
    typeof provider !== 'string' ||
    provider.length === 0 ||
    provider.length > MAX_PROVIDER_LENGTH ||
    provider.trim() !== provider ||
    CONTROL_CHAR_RE.test(provider)
  ) {
    throw new SelectModelValidationError('provider must be a non-empty string without leading/trailing whitespace');
  }

  if (!Object.hasOwn(raw, 'supported_efforts')) {
    throw new SelectModelValidationError('supported_efforts is required');
  }
  const supportedEfforts = runRoutingValidator(() =>
    normalizeRoutingSupportedEfforts(raw.supported_efforts, 'supported_efforts', { allowEmpty: true }),
  );

  // Default omitted or null endpoints to all supported protocols so omitting an
  // optional filter never drops valid omitted-effort choices on Responses-only models.
  const endpoints = raw.endpoints === undefined || raw.endpoints === null
    ? VALID_ENDPOINTS
    : runRoutingValidator(() => normalizeRoutingEndpoints(raw.endpoints, 'endpoints', {
      allowSelectorEndpoints: true,
    }));

  let candidateModels = null;
  if (raw.candidate_models !== undefined && raw.candidate_models !== null) {
    if (!Array.isArray(raw.candidate_models) || raw.candidate_models.length === 0) {
      throw new SelectModelValidationError('candidate_models must be a non-empty array or null');
    }
    if (raw.candidate_models.length > MAX_CANDIDATE_MODEL_PATTERNS) {
      throw new SelectModelValidationError(
        `candidate_models must contain at most ${MAX_CANDIDATE_MODEL_PATTERNS} patterns`,
      );
    }
    candidateModels = Object.freeze(raw.candidate_models.map((pattern, index) => {
      if (typeof pattern !== 'string' || !pattern.trim()) {
        throw new SelectModelValidationError(`candidate_models[${index}] must be a nonblank string`);
      }
      const trimmed = pattern.trim();
      if (trimmed.length > MAX_CANDIDATE_MODEL_PATTERN_LENGTH) {
        throw new SelectModelValidationError(
          `candidate_models[${index}] must be at most ${MAX_CANDIDATE_MODEL_PATTERN_LENGTH} characters`,
        );
      }
      if (trimmed.includes('${{') || CONTROL_CHAR_RE.test(trimmed)) {
        throw new SelectModelValidationError(`candidate_models[${index}] must be a literal model pattern`);
      }
      return trimmed;
    }));
  }

  const allowNoEffort = runRoutingValidator(() =>
    normalizeRoutingAllowNoEffort(raw.allow_no_effort, 'allow_no_effort'),
  );
  const effortOverride = runRoutingValidator(() =>
    normalizeRoutingEffortOverride(raw.effort_override, 'effort_override'),
  );

  let objective = 'default';
  if (raw.objective !== undefined && raw.objective !== null) {
    if (typeof raw.objective !== 'string' || !VALID_OBJECTIVE_SET.has(raw.objective)) {
      throw new SelectModelValidationError(
        `objective must be one of: ${SELECTOR_OBJECTIVES.join(', ')}`,
      );
    }
    objective = raw.objective;
  }

  let role = null;
  if (raw.role !== undefined && raw.role !== null) {
    if (!isValidSubagentRole(raw.role)) {
      throw new SelectModelValidationError(
        'role must be a valid sub-agent role identifier and cannot be "main"',
      );
    }
    role = raw.role;
  }

  return Object.freeze({
    provider,
    endpoints,
    candidateModels,
    supportedEfforts,
    allowNoEffort,
    effortOverride,
    objective,
    role,
  });
}

module.exports = {
  MAX_CANDIDATE_MODEL_PATTERNS,
  MAX_CANDIDATE_MODEL_PATTERN_LENGTH,
  MAX_SELECT_MODEL_BODY_BYTES,
  SELECTOR_OBJECTIVES,
  SELECT_MODEL_BODY_READ_TIMEOUT_MS,
  SelectModelValidationError,
  runRoutingValidator,
  validateSelectModelRequest,
};
