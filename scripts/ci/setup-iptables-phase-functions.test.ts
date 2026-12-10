import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';

const setupIptablesPath = path.resolve(__dirname, '../../containers/agent/setup-iptables.sh');
const functionDefinitionRegex = (name: string) => new RegExp(`^\\s*(?:function\\s+)?${name}(?:\\s*\\(\\s*\\))?\\s*\\{`, 'm');
const standaloneCallRegex = (name: string) => new RegExp(`^\\s*${name}\\s*(?:#.*)?$`);

describe('setup-iptables phase functions', () => {
  it('defines expected phase functions', () => {
    const source = fs.readFileSync(setupIptablesPath, 'utf-8');

    const requiredFunctions = [
      'is_ipv6',
      'is_valid_ipv4',
      'has_ip6tables',
      'is_valid_port_spec',
      'allow_service_ports_to_ip',
      'allow_host_access_to_gateway',
      'check_ip6tables_availability',
      'disable_ipv6',
      'resolve_squid_ip',
      'preserve_docker_dns_rules',
      'configure_nat_bypasses',
      'configure_dns_nat_rules',
      'configure_host_access_rules',
      'configure_http_dnat',
      'configure_filter_chain',
      'dump_nat_rules_for_debugging',
      'dump_audit_state',
      'main',
    ];

    for (const fn of requiredFunctions) {
      expect(source).toMatch(functionDefinitionRegex(fn));
    }
  });

  it('calls rule setup phases in main() order', () => {
    const source = fs.readFileSync(setupIptablesPath, 'utf-8');
    const match = source.match(/^\s*(?:function\s+)?main(?:\s*\(\s*\))?\s*\{\s*\r?\n([\s\S]*?)^\s*\}/m);

    expect(match).not.toBeNull();
    const mainLines = (match?.[1] ?? '').split(/\r?\n/);

    const requiredCalls = [
      'check_ip6tables_availability',
      'disable_ipv6',
      'resolve_squid_ip',
      'preserve_docker_dns_rules',
      'configure_nat_bypasses',
      'configure_dns_nat_rules',
      'configure_host_access_rules',
      'configure_http_dnat',
      'configure_filter_chain',
      'dump_nat_rules_for_debugging',
      'dump_audit_state',
    ];

    let lastIndex = -1;
    for (const call of requiredCalls) {
      const index = mainLines.findIndex(
        (line, lineIndex) => lineIndex > lastIndex && standaloneCallRegex(call).test(line)
      );

      expect(index).toBeGreaterThan(lastIndex);
      lastIndex = index;
    }
  });

  it('passes bash syntax check', () => {
    expect(() => execFileSync('bash', ['-n', setupIptablesPath])).not.toThrow();
  });
});

// Runs real setup-iptables.sh functions in order against stub iptables/ip6tables
// binaries that record their argument lists, so assertions cover emitted rules.
function runSetupFunctions(
  functions: string[],
  env: Record<string, string>,
  ip6tablesAvailable = false,
): string[] {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-setup-iptables-'));
  try {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir);
    for (const name of ['iptables', 'ip6tables']) {
      const stub = path.join(binDir, name);
      fs.writeFileSync(stub, '#!/bin/sh\necho "${0##*/} $*" >> "$AWF_TEST_IPTABLES_LOG"\n');
      fs.chmodSync(stub, 0o755);
    }
    // Drop the trailing `main "$@"` so only the function definitions are sourced.
    const functionsOnly = fs
      .readFileSync(setupIptablesPath, 'utf-8')
      .replace(/^main "\$@"\s*$/m, '');
    const sourcePath = path.join(tmp, 'setup-iptables-functions.sh');
    fs.writeFileSync(sourcePath, functionsOnly);
    const logFile = path.join(tmp, 'calls.log');

    const result = spawnSync(
      'bash',
      [
        '-c',
        [
          'set -e',
          '. "$1"',
          'shift',
          'IP6TABLES_AVAILABLE="$AWF_TEST_IP6TABLES_AVAILABLE"',
          'SQUID_IP=172.30.0.10',
          'SQUID_PORT=3128',
          'for fn in "$@"; do "$fn" >/dev/null; done',
        ].join('\n'),
        '_',
        sourcePath,
        ...functions,
      ],
      {
        encoding: 'utf-8',
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          AWF_TEST_IPTABLES_LOG: logFile,
          AWF_TEST_IP6TABLES_AVAILABLE: ip6tablesAvailable ? 'true' : 'false',
          ...env,
        },
      },
    );
    if (result.status !== 0) {
      throw new Error(`setup-iptables functions failed (${result.status}): ${result.stderr}`);
    }
    return fs.existsSync(logFile)
      ? fs.readFileSync(logFile, 'utf-8').trimEnd().split('\n')
      : [];
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const natDnsReturn = (dest: string) => [
  `iptables -t nat -A OUTPUT -p udp -d ${dest} --dport 53 -j RETURN`,
  `iptables -t nat -A OUTPUT -p tcp -d ${dest} --dport 53 -j RETURN`,
];

