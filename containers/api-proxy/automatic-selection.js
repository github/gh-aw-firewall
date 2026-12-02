'use strict';

/**
 * Which discovered models AWF may choose on the caller's behalf.
 *
 * Automatic selection covers every choice the caller did not name explicitly:
 * alias wildcard matches, scoped auto, and automatic recovery. A model is
 * excluded when provider metadata or exact decision-only evidence rules out
 * agent use. Explicitly requested models and exact alias entries are not subject
 * to this rule.
 */

const { getAutomaticModelEligibilityBlock, isAutomaticModelCandidate } = require('./automatic-model-eligibility');

/**
 * Why a provider model record cannot be selected automatically, or null when
 * it can.
 *
 * @param {object|null|undefined} record - Runtime model record from provider discovery
 * @returns {'model_picker_disabled'|'non_chat_model'|'tool_calls_unsupported'|'no_agent_endpoint'|null}
 */
const getAutomaticSelectionBlock = getAutomaticModelEligibilityBlock;

/**
 * Whether a discovered model ID may be chosen automatically on a provider.
 *
 * @param {string} model - Provider model ID
 * @param {string} provider - Provider name (e.g. "copilot")
 * @returns {boolean}
 */
function isAutomaticallySelectable(model, provider) {
  if (typeof model !== 'string') return true;
  return isAutomaticModelCandidate(model, provider);
}

module.exports = { getAutomaticSelectionBlock, isAutomaticallySelectable };
