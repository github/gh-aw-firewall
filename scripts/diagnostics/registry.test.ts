import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { validateDomainOrPattern } from '../../src/domain-validation';

import {
  BOUNDARIES,
  checkSync,
  loadFindings,
  overdueFindings,
  renderOutputs,
  searchFindings,
  validateFindings,
  REPO_ROOT,
} from './registry';

const loaded = loadFindings();

describe('diagnosis registry', () => {
  it('loads canonical findings deterministically', () => {
    expect(loaded.length).toBeGreaterThan(0);
    const ids = loaded.map((entry) => entry.finding.id);
    expect(ids).toEqual([...ids].sort((a, b) => {
      const rank = (id: string) =>
        BOUNDARIES.indexOf(
          loaded.find((entry) => entry.finding.id === id)!.finding.boundary
        );
      return rank(a) - rank(b) || a.localeCompare(b, 'en');
    }));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each([
    'example.com:8080',
    'https://example.com/path',
    'ftp://example.com',
    'user@example.com',
  ])('routes the actual preflight error for %s separately from Squid denials', (entry) => {
    let message = '';
    try {
      validateDomainOrPattern(entry);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe('');
    const matches = searchFindings(loaded, { text: message, boundary: 'network' });
    expect(matches[0].id).toBe('NET-010');
    expect(matches.map(({ id }) => id)).not.toContain('NET-001');
  });

  it('continues to route Squid denials to NET-001', () => {
    const matches = searchFindings(loaded, { text: 'TCP_DENIED:HIER_NONE', boundary: 'network' });
    expect(matches[0].id).toBe('NET-001');
  });

  it.each(['docker', 'gvisor', 'sbx', 'cloud-hypervisor', 'nvx'])(
    'routes enclave backend mismatches for the %s primary to RT-015',
    (runtime) => {
      const matches = searchFindings(loaded, {
        text: `Enclave server backend "${runtime === 'docker' ? 'cloud-hypervisor' : 'docker'}" ` +
          `differs from primary backend "${runtime}"; one sandbox backend is required per run; no runtime fallback`,
        boundary: 'runtime',
        runtime,
      });
      expect(matches[0].id).toBe('RT-015');
    }
  );

  it('passes schema, ID, provenance and safety validation', () => {
    expect(validateFindings(loaded)).toEqual([]);
  });

  it('retains the historical runner catalog ID namespace', () => {
    const runnerIds = loaded
      .filter((entry) => entry.finding.boundary === 'runner')
      .map((entry) => entry.finding.id);
    expect(runnerIds).toContain('A1');
    for (const id of runnerIds) expect(id).toMatch(/^[A-D][0-9]{1,3}$/);
  });

  it('finds A29 for missing ARC/DinD token-usage telemetry and retains the upstream gap', () => {
    const result = searchFindings(loaded, {
      text: 'token-usage.jsonl missing gh-aw.aic telemetry on arc-dind',
      runner: 'arc-dind',
    });

    expect(result[0].id).toBe('A29');
    const finding = loaded.find((entry) => entry.finding.id === result[0].id)!.finding;
    expect(finding.status).toBe('workaround');
    expect(finding.action).toContain('v0.28.31');
    expect(finding.action).toContain('parse_token_usage.cjs must still adopt AWF_TOKEN_USAGE_LOG');
    expect(finding.probe.command).toBe(
      'printf \'%s\\n\' "${AWF_TOKEN_USAGE_LOG:-unset}"; ls -l "${AWF_TOKEN_USAGE_LOG:-/dev/null}"'
    );
    expect(finding.conditions.join(' ')).toContain('/tmp<dir>');
  });

  it.each([
    ['AWF trust policy: missing CA input', 'arc-dind', 'A30'],
    ['Host TMPDIR is not forwarded by --env-all', 'arc-dind', 'A31'],
    ['EACCES writing Copilot session state', 'arc-dind', 'A31'],
    ['FATAL: xcalloc: Unable to allocate 1073741816 blocks', 'arc-dind', 'A33'],
    ['Found fresh instance PID file (/var/run/squid/squid.pid)', 'arc-dind', 'A33'],
    ['Cannot safely protect host executables through stacked mounts: /usr/lib/wsl/drivers', 'self-hosted', 'B41'],
    ['recursive mount: /snapshot/gh-aw-firewall/dist/agent-runtime', 'github-hosted', 'B42'],
    ['Cannot safely protect host executables through recursive mount: /snapshot/gh-aw-firewall/dist/agent-runtime', 'self-hosted', 'B42'],
    ['/usr/local/bin/runner-env missing after Copilot overlay', 'self-hosted', 'B43'],
    ['Could not move diagnostic awf-agent.log to audit dir: EXDEV', 'self-hosted', 'B44'],
    ['diagnostics/awf-agent.log missing from --audit-dir', 'self-hosted', 'B44'],
    ['cat: /etc/hosts: Permission denied', 'self-hosted', 'B45'],
    ['Cloud Hypervisor stale cleanup is incomplete; retained recovery records: run.json: ENOENT', 'self-hosted', 'D18'],
    ['Cloud Hypervisor VMM identity cleanup failed', 'self-hosted', 'D19'],
    ['final ACL restoration also failed', 'self-hosted', 'D19'],
    ['Recovery directory identity changed after a host reboot', 'self-hosted', 'D20'],
    ['401 from api.github.com release or attestation lookups', 'ghe-com', 'C11'],
    ['Release provenance lookup failed: HTTP 401 on tenant.ghe.com', 'ghe-com', 'C11'],
    ['Release provenance lookup failed: HTTP 401 on tenant.ghe.com', 'arc-dind', 'C11'],
    ['Release provenance lookup failed: HTTP 401 on tenant.ghe.com', 'self-hosted', 'C11'],
  ])('routes %s on %s to %s', (text, runner, id) => {
    expect(searchFindings(loaded, { text, runner, boundary: 'runner' })[0].id).toBe(id);
    const finding = loaded.find((entry) => entry.finding.id === id)!.finding;
    expect(finding.status).toBe('fixed');
    expect(finding.versions).toEqual({ introduced: 'unknown', fixed: 'unknown' });
    expect(finding.owner).toBe('@github/gh-aw-firewall-maintainers');
    expect(finding.reviewBy).toBe('2027-03-31');
  });

  it('preserves the safety boundaries of the new runner fixes', () => {
    const finding = (id: string) => loaded.find((entry) => entry.finding.id === id)!.finding;
    expect(finding('A30').conditions).toContain('SSL-bump is not enabled');
    expect(finding('A30').action).toContain('Mandatory SSL-bump still fails closed');
    expect(finding('A30').probe.command).toContain('AWF_DIAG_ORIGINAL_NODE_EXTRA_CA_CERTS');
    expect(finding('A30').probe.command).toContain('extra-CA-unset');
    expect(finding('A30').probe.command).not.toContain('NODE_EXTRA_CA_CERTS:-/dev/null');
    expect(finding('A30').probe.expect).toContain('Before AWF startup');
    expect(finding('A31').action).toContain('--env TMPDIR=<sandbox-writable-path>');
    expect(finding('A31').action).toContain('--env-file');
    expect(finding('A31').action).toContain('/tmp/gh-aw');
    expect(finding('A31').action).toContain('#12210 adds tests only');
    expect(finding('C11').probe.command).toBe(
      "curl -q -sS -o /dev/null -w '%{http_code}\\n' https://api.github.com/repos/github/gh-aw-firewall/releases/latest"
    );
    expect(finding('C11').action).toContain('signer, issuer and checksum verification remain fail-closed');
    expect(finding('C11').affects.runner).toBe('any');
    expect(finding('C11').conditions.join(' ')).toContain('*.ghe.com');
  });

  it('keeps the new runner catalog rows intact and linked from the doctor playbook', () => {
    const catalog = fs.readFileSync(
      path.join(REPO_ROOT, '.github/workflows/shared/self-hosted-failure-modes.md'), 'utf8'
    );
    const doctor = fs.readFileSync(
      path.join(REPO_ROOT, '.github/workflows/self-hosted-runner-doctor.md'), 'utf8'
    );
    for (const note of [catalog.match(/^\| A19 \|.*$/m)?.[0], doctor.match(/^A19 \/.*$/m)?.[0]]) {
      expect(note).toContain('`src/services/host-path-prefix.ts`, `translateBindMountHostPath()`');
    }
    const b3 = catalog.split('\n').find((line) => line.startsWith('| B3 |'));
    expect(b3?.match(/(?<!\\)\|/g)).toHaveLength(7);
    for (const note of [catalog.match(/^\| B9 \|.*$/m)?.[0], doctor.match(/^B9 \/.*$/m)?.[0]]) {
      expect(note).toContain('/run/awf-lib/trust');
      expect(note).toContain('SSL_CERT_DIR');
      expect(note).not.toContain('/tmp/awf-lib/system-ca-certificates.crt');
    }
    for (const id of ['A30', 'A31', 'A32', 'A33', 'B41', 'B42', 'B43', 'B44', 'B45', 'C11', 'D17', 'D18', 'D19', 'D20']) {
      const row = catalog.split('\n').find((line) => line.startsWith(`| ${id} |`))!;
      expect(row).toBeDefined();
      expect(row.match(/(?<!\\)\|/g)).toHaveLength(7);
      expect(doctor).toContain(`→ ${id}`);
      expect(doctor).toContain(`(${id})`);
    }
    expect(catalog).toMatch(/\| A29 \|[^\n]*\n\| A30 \|[^\n]*\n\| A31 \|/);
    expect(catalog).toMatch(/\| C10 \|[^\n]*\n\| C11 \|/);
  });

  it('routes Pi tee read-only errors to the ARC/DinD streaming-log workaround', () => {
    const matches = searchFindings(loaded, {
      text: 'tee: /tmp/gh-aw/pi-streaming.jsonl: Read-only file system',
      runner: 'arc-dind',
    });
    expect(matches[0].id).toBe('A28');
    const finding = loaded.find((entry) => entry.finding.id === matches[0].id)!.finding;
    expect(finding.action).toContain('/tmp/gh-aw/sandbox/agent/logs/pi-streaming.jsonl');
    expect(finding.action).toContain('sandbox.agent.mounts');
  });

  it('routes pnpm visibility failures for both Compose runtimes without requiring corepack', () => {
    const text = 'pnpm: command not found inside the agent after pnpm/action-setup ran in pre-agent steps';
    for (const runtime of ['docker', 'gvisor']) {
      expect(searchFindings(loaded, { text, runtime, boundary: 'runtime' })[0].id).toBe('RT-010');
    }
    expect(searchFindings(loaded, { text, runtime: 'kata', boundary: 'runtime' })
      .map((match) => match.id)).not.toContain('RT-010');
    const finding = loaded.find((entry) => entry.finding.id === 'RT-010')!.finding;
    expect(finding.conditions.join(' ')).not.toMatch(/corepack|EAI_AGAIN/i);
    expect(finding.rootCause).toContain('corepack EAI_AGAIN cause remains unverified');
  });

  it('routes the read-only HOME warning in gVisor to RT-016', () => {
    const text = 'Protecting host executable path <home>/.docker/cli-plugins makes bind <source>:<target> read-only; sibling tool data may no longer be writable.';
    expect(searchFindings(loaded, { text, runtime: 'gvisor', boundary: 'runtime' })[0]?.id).toBe('RT-016');
  });

  it.each(['gvisor', 'chroot'])('routes duplicate Compose volumes in %s to RT-018', (runtime) => {
    const text = 'validating <workDir>/docker-compose.yml: services.agent.volumes array items[N,M] must be unique';
    const matches = searchFindings(loaded, { text, runner: 'self-hosted', runtime, boundary: 'runtime' });
    expect(matches[0]?.id).toBe('RT-018');
  });

  it.each(['docker', 'cloud-hypervisor'])('routes Testcontainers build rejection in %s to RT-019', (runtime) => {
    const text = "enclaves[].testcontainers.builds requires a disposable per-run builder; the runner's Docker daemon cannot isolate build cache. Set builds to false.";
    expect(searchFindings(loaded, { text, runtime, boundary: 'runtime' })[0]?.id).toBe('RT-019');
  });

  it('routes RT-020 for Compose runtimes and prints only the fixed phrase from logs', () => {
    const finding = loaded.find((entry) => entry.finding.id === 'RT-020')!.finding;
    for (const runtime of ['docker', 'gvisor']) {
      expect(searchFindings(loaded, {
        text: finding.symptoms[0], runtime, boundary: 'runtime',
      }).map(({ id }) => id)).toContain('RT-020');
    }
    expect(searchFindings(loaded, {
      text: finding.symptoms[0], runtime: 'cloud-hypervisor', boundary: 'runtime',
    }).map(({ id }) => id)).not.toContain('RT-020');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-020-probe-'));
    try {
      const log = path.join(root, 'stderr.log');
      fs.writeFileSync(log, `unrelated\nprivate-before ${finding.symptoms[0]} private-after\n`);
      const command = finding.probe.command.replace('path/to/awf-stderr.log', log);
      expect(execFileSync('sh', ['-c', command], { encoding: 'utf8' }))
        .toBe('2:Suspected credential disclosure detected in agent output\n');
      fs.writeFileSync(log, 'unrelated\n');
      const result = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps every probe read-only and secret-safe', () => {
    for (const { finding } of loaded) {
      expect(finding.probe.readOnly).toBe(true);
      expect(finding.probe.secretSafe).toBe(true);
      expect(finding.probe.command).not.toMatch(/--env-all|printenv|Authorization:/i);
    }
  });

  it('includes every destination-IP ACL in the NET-008 read-only probe', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'net008-probe-'));
    try {
      const configPath = path.join(root, 'squid.conf');
      const destinationAcls = [
        'acl allow_api_proxy_ip dst -n 172.30.0.30',
        'acl allow_ip_192_0_2_10 dst -n 192.0.2.10',
        'acl tls_sni_guard_allowed_ip dst 192.0.2.10',
        'acl api_upstream_0_host dst 192.0.2.10/32',
        'acl api_broker_tls_0_host dst 2001:db8::10/128',
        'acl api_broker_log_0_destination dst 192.0.2.10/32',
      ];
      const config = [
        ...destinationAcls,
        'acl api_upstream_source src 172.30.0.30/32',
        'acl api_upstream_1_host dstdom_regex -i -n ^broker\\.example\\.com$',
      ].join('\n') + '\n';
      fs.writeFileSync(configPath, config);
      const finding = loaded.find((entry) => entry.finding.id === 'NET-008')!.finding;
      const command = finding.probe.command.replace('path/to/squid.conf', configPath);
      const output = execFileSync('sh', ['-c', command], { encoding: 'utf8' });
      expect(output.trim().split('\n').map(line => line.replace(/^\d+:/, '')))
        .toEqual(destinationAcls);
      expect(fs.readFileSync(configPath, 'utf8')).toBe(config);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps B37 unresolved and distinguishes confirmed safeoutputs identity from the gateway report', () => {
    const finding = loaded.find((entry) => entry.finding.id === 'B37')!.finding;
    expect(finding.status).toBe('unresolved');
    expect(finding.versions).toEqual({ introduced: 'unknown', fixed: 'unknown' });
    expect(finding.affects).toEqual({
      runner: 'self-hosted', runtime: 'runc|chroot', provider: 'any', authMode: 'any',
    });
    expect(finding.rootCause).toContain('fixes the confirmed safeoutputs child-container identity omission');
    expect(finding.rootCause).toContain('gateway generator already emits --user');
    expect(finding.rootCause).toContain('leaves legacy /tmp/gh-aw cleanup');
    expect(finding.action).toContain('runner.installation: rootless');
    expect(finding.action).toContain('falls back to rootless installation');
    expect(finding.action).toContain('full per-run private runtime-root isolation');
    expect(finding.action).toContain('Do not add passwordless sudo or widen permissions');
    for (const number of [75439, 75440, 75441, 75442]) {
      expect(finding.references.map(({ ref }) => ref))
        .toContain(`https://github.com/github/gh-aw/issues/${number}`);
    }
    expect(finding.probe.command).toContain('install_copilot_cli.sh');
    expect(finding.probe.command).toContain('install_threat_detect_binary.sh');
    expect(finding.probe.command).toContain('--rootless');
  });

  it.each([
    {
      name: 'mixed rootless and privileged installers',
      locks: [
        'run: install_copilot_cli.sh 1.0.103\nrun: install_threat_detect_binary.sh --rootless\n',
        'run: install_copilot_cli.sh --rootless 1.0.103\nrun: install_threat_detect_binary.sh\n',
      ],
      counts: 'install_copilot_cli.sh total/rootless:\n2 1\ninstall_threat_detect_binary.sh total/rootless:\n2 1\n',
    },
    {
      name: 'no matching installers',
      locks: ['run: echo unrelated\n'],
      counts: 'install_copilot_cli.sh total/rootless:\n0 0\ninstall_threat_detect_binary.sh total/rootless:\n0 0\n',
    },
  ])('counts B37 installer commands without printing lock contents: $name', ({ locks, counts }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'b37-probe-'));
    try {
      const workflows = path.join(root, '.github', 'workflows');
      fs.mkdirSync(workflows, { recursive: true });
      locks.forEach((content, index) => {
        fs.writeFileSync(path.join(workflows, `fixture-${index}.lock.yml`), content);
      });
      const finding = loaded.find((entry) => entry.finding.id === 'B37')!.finding;
      expect(execFileSync('sh', ['-c', finding.probe.command], { cwd: root, encoding: 'utf8' }))
        .toBe(counts);
      locks.forEach((content, index) => {
        expect(fs.readFileSync(path.join(workflows, `fixture-${index}.lock.yml`), 'utf8')).toBe(content);
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('probes RT-004 from projected protected diagnostics even when the transcript is empty', () => {
    const finding = loaded.find((entry) => entry.finding.id === 'RT-004')!.finding;
    expect(finding.probe.command).toContain('path/to/protected/diagnostics.json');
    expect(finding.probe.command).toContain('.primaryFailure');
    expect(finding.probe.command).toContain('.stages');
    expect(finding.probe.command).not.toContain('enclave-session.log');
  });

  it('routes RT-011 for gVisor and probes the initialized command environment', () => {
    const finding = loaded.find((entry) => entry.finding.id === 'RT-011')!.finding;
    expect(searchFindings(loaded, {
      text: finding.symptoms[0], boundary: 'runtime', runtime: 'gvisor',
    }).map(({ id }) => id)).toContain('RT-011');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-011-probe-'));
    try {
      fs.chmodSync(root, 0o755);
      const writable = path.join(root, 'writable');
      const readonly = path.join(root, 'readonly');
      const file = path.join(root, 'file');
      fs.mkdirSync(writable, { mode: 0o777 });
      fs.chmodSync(writable, 0o777);
      fs.mkdirSync(readonly, { mode: 0o555 });
      fs.writeFileSync(file, '');
      const identity = process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : {};
      for (const [value, status, message] of [
        ['', 1, 'chrome-config-home-missing'],
        ['relative/path', 1, 'chrome-config-home-not-absolute'],
        [path.join(root, 'missing'), 1, 'chrome-config-home-not-writable-directory'],
        [file, 1, 'chrome-config-home-not-writable-directory'],
        [readonly, 1, 'chrome-config-home-not-writable-directory'],
        [writable, 0, 'chrome-config-home-ready'],
      ] as const) {
        const result = spawnSync('sh', ['-c', finding.probe.command], {
          ...identity, env: { CHROME_CONFIG_HOME: value }, encoding: 'utf8',
        });
        expect(result.status).toBe(status);
        expect(result.stdout.trim()).toBe(message);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('limits CI-004 to validated invocation results and non-result finalization failures', () => {
    const finding = loaded.find((entry) => entry.finding.id === 'CI-004')!.finding;
    expect(finding.conditions.join(' ')).toContain('resultValidated: true');
    expect(finding.conditions.join(' ')).toContain('primaryFailure.gate is a finalization gate other than result');
  });

  it('keeps generated artifacts in sync with the canonical records', () => {
    expect(checkSync(loaded).stale).toEqual([]);
  });

  it('renders deterministically', () => {
    const first = renderOutputs(loaded);
    const second = renderOutputs(loaded);
    expect(first).toEqual(second);
    for (const output of first) {
      expect(output.content).toContain('A1');
    }
  });
});

describe('diagnosis registry validation rules', () => {
  const base = loaded.find((entry) => entry.finding.id === 'A1')!;

  function mutate(mutation: (finding: typeof base.finding) => void) {
    const clone = JSON.parse(JSON.stringify(base.finding));
    mutation(clone);
    return [{ finding: clone, source: base.source }];
  }

  it('rejects an ID outside the boundary namespace', () => {
    const errors = validateFindings(
      mutate((finding) => {
        finding.id = 'NET-001';
      })
    );
    expect(errors.join('\n')).toMatch(/must be stored at|namespace/);
  });

  it('rejects impossible review dates even when the schema pattern matches', () => {
    expect(validateFindings(mutate((finding) => { finding.reviewBy = '2026-02-30'; })))
      .toEqual(expect.arrayContaining([expect.stringContaining('real calendar date')]));
  });

  it('treats reviewBy as inclusive in UTC and excludes superseded records', () => {
    const records = mutate((finding) => { finding.reviewBy = '2026-11-09'; });
    expect(overdueFindings(records, '2026-11-09')).toEqual([]);
    expect(overdueFindings(records, '2026-11-10').map(({ finding }) => finding.id)).toEqual(['A1']);
    records[0].finding.status = 'superseded';
    expect(overdueFindings(records, '2026-11-10')).toEqual([]);
    expect(() => overdueFindings(records, '2026-13-01')).toThrow('real UTC date');
    records[0].finding.reviewBy = '2026-02-30';
    expect(() => overdueFindings(records, '2026-11-10')).toThrow('Invalid reviewBy');
  });

  it('rejects duplicate IDs', () => {
    const errors = validateFindings([base, { ...base, source: 'docs/diagnostics/findings/runner/A1.json' }]);
    expect(errors.join('\n')).toMatch(/duplicate finding ID A1/);
  });

  it('rejects a probe that dumps the environment', () => {
    const errors = validateFindings(
      mutate((finding) => {
        finding.probe.command = 'printenv';
      })
    );
    expect(errors.join('\n')).toMatch(/unsafe probe/);
  });

  it('rejects a probe that reads process environment files', () => {
    const errors = validateFindings(
      mutate((finding) => {
        finding.probe.command = 'cat /proc/self/environ';
      })
    );
    expect(errors.join('\n')).toMatch(/unsafe probe/);
  });

  it('rejects an action that recommends an isolation bypass', () => {
    const errors = validateFindings(
      mutate((finding) => {
        finding.action = 'Re-run with --env-all to expose the environment.';
      })
    );
    expect(errors.join('\n')).toMatch(/unsafe action/);
  });

  it('rejects a credential-bearing sample value', () => {
    const errors = validateFindings(
      mutate((finding) => {
        finding.rootCause = 'The token ghp_abcdefghijklmnop was rejected.';
      })
    );
    expect(errors.join('\n')).toMatch(/unsafe content/);
  });

  it('rejects a broken reference path', () => {
    const errors = validateFindings(
      mutate((finding) => {
        finding.references = [{ kind: 'code', ref: 'src/does-not-exist.ts' }];
      })
    );
    expect(errors.join('\n')).toMatch(/does not exist/);
  });

  it('rejects a reference path that escapes the repository', () => {
    const errors = validateFindings(
      mutate((finding) => {
        finding.references = [{ kind: 'code', ref: '../../../../../etc/passwd' }];
      })
    );
    expect(errors.join('\n')).toMatch(/must stay within the repository/);
  });

  it('rejects a doc-only provenance set', () => {
    const errors = validateFindings(
      mutate((finding) => {
        finding.references = [{ kind: 'doc', ref: 'docs/arc-dind.md' }];
      })
    );
    expect(errors.join('\n')).toMatch(/provenance reference/);
  });

  it('requires implementation or test evidence for fixed records', () => {
    const errors = validateFindings(
      mutate((finding) => {
        finding.status = 'fixed';
        finding.versions.fixed = '1.2.3';
        finding.references = [
          { kind: 'pull-request', ref: 'https://github.com/github/gh-aw-firewall/pull/1' },
        ];
      })
    );
    expect(errors.join('\n')).toMatch(/implementation\/test citation/);
  });

  it('rejects an unknown related finding ID', () => {
    const errors = validateFindings(
      mutate((finding) => {
        finding.related = ['NET-999'];
      })
    );
    expect(errors.join('\n')).toMatch(/related references unknown finding/);
  });
});

describe('diagnosis routing fixtures', () => {
  const fixtures: { name: string; query: Parameters<typeof searchFindings>[1]; expected: string }[] = [
    {
      name: 'ARC split-filesystem bind failure',
      query: {
        text: 'Bind-mounted workspace files are missing inside the agent container on our ARC runner',
        runner: 'arc-dind',
      },
      expected: 'A1',
    },
    {
      name: 'Squid denial',
      query: { text: 'curl failed: TCP_DENIED 403 Forbidden returned by the proxy for an outbound request' },
      expected: 'NET-001',
    },
    {
      name: 'DNS denial',
      query: { text: 'curl: (6) Could not resolve host: api.example.com, Temporary failure in name resolution' },
      expected: 'NET-002',
    },
    {
      name: 'enterprise Copilot header failure',
      query: {
        text: '400 Bad Request: Authorization header is badly formatted',
        provider: 'copilot',
      },
      expected: 'AUTH-001',
    },
    {
      name: 'API-proxy OIDC configuration error',
      query: {
        text: 'api-proxy reports that no OIDC token could be minted and ACTIONS_ID_TOKEN_REQUEST_URL is not available to the sidecar',
        authMode: 'github-oidc',
      },
      expected: 'AUTH-002',
    },
    {
      name: 'mcpg OIDC boundary failure',
      query: {
        text: 'mcpg / HTTP MCP GitHub server returns 401 for github-oidc authentication',
        authMode: 'github-oidc',
      },
      expected: 'AUTH-003',
    },
    {
      name: 'CI safe-output error',
      query: { text: 'safe output validation failed in the workflow run' },
      expected: 'CI-001',
    },
    {
      name: 'stale model catalogue projection before publication',
      query: { text: 'containers/api-proxy/model-information.pricing.generated.json: stale; run npm run models:generate' },
      expected: 'CI-014',
    },
    {
      name: 'alternative runtime failure',
      query: { text: 'OCI runtime create failed with runsc' },
      expected: 'RT-001',
    },
    {
      name: 'separate shared invocation destination',
      query: { text: 'storage-verification/invocation-state fails with storage-mount-propagation' },
      expected: 'RT-002',
    },
    {
      name: 'explicit rootfs verification copy capacity failure',
      query: { text: 'bounded-artifacts/rootfs-copy fails with ENOSPC' },
      expected: 'RT-003',
    },
    {
      name: 'transcript writer preflight',
      query: { text: 'preflight-session-log permission-denied' },
      expected: 'RT-004',
    },
    {
      name: 'trusted provider custom port routing',
      query: { text: 'Configured Ollama port 11434 is routed to port 80' },
      expected: 'NET-003',
    },
    {
      name: 'raw TLS versus CONNECT',
      query: { text: 'TLS handshake fails when the client ignores HTTPS_PROXY' },
      expected: 'NET-004',
    },
    {
      name: 'primary proxy startup ordering',
      query: { text: 'Anthropic OIDC initialization fails until the API-proxy token retry' },
      expected: 'AUTH-004',
    },
    {
      name: 'gateway backend readiness',
      query: { text: 'Enclave initialize returns 503 backend_unavailable' },
      expected: 'CI-002',
    },
    {
      name: 'regional admission token endpoint',
      query: { text: 'cloud-hypervisor-enclave-admission-token-acquisition' },
      expected: 'CI-003',
    },
    {
      name: 'suspected isolation regression',
      query: { text: 'The agent container can reach a domain that is not allowlisted' },
      expected: 'SEC-001',
    },
    {
      name: 'uv Python-install permission failure',
      query: { text: 'uv Permission denied under UV_PYTHON_INSTALL_DIR' },
      expected: 'B36',
    },
    {
      name: 'Claude apiKeyHelper missing in chroot',
      query: { text: 'apiKeyHelper failed: exited 127: /usr/local/bin/get-claude-key.sh: No such file or directory' },
      expected: 'B38',
    },
    {
      name: 'isolated IPv6 loopback DIFC host rejected before agent startup',
      query: {
        text: 'Invalid domain "::1": ports are not supported in domain entries. ' +
          'Use a bare domain without a port; domain entries do not configure ports.',
        runtime: 'docker',
      },
      expected: 'B40',
    },
    {
      name: 'unquoted IPv6 loopback DIFC host validation error',
      query: {
        text: 'Invalid domain ::1: ports are not supported in domain entries. ' +
          'Use a bare domain without a port; domain entries do not configure ports.',
        runtime: 'docker',
      },
      expected: 'B40',
    },
    {
      name: 'gVisor IPv6 loopback DIFC host validation error',
      query: {
        text: 'Invalid domain "::1": ports are not supported in domain entries',
        runtime: 'gvisor',
      },
      expected: 'B40',
    },
    {
      name: 'raw runsc IPv6 loopback DIFC host validation error',
      query: {
        text: 'Invalid domain "::1": ports are not supported in domain entries',
        runtime: 'runsc',
      },
      expected: 'B40',
    },
    {
      name: 'ordinary allowlist hostname with a port',
      query: {
        text: 'Invalid domain example.com:443: ports are not supported in domain entries. Use a bare domain without a port; domain entries do not configure ports.',
        runtime: 'docker',
      },
      expected: 'NET-010',
    },
    {
      name: 'rootless Docker agent cannot read MCP inputs',
      query: { text: 'Invalid MCP configuration: EACCES reading /tmp/gh-aw/mcp-config/mcp-servers.json' },
      expected: 'B39',
    },
    {
      name: 'rootless Docker audit file unreadable during redaction',
      query: { text: 'token-tracker-audit.jsonl redaction EACCES' },
      expected: 'B39',
    },
    {
      name: 'ARC rootless Docker audit file unreadable during redaction',
      query: {
        text: 'token-tracker-audit.jsonl redaction EACCES',
        runner: 'arc-dind', runtime: 'docker-rootless',
      },
      expected: 'B39',
    },
    {
      name: 'self-hosted rootless Docker audit file unreadable during redaction',
      query: {
        text: 'token-tracker-audit.jsonl redaction EACCES',
        runner: 'self-hosted', runtime: 'docker-rootless',
      },
      expected: 'B39',
    },
    {
      name: 'rootless Docker safeoutputs ownership warning',
      query: { text: 'Failed to transfer /gh-aw/safeoutputs ownership to chroot user' },
      expected: 'B39',
    },
    {
      name: 'no-sudo self-hosted setup cleanup',
      query: {
        text: 'sudo -n fails removing root-owned /tmp/gh-aw during setup or cleanup',
        runner: 'self-hosted', runtime: 'runc',
      },
      expected: 'B37',
    },
    {
      name: 'ARC/DinD Actions chroot identity validation',
      query: {
        text: 'runner.actions.arcDindChroot requires a non-root invoking user, UID and GID',
        runner: 'arc-dind', runtime: 'chroot',
      },
      expected: 'A32',
    },
    {
      name: 'Actions defaults reject non-Compose Cloud Hypervisor',
      query: {
        text: 'runner.actions requires a Compose agent',
        boundary: 'runner', runner: 'self-hosted', runtime: 'cloud-hypervisor',
      },
      expected: 'A32',
    },
    {
      name: 'Actions workspace validation on a non-ARC runner',
      query: {
        text: 'GITHUB_WORKSPACE must name an existing, absolute, non-root directory without symlinks',
        boundary: 'runner', runner: 'self-hosted', runtime: 'runc',
      },
      expected: 'A32',
    },
    {
      name: 'Actions runtime directory validation on a non-ARC runner',
      query: {
        text: 'runner.actions.runtimeDirectory must not overlap the writable /tmp/gh-aw handoff',
        boundary: 'runner', runner: 'github-hosted', runtime: 'gvisor',
      },
      expected: 'A32',
    },
    {
      name: 'self-hosted microVM inconclusive filesystem probe without topology hints',
      query: {
        text: 'Self-hosted microVM runtimes could not verify the shared runner/Docker filesystem',
        boundary: 'runner',
      },
      expected: 'D17',
    },
    {
      name: 'self-hosted Cloud Hypervisor Landlock preflight',
      query: {
        text: 'Self-hosted Cloud Hypervisor requires enabled Landlock',
        runner: 'self-hosted', runtime: 'cloud-hypervisor',
      },
      expected: 'D17',
    },
    {
      name: 'self-hosted NVX cgroup preflight',
      query: {
        text: 'Self-hosted NVX requires cgroup v2 CPU, memory, and PID controllers',
        runner: 'self-hosted', runtime: 'nvx',
      },
      expected: 'D17',
    },
    {
      name: 'no-sudo self-hosted installers',
      query: {
        text: 'Copilot or threat-detect installer calls sudo because the compiled command lacks --rootless',
        runner: 'self-hosted', runtime: 'chroot',
      },
      expected: 'B37',
    },
    {
      name: 'owner-only self-hosted MCP config',
      query: {
        text: 'MCP gateway or safeoutputs container cannot read runner-owned mode 0600 config',
        runner: 'self-hosted',
      },
      expected: 'B37',
    },
  ];

  for (const fixture of fixtures) {
    it(`routes ${fixture.name} to ${fixture.expected}`, () => {
      const matches = searchFindings(loaded, fixture.query);
      expect(matches.length).toBeGreaterThan(0);
      expect(matches[0].id).toBe(fixture.expected);
    });
  }

  it('routes the actual quoted IPv6 domain-validator output to B40', () => {
    let message = '';
    try {
      validateDomainOrPattern('::1');
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe(
      'Invalid domain "::1": ports are not supported in domain entries. ' +
        'Use a bare domain without a port; domain entries do not configure ports.'
    );
    expect(searchFindings(loaded, { text: message, runtime: 'docker' })[0]?.id).toBe('B40');
  });

  it('does not route an unrelated IPv6 connection refusal to B40', () => {
    const matches = searchFindings(loaded, {
      text: 'connect ECONNREFUSED ::1:18443',
      runtime: 'docker',
    });

    expect(matches.map(({ id }) => id)).not.toContain('B40');
  });

  it('returns no match for ambiguous input so the agent asks for a probe', () => {
    expect(searchFindings(loaded, { text: 'something went wrong' })).toEqual([]);
  });

  it('disqualifies explicit topology mismatches', () => {
    expect(
      searchFindings(loaded, {
        text: '400 Bad Request: Authorization header is badly formatted',
        provider: 'anthropic',
      }).map((match) => match.id)
    ).not.toContain('AUTH-001');
  });
});

describe('diagnosis discovery surfaces', () => {
  const read = (relative: string) => fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');

  it('exposes the diagnose-awf skill with a routing description', () => {
    const skill = read('.github/skills/diagnose-awf/SKILL.md');
    expect(skill).toMatch(/^---\nname: diagnose-awf\n/);
    for (const keyword of ['auth', 'ARC', 'runtime', 'Squid', 'DNS', 'CI', 'security']) {
      expect(skill).toContain(keyword);
    }
    expect(skill).toContain('docs/diagnostics/README.md');
  });

  it('mirrors the skill into the .claude/skills layout', () => {
    expect(read('.claude/skills/diagnose-awf/SKILL.md')).toBe(
      read('.github/skills/diagnose-awf/SKILL.md')
    );
  });

  it('links the registry from the diagnosis and troubleshooting docs', () => {
    expect(read('docs/diagnosing-awf-failures.md')).toContain('docs/diagnostics');
    expect(read('docs/troubleshooting.md')).toContain('docs/diagnostics');
    expect(read('README.md')).toContain('docs/diagnostics');
  });

  it('marks generated artifacts as generated', () => {
    for (const relative of [
      '.github/workflows/shared/diagnosis-findings.md',
      '.github/agents/diagnose-awf.md',
    ]) {
      expect(read(relative)).toContain('Do not edit by hand');
    }
  });
});
