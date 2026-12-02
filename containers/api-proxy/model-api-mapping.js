'use strict';

/**
 * AWF API Proxy — Model-to-API Endpoint Mapping
 *
 * Loads the model-api-mapping.json reference file and exposes it for
 * the /reflect management endpoint and the routing eligibility catalogue.
 *
 * Maintained routing metadata informs model eligibility and candidate
 * construction. Consumers can also query /reflect for model endpoint details.
 */

const fs = require('fs');
const path = require('path');

/**
 * Paths to search for the mapping file, in priority order.
 * The first path that exists wins.
 */
const MAPPING_FILE_SEARCH_PATHS = [
  // Injected via env var (e.g. in CI or Docker)
  process.env.AWF_MODEL_API_MAPPING_PATH,
  // Relative to the api-proxy container directory
  path.join(__dirname, 'model-api-mapping.json'),
  // Relative to the repo root (local dev)
  path.join(__dirname, '../../docs/model-api-mapping.json'),
];

let _mapping = null;
let _loadError = null;

/**
 * Attempt to load the model-api-mapping.json from the search paths.
 * Called once at module load time. Safe to call again to reload.
 */
function loadMapping() {
  for (const filePath of MAPPING_FILE_SEARCH_PATHS) {
    if (!filePath) continue;
    try {
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, 'utf8');
        _mapping = JSON.parse(raw);
        _loadError = null;
        return;
      }
    } catch (err) {
      _loadError = err.message;
    }
  }
  // Not found in any search path — this is fine, mapping is optional
  _mapping = null;
  if (!_loadError) {
    _loadError = 'model-api-mapping.json not found in search paths';
  }
}

// Load on first require
loadMapping();

/**
 * Get the loaded mapping object, or null if not available.
 * @returns {object|null}
 */
function getModelApiMapping() {
  return _mapping;
}

/**
 * Look up the supported endpoints for a given model string.
 * Returns the matching entry or null if no match is found.
 *
 * @param {string} model - Model identifier (e.g. "gpt-5.5", "claude-sonnet-4-6")
 * @param {string} [provider] - Optional provider hint ("openai" or "anthropic")
 * @returns {{ family: string, endpoints: string[], notes: string } | null}
 */
function lookupModelEndpoints(model, provider) {
  if (!_mapping || !model) return null;

  const providers = provider
    ? [_mapping.providers[provider]].filter(Boolean)
    : Object.values(_mapping.providers || {});

  for (const prov of providers) {
    if (!prov || !Array.isArray(prov.models)) continue;
    // Exact reviewed protocols supplement legacy family mappings, never broaden them.
    const protocols = provider && prov.modelProtocols && Object.hasOwn(prov.modelProtocols, model)
      ? prov.modelProtocols[model] : undefined;
    const supported = (protocols || []).filter(item => item.support.state === 'supported')
      .map(item => item.protocol);
    for (const entry of prov.models) {
      if (!entry.patterns) continue;
      for (const pattern of entry.patterns) {
        if (matchesGlobPattern(model, pattern)) {
          return {
            family: entry.family,
            endpoints: [...new Set([...entry.endpoints, ...supported])],
            notes: entry.notes || '',
            ...(protocols ? { protocols } : {}),
          };
        }
      }
    }
    if (protocols) return {
      family: model, endpoints: supported, protocols, notes: 'Exact provider-qualified protocol evidence.',
    };
  }
  return null;
}

function isNativeMaintainedEndpointScope(provider, scope) {
  const channel = provider === 'copilot' ? 'copilot-api' : 'native-api';
  return scope?.deployment === undefined && (scope?.channel === undefined || scope.channel === channel);
}

function lookupExactModelEndpoints(model, provider) {
  if (!_mapping || !model || !provider) return null;
  const prov = _mapping.providers?.[provider];
  if (!prov || !prov.modelProtocols || !Object.hasOwn(prov.modelProtocols, model)) return null;
  const protocols = prov.modelProtocols[model];
  if (!Array.isArray(protocols)) return null;
  const supported = protocols
    .filter(item => item?.support?.state === 'supported')
    .map(item => item.protocol);
  const contextWindowTokens = prov.modelContextWindows?.[model];
  return {
    family: model,
    endpoints: supported,
    protocols,
    ...(Number.isInteger(contextWindowTokens) ? { contextWindowTokens } : {}),
    notes: 'Exact provider-qualified protocol evidence.',
  };
}

