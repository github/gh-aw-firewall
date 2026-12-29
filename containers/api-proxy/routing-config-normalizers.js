'use strict';

const { createRoutingError } = require('./routing-errors');
const {
  ROUTING_ENDPOINT_VALUES,
  SELECTOR_ENDPOINT_VALUES,
  SELECTOR_ENDPOINT_PROTOCOLS,
  ROUTING_SUPPORTED_EFFORTS,
} = require('./routing-constants');

function normalizeUniqueEnumList(value, name, allowedValues) {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0) {
    throw createRoutingError('routing_configuration_error', `${name} must be a non-empty array`);
  }
  const allowed = new Set(allowedValues);
  const seen = new Set();
  const normalized = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string' || !allowed.has(entry)) {
      throw createRoutingError(
        'routing_configuration_error',
        `${name}[${index}] must be one of: ${allowedValues.join(', ')}`,
      );
    }
    if (seen.has(entry)) {
      throw createRoutingError('routing_configuration_error', `${name} must not contain duplicates`);
    }
    seen.add(entry);
    normalized.push(entry);
  }
  return Object.freeze(normalized);
}

function normalizeRoutingEndpoints(value, name = 'routing.endpoints', { allowSelectorEndpoints = false } = {}) {
  return normalizeUniqueEnumList(
    value,
    name,
    allowSelectorEndpoints ? SELECTOR_ENDPOINT_VALUES : ROUTING_ENDPOINT_VALUES,
  );
}

function normalizeRoutingSupportedEfforts(value, name = 'routing.supportedEfforts', { allowEmpty = false } = {}) {
  if (allowEmpty && value === null) return null;
  if (allowEmpty && Array.isArray(value) && value.length === 0) {
    return Object.freeze([]);
  }
  return normalizeUniqueEnumList(value, name, ROUTING_SUPPORTED_EFFORTS);
}

function normalizeRoutingEffortOverride(value, name = 'effort_override') {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !ROUTING_SUPPORTED_EFFORTS.includes(value)) {
    throw createRoutingError(
      'routing_configuration_error',
      `${name} must be one of: ${ROUTING_SUPPORTED_EFFORTS.join(', ')}`,
    );
  }
  return value;
}

function normalizeRoutingAllowNoEffort(value, name = 'routing.allowNoEffort') {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') {
    throw createRoutingError('routing_configuration_error', `${name} must be a boolean`);
  }
  return value;
}

function endpointsToProtocols(endpoints) {
  if (!endpoints) return null;
  return new Set(endpoints.map(endpoint => SELECTOR_ENDPOINT_PROTOCOLS[endpoint]));
}

function normalizePolicyList(value, name) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw createRoutingError('routing_configuration_error', `${name} must be an array or null`);
  }
  if (value.length === 0) return null;
  return value.map((pattern, index) => {
    if (typeof pattern !== 'string' || !pattern.trim()) {
      throw createRoutingError('routing_configuration_error', `${name}[${index}] must be a nonblank string`);
    }
    if (pattern.includes('${{')) {
      throw createRoutingError('routing_configuration_error', `${name}[${index}] must be a literal model pattern`);
    }
    return pattern.trim();
  });
}

module.exports = {
  endpointsToProtocols,
  normalizePolicyList,
  normalizeRoutingAllowNoEffort,
  normalizeRoutingEffortOverride,
  normalizeRoutingEndpoints,
  normalizeRoutingSupportedEfforts,
};
