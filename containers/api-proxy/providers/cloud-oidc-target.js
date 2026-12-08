'use strict';

const { getTargetHostname } = require('../proxy-utils');

function targetOrigin(target) {
  if (typeof target !== 'string' || !target.trim()) return null;
  const value = target.trim();
  try {
    const url = new URL(/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(value) ? value : `https://${value}`);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function matchesTargetOrigin(target, configuredTarget) {
  const origin = targetOrigin(target);
  return !!origin && origin === targetOrigin(configuredTarget);
}

function explicitCloudOidcTargets(env) {
  return [
    env.OPENAI_API_TARGET,
    env.ANTHROPIC_API_TARGET,
    env.COPILOT_API_TARGET,
    env.GEMINI_API_TARGET,
    env.VERTEX_API_TARGET,
  ].filter(value => typeof value === 'string' && value.trim());
}

function hasSelectedCloudOidcTarget(env) {
  return !!(env.COPILOT_PROVIDER_BASE_URL || '').trim() || explicitCloudOidcTargets(env).length > 0;
}

function isSelectedCloudOidcTarget(env, targetHost) {
  const byokTarget = (env.COPILOT_PROVIDER_BASE_URL || '').trim();
  if (byokTarget) return matchesTargetOrigin(targetHost, byokTarget);

  const targets = explicitCloudOidcTargets(env);
  if (!targets.length) return true;
  const origins = targets.map(targetOrigin);
  return origins.every(origin => origin && origin === origins[0])
    && matchesTargetOrigin(targetHost, targets[0]);
}

/**
 * Hosts operated by first-party model providers that never accept
 * cloud-issued (Azure/AWS/GCP) workload identity tokens.
 */
const CLOUD_OIDC_DENIED_HOSTS = new Set([
  'api.openai.com',
  'api.anthropic.com',
  'githubcopilot.com',
]);

/**
 * Return true when a cloud-issued OIDC token may be attached to requests for
 * `targetHost`. First-party OpenAI, Anthropic and GitHub Copilot hosts are
 * rejected; unparseable or empty targets are rejected (fail closed).
 *
 * @param {string|undefined} targetHost
 * @returns {boolean}
 */
function isCloudOidcTargetAllowed(targetHost) {
  const hostname = (getTargetHostname(targetHost) || '').toLowerCase().replace(/\.$/, '');
  if (!hostname) return false;
  if (CLOUD_OIDC_DENIED_HOSTS.has(hostname)) return false;
  if (hostname.endsWith('.githubcopilot.com')) return false;
  if (hostname.startsWith('copilot-api.') && hostname.endsWith('.ghe.com')) return false;
  return true;
}

module.exports = {
  targetOrigin,
  matchesTargetOrigin,
  explicitCloudOidcTargets,
  hasSelectedCloudOidcTarget,
  isSelectedCloudOidcTarget,
  CLOUD_OIDC_DENIED_HOSTS,
  isCloudOidcTargetAllowed,
};