function lookupExactModelProtocolToolCalls(model, provider, protocol) {
  const exact = lookupExactModelEndpoints(model, provider);
  if (!exact || !protocol) return 'unknown';
  const mappingProtocol = protocol === 'chat-completions'
    ? 'chat_completions'
    : (protocol === 'generate-content' ? 'generate_content' : protocol);
  const fact = exact.protocols.find(
    item => item?.protocol === mappingProtocol && item?.support?.state === 'supported',
  );
  return fact?.features?.tool_calls?.state || 'unknown';
}

function lookupModelProtocol(model, provider, protocol) {
  const records = _mapping?.providers?.[provider]?.modelProtocols;
  const fact = records && Object.hasOwn(records, model)
    ? records[model].find(item => item.protocol === protocol) : undefined;
  return fact || { protocol, support: { state: 'unknown' } };
}

function lookupModelRoutingMetadata(model, provider) {
  if (!_mapping || !model || !provider) return null;
  const providerMapping = _mapping.providers?.[provider];
  if (!providerMapping || !Array.isArray(providerMapping.models)) return null;

  const matching = providerMapping.models
    .filter(entry => entry.routing)
    .flatMap(entry => (entry.routingPatterns || entry.patterns || [])
      .filter(pattern => matchesGlobPattern(model, pattern))
      .map(pattern => ({ entry, pattern })))
    .sort((left, right) => right.pattern.length - left.pattern.length);
  const entry = matching[0]?.entry;
  const routing = entry?.routing;
  if (!routing) return null;

  return {
    family: entry.family,
    endpoints: [...entry.endpoints],
    reasoningEfforts: [...routing.reasoningEfforts],
    ...(routing.contextWindowTokens === undefined ? {} : { contextWindowTokens: routing.contextWindowTokens }),
    ...(routing.reasoningMode === undefined ? {} : { reasoningMode: routing.reasoningMode }),
    ...(routing.defaultEffort === undefined ? {} : { defaultEffort: routing.defaultEffort }),
  };
}

const AGENT_MAPPING_ENDPOINTS = new Set(['chat_completions', 'responses', 'messages', 'generate_content']);

function hasExactModelEndpointEvidence(model, provider) {
  const exact = lookupExactModelEndpoints(model, provider);
  return Array.isArray(exact?.endpoints) &&
    exact.endpoints.some(endpoint => AGENT_MAPPING_ENDPOINTS.has(endpoint));
}

function isFamilyPatternOnlyEndpoint(model, provider) {
  if (!model || !provider) return false;
  return lookupModelEndpoints(model, provider) !== null && !hasExactModelEndpointEvidence(model, provider);
}

/**
 * Simple glob matching: supports trailing `*` wildcard only.
 * @param {string} value
 * @param {string} pattern
 * @returns {boolean}
 */
function matchesGlobPattern(value, pattern) {
  if (pattern.endsWith('*')) {
    return value.startsWith(pattern.slice(0, -1));
  }
  return value === pattern;
}

/**
 * Get the reflect-friendly summary for inclusion in /reflect response.
 * @returns {{ available: boolean, last_updated: string|null, providers: string[], error: string|null }}
 */
function getModelApiMappingReflect() {
  if (!_mapping) {
    return {
      available: false,
      last_updated: null,
      providers: [],
      error: _loadError,
    };
  }
  return {
    available: true,
    last_updated: _mapping.lastUpdated || null,
    providers: Object.keys(_mapping.providers || {}),
    models: _mapping.providers,
    error: null,
  };
}

module.exports = {
  getModelApiMapping,
  getModelApiMappingReflect,
  hasExactModelEndpointEvidence,
  isNativeMaintainedEndpointScope,
  isFamilyPatternOnlyEndpoint,
  lookupExactModelEndpoints,
  lookupExactModelProtocolToolCalls,
  lookupModelEndpoints,
  lookupModelProtocol,
  lookupModelRoutingMetadata,
  loadMapping,
  matchesGlobPattern,
};
