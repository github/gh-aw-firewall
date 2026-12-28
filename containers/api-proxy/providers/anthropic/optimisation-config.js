'use strict';

function parseAnthropicOptimisationConfig(env) {
  const autoCache = (env.AWF_ANTHROPIC_AUTO_CACHE === '1' || env.AWF_ANTHROPIC_AUTO_CACHE === 'true');
  const rawTailTtl = (env.AWF_ANTHROPIC_CACHE_TAIL_TTL || '').trim();
  const cacheTailTtl = (rawTailTtl === '1h' || rawTailTtl === '5m') ? rawTailTtl : '5m';
  const rawDropTools = (env.AWF_ANTHROPIC_DROP_TOOLS || '').trim();
  const dropTools = rawDropTools ? rawDropTools.split(',').map(s => s.trim()).filter(Boolean) : [];
  const stripAnsi = autoCache || env.AWF_ANTHROPIC_STRIP_ANSI === '1' || env.AWF_ANTHROPIC_STRIP_ANSI === 'true';
  const transformFile = (env.AWF_ANTHROPIC_TRANSFORM_FILE || '').trim() || undefined;

  return { autoCache, cacheTailTtl, dropTools, stripAnsi, transformFile };
}

module.exports = { parseAnthropicOptimisationConfig };
