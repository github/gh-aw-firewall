/**
 * Verifies that host-iptables.ts correctly re-exports runtime functions
 * from the source modules it wraps.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('./test-helpers/mock-execa.test-utils').execaMockFactory());

import * as hostIptables from './host-iptables';
import { bridgeForwardRule } from './host-iptables-bridge';
import * as hostIptablesRules from './host-iptables-rules';
import * as hostIptablesNetwork from './host-iptables-network';
import * as hostIptablesCleanup from './host-iptables-cleanup';

describe('host-iptables re-exports', () => {
  it('re-exports bridgeForwardRule from host-iptables-bridge', () => {
    expect(hostIptables.bridgeForwardRule).toBe(bridgeForwardRule);
  });

  it.each(['-C', '-D'] as const)('builds the exact %s bridge forwarding rule', (operation) => {
    expect(hostIptables.bridgeForwardRule(operation, 'bridge0', 'awf-microvm-test')).toEqual([
      '-t', 'filter', operation, 'DOCKER-USER',
      '-i', 'bridge0', '-o', 'bridge0',
      '-m', 'comment', '--comment', 'awf-microvm-test',
      '-j', 'ACCEPT',
    ]);
  });

  it('re-exports setupHostIptables from host-iptables-rules', () => {
    expect(hostIptables.setupHostIptables).toBe(hostIptablesRules.setupHostIptables);
  });

  it('re-exports ensureFirewallNetwork from host-iptables-network', () => {
    expect(hostIptables.ensureFirewallNetwork).toBe(hostIptablesNetwork.ensureFirewallNetwork);
  });

  it('re-exports cleanupHostIptables from host-iptables-cleanup', () => {
    expect(hostIptables.cleanupHostIptables).toBe(hostIptablesCleanup.cleanupHostIptables);
  });
});
