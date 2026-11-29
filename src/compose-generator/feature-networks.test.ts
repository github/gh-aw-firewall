import { registerFeatureNetworks } from './feature-networks';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import { baseConfig } from '../test-helpers/docker-test-fixtures.test-utils';
import { DockerComposeConfig, WrapperConfig } from '../types';
import {
  ENCLAVE_AGENT_EGRESS_NETWORK,
  ENCLAVE_AGENT_NETWORK,
  ENCLAVE_AGENT_SUBNET,
  ENCLAVE_MCP_CONTROL_NETWORK,
} from '../enclave/network';

function compose(): DockerComposeConfig {
  return { services: {}, networks: { 'awf-net': { external: true } } };
}

function config(overrides: Partial<WrapperConfig> = {}): WrapperConfig {
  return { ...baseConfig, workDir: '/tmp/awf-feature-networks-test', ...overrides };
}

const scriptEnclaves = normalizeEnclavesConfig([{ script: {}, repos: [] }])!;
const agentEnclaves = normalizeEnclavesConfig([{ agent: { model: 'test-model' }, repos: [] }])!;

describe('registerFeatureNetworks', () => {
  it.each([
    ['no enclaves', undefined, []],
    ['disabled enclaves', { ...agentEnclaves, enabled: false }, []],
    ['script enclaves', scriptEnclaves, [ENCLAVE_MCP_CONTROL_NETWORK]],
    ['agent enclaves', agentEnclaves, [
      ENCLAVE_AGENT_NETWORK, ENCLAVE_AGENT_EGRESS_NETWORK, ENCLAVE_MCP_CONTROL_NETWORK,
    ]],
  ] as const)('registers only the networks for %s in order', (_name, enclaves, expected) => {
    const result = compose();
    const baseNetwork = result.networks['awf-net'];

    registerFeatureNetworks(config({ enclaves }), result);

    expect(Object.keys(result.networks)).toEqual(['awf-net', ...expected]);
    expect(result.networks['awf-net']).toBe(baseNetwork);
    expect(result.networks['awf-net']).toEqual({ external: true });
    if (expected.some(name => name === ENCLAVE_AGENT_NETWORK)) {
      expect(result.networks[ENCLAVE_AGENT_NETWORK]).toEqual({
        name: ENCLAVE_AGENT_NETWORK,
        driver: 'bridge',
        internal: true,
        ipam: { config: [{ subnet: ENCLAVE_AGENT_SUBNET }] },
      });
      expect(result.networks[ENCLAVE_AGENT_EGRESS_NETWORK]).toEqual({
        name: ENCLAVE_AGENT_EGRESS_NETWORK,
        driver: 'bridge',
      });
    }
    if (expected.some(name => name === ENCLAVE_MCP_CONTROL_NETWORK)) {
      expect(result.networks[ENCLAVE_MCP_CONTROL_NETWORK]).toEqual({
        name: ENCLAVE_MCP_CONTROL_NETWORK,
        driver: 'bridge',
        internal: true,
      });
    }
  });

  it('creates independent network definitions for each compose result', () => {
    const first = compose();
    const second = compose();
    const wrapper = config({ enclaves: agentEnclaves });
    registerFeatureNetworks(wrapper, first);
    registerFeatureNetworks(wrapper, second);

    for (const name of Object.keys(first.networks).filter(name => name !== 'awf-net')) {
      expect(first.networks[name]).not.toBe(second.networks[name]);
      first.networks[name].internal = false;
    }
    first.networks[ENCLAVE_AGENT_NETWORK].ipam!.config[0].subnet = 'changed';

    expect(second.networks[ENCLAVE_AGENT_NETWORK].internal).toBe(true);
    expect(second.networks[ENCLAVE_AGENT_NETWORK].ipam!.config[0].subnet).toBe(ENCLAVE_AGENT_SUBNET);
    expect(second.networks[ENCLAVE_MCP_CONTROL_NETWORK].internal).toBe(true);
    expect(second.networks[ENCLAVE_AGENT_EGRESS_NETWORK].internal).toBeUndefined();
  });
});
