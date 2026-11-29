const { stripRedundantProviderPrefix } = require('./model-utils');
const { splitModelParameters } = require('./model-parameters');

/**
 * Parsing and normalization of model alias configuration.
 */

/**
 * Parse model aliases configuration from a raw JSON string.
 *
 * @param {string|null|undefined} rawConfig - JSON string from AWF_MODEL_ALIASES env var
 * @returns {{ models: Record<string, string[]> } | null} Parsed config or null if invalid/absent
 */
function parseModelAliases(rawConfig) {
  if (!rawConfig) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawConfig);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (!parsed.models || typeof parsed.models !== 'object' || Array.isArray(parsed.models)) return null;

  const aliases = new Map();
  for (const name of Object.keys(parsed.models)) {
    const normalized = name.toLowerCase();
    const previous = aliases.get(normalized);
    if (previous !== undefined) {
      const error = new Error(
        `AWF_MODEL_ALIASES contains case-insensitive alias collision "${previous}" and "${name}"; rename one alias`,
      );
      error.code = 'ambiguous_model_alias';
      throw error;
    }
    aliases.set(normalized, name);
  }

  // Validate structure: each value must be either:
  //   - string[] (legacy alias syntax)
  //   - { patterns: string[], fallback?: boolean } (extended alias syntax)
  for (const [, value] of Object.entries(parsed.models)) {
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry !== 'string') return null;
      }
      continue;
    }

    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (!Array.isArray(value.patterns)) return null;
    for (const entry of value.patterns) {
      if (typeof entry !== 'string') return null;
    }
    if (value.fallback !== undefined && typeof value.fallback !== 'boolean') return null;
  }

  return { models: parsed.models };
}

/**
 * Normalize a raw alias definition into { patterns, fallback } shape.
 * @param {string[]|object} rawAlias
 * @returns {{ patterns: string[], fallback: boolean }}
 */
function resolveAliasDefinition(rawAlias) {
  if (Array.isArray(rawAlias)) {
    return { patterns: rawAlias, fallback: true };
  }
  if (!rawAlias || typeof rawAlias !== 'object' || Array.isArray(rawAlias)) {
    return { patterns: [], fallback: true };
  }
  return {
    patterns: Array.isArray(rawAlias.patterns) ? rawAlias.patterns : [],
    fallback: rawAlias.fallback !== false,
  };
}

/**
 * Report whether an alias map defines a custom `auto` override for Copilot
 * (i.e. an `auto` entry whose patterns do not delegate to Copilot's own `auto`
 * sentinel). Used so explicit custom `apiProxy.models.auto` overrides take
 * precedence normally without special-casing legacy multi-provider lists.
 *
 * @param {Record<string, string[]|object>|null|undefined} aliases
 * @returns {boolean}
 */
function hasCustomCopilotAutoAliasOverride(aliases) {
  if (!aliases || typeof aliases !== 'object') return false;
  const entries = Object.entries(aliases).filter(([name]) => name.toLowerCase() === 'auto');
  if (entries.length !== 1) return false;
  const patterns = resolveAliasDefinition(entries[0][1]).patterns;
  if (patterns.length === 0) return false;
  const copilotApplicable = patterns.filter(pattern => {
    if (typeof pattern !== 'string') return false;
    const slashIdx = pattern.indexOf('/');
    return slashIdx === -1 || pattern.slice(0, slashIdx).toLowerCase() === 'copilot';
  });
  if (copilotApplicable.length === 0) return false;
  return !copilotApplicable.some(
    pattern => splitModelParameters(stripRedundantProviderPrefix(pattern, 'copilot')).baseModel.toLowerCase() === 'auto',
  );
}

module.exports = { parseModelAliases, resolveAliasDefinition, hasCustomCopilotAutoAliasOverride };
