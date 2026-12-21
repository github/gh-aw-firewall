'use strict';

const { isRecoveryCompatible, protocolForUrl } = require('./model-recovery-compatibility');

test('recovery re-exports the compatibility predicate and protocol parser', () => {
  const recovery = require('./model-recovery');
  expect(recovery.isRecoveryCompatible).toBe(isRecoveryCompatible);
  expect(recovery.protocolForUrl).toBe(protocolForUrl);
});

test('streaming recovery requires explicit support on the matching endpoint', () => {
  const candidate = { id: 'messages-model', supportedEndpoints: ['/messages'] };
  const request = { model: 'original', messages: [], stream: true };
  const url = '/v1/messages/?beta=true';
  expect(isRecoveryCompatible(candidate, 'anthropic', request, url)).toBe(false);
  candidate.capabilities = { supports: { streaming: true } };
  expect(isRecoveryCompatible(candidate, 'anthropic', request, url)).toBe(true);
  expect(isRecoveryCompatible(candidate, 'anthropic', request, '/v1/responses')).toBe(false);
});