describe('setup-iptables DNS allowlist (behavioral)', () => {
  it('NAT: default allowlist exempts only Google DNS and Docker embedded DNS from DNAT', () => {
    const calls = runSetupFunctions(['configure_dns_nat_rules'], {});

    expect(calls).toEqual([
      ...natDnsReturn('8.8.8.8'),
      ...natDnsReturn('8.8.4.4'),
      ...natDnsReturn('127.0.0.11'),
    ]);
  });

  it('NAT: AWF_DNS_SERVERS replaces the defaults and trims whitespace', () => {
    const calls = runSetupFunctions(['configure_dns_nat_rules'], {
      AWF_DNS_SERVERS: '1.1.1.1, 9.9.9.9',
    });

    expect(calls).toEqual([
      ...natDnsReturn('1.1.1.1'),
      ...natDnsReturn('9.9.9.9'),
      ...natDnsReturn('127.0.0.11'),
    ]);
  });

  it('NAT: IPv6 DNS servers are only exempted through ip6tables when it is available', () => {
    const servers = { AWF_DNS_SERVERS: '2606:4700:4700::1111,1.1.1.1' };

    expect(runSetupFunctions(['configure_dns_nat_rules'], servers, false)).toEqual([
      ...natDnsReturn('1.1.1.1'),
      ...natDnsReturn('127.0.0.11'),
    ]);
    expect(runSetupFunctions(['configure_dns_nat_rules'], servers, true)).toEqual([
      'ip6tables -t nat -A OUTPUT -p udp -d 2606:4700:4700::1111 --dport 53 -j RETURN',
      'ip6tables -t nat -A OUTPUT -p tcp -d 2606:4700:4700::1111 --dport 53 -j RETURN',
      ...natDnsReturn('1.1.1.1'),
      ...natDnsReturn('127.0.0.11'),
    ]);
  });

  it('NAT: DoH mode exempts only the DoH proxy and Docker embedded DNS', () => {
    const calls = runSetupFunctions(['configure_dns_nat_rules'], {
      AWF_DOH_ENABLED: 'true',
      AWF_DOH_PROXY_IP: '172.30.0.40',
      AWF_DNS_SERVERS: '8.8.8.8',
    });

    expect(calls).toEqual([
      ...natDnsReturn('172.30.0.40'),
      ...natDnsReturn('127.0.0.11'),
      'iptables -t nat -A OUTPUT -d 172.30.0.40 -j RETURN',
    ]);
  });

  it('filter: only trusted DNS destinations are accepted, and default-deny TCP/UDP drops come after every ACCEPT', () => {
    const calls = runSetupFunctions(['configure_dns_nat_rules', 'configure_filter_chain'], {
      AWF_DNS_SERVERS: '1.1.1.1',
      AWF_API_PROXY_IP: '172.30.0.30',
      AWF_CLI_PROXY_IP: '172.30.0.50',
    });
    const filterCalls = calls.filter((call) => call.startsWith('iptables -A OUTPUT'));

    expect(filterCalls.filter((call) => call.endsWith(' -j ACCEPT'))).toEqual([
      'iptables -A OUTPUT -o lo -j ACCEPT',
      'iptables -A OUTPUT -p udp -d 1.1.1.1 --dport 53 -j ACCEPT',
      'iptables -A OUTPUT -p tcp -d 1.1.1.1 --dport 53 -j ACCEPT',
      'iptables -A OUTPUT -p udp -d 127.0.0.11 --dport 53 -j ACCEPT',
      'iptables -A OUTPUT -p tcp -d 127.0.0.11 --dport 53 -j ACCEPT',
      'iptables -A OUTPUT -p tcp -d 172.30.0.10 -j ACCEPT',
      'iptables -A OUTPUT -p tcp -d 172.30.0.30 -j ACCEPT',
      'iptables -A OUTPUT -p tcp -d 172.30.0.50 -j ACCEPT',
    ]);
    // The default-deny drops are what block non-allowlisted egress, so each must
    // exist and sit after every ACCEPT (an earlier drop would shadow the allowlist).
    const lastAcceptIndex = Math.max(
      ...filterCalls.map((call, index) => (call.endsWith(' -j ACCEPT') ? index : -1))
    );
    const tcpDropIndex = filterCalls.indexOf('iptables -A OUTPUT -p tcp -j DROP');
    const udpDropIndex = filterCalls.indexOf('iptables -A OUTPUT -p udp -j DROP');
    expect(tcpDropIndex).toBeGreaterThan(lastAcceptIndex);
    expect(udpDropIndex).toBe(filterCalls.length - 1);
  });
});
