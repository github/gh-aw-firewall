'use strict';

const PROVIDERS = Object.freeze({
  copilot: Object.freeze({ canonical: 'github-copilot', alias: 'copilot' }),
  openai: Object.freeze({ canonical: 'openai', alias: 'openai' }),
  anthropic: Object.freeze({ canonical: 'anthropic', alias: 'anthropic' }),
});
const SELECTOR_PROVIDERS = Object.freeze({
  ...PROVIDERS,
  gemini: Object.freeze({ canonical: 'gemini', alias: 'gemini' }),
});

const ROUTING_ENDPOINT_PROTOCOLS = Object.freeze({
  '/responses': 'responses',
  '/chat/completions': 'chat-completions',
  '/v1/messages': 'messages',
});
const SELECTOR_ENDPOINT_PROTOCOLS = Object.freeze({
  ...ROUTING_ENDPOINT_PROTOCOLS,
  '/v1beta/models/:generateContent': 'generate-content',
});
const ROUTING_ENDPOINT_VALUES = Object.freeze(Object.keys(ROUTING_ENDPOINT_PROTOCOLS));
const SELECTOR_ENDPOINT_VALUES = Object.freeze(Object.keys(SELECTOR_ENDPOINT_PROTOCOLS));

const ROUTING_SUPPORTED_EFFORTS = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

module.exports = {
  PROVIDERS,
  SELECTOR_PROVIDERS,
  ROUTING_ENDPOINT_PROTOCOLS,
  SELECTOR_ENDPOINT_PROTOCOLS,
  ROUTING_ENDPOINT_VALUES,
  SELECTOR_ENDPOINT_VALUES,
  ROUTING_SUPPORTED_EFFORTS,
};
