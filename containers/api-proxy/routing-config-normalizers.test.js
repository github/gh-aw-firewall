'use strict';

const normalizers = require('./routing-config-normalizers');

describe('routing config normalizers', () => {
  it('only accepts selector endpoints when explicitly enabled', () => {
    const endpoints = ['/responses', '/v1beta/models/:generateContent'];
    expect(() => normalizers.normalizeRoutingEndpoints(endpoints)).toThrow('routing.endpoints[1]');
    const normalized = normalizers.normalizeRoutingEndpoints(endpoints, 'endpoints', { allowSelectorEndpoints: true });
    expect(Object.isFrozen(normalized)).toBe(true);
    expect(normalizers.endpointsToProtocols(normalized)).toEqual(new Set(['responses', 'generate-content']));
  });

  it('preserves the public helpers and constants on routing-candidates', () => {
    const candidates = require('./routing-candidates');
    const constants = require('./routing-constants');
    for (const [name, normalize] of Object.entries(normalizers)) {
      expect(candidates[name]).toBe(normalize);
    }
    for (const name of ['ROUTING_ENDPOINT_PROTOCOLS', 'SELECTOR_ENDPOINT_PROTOCOLS', 'ROUTING_SUPPORTED_EFFORTS']) {
      expect(candidates[name]).toBe(constants[name]);
    }
    expect(candidates.getModelRoutingChoices).toBe(require('./routing-choices').getModelRoutingChoices);
  });
});
