import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

describe('agent entrypoint output routing', () => {
  it('keeps complete command stdout parseable as JSON', () => {
    const entrypoint = path.join(__dirname, '..', 'containers', 'agent', 'entrypoint.sh');
    const result = spawnSync(
      '/bin/bash',
      [
        '-c',
        [
          'source "$1"',
          'export AWF_COMMAND_STDOUT_ONLY=1',
          'configure_output_routing',
          'print_banner',
          'run_command_with_stdout printf \'%s\' \'{"models":[]}\'',
        ].join('\n'),
        'entrypoint-output-test',
        entrypoint,
      ],
      { encoding: 'utf8' },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ models: [] });
    expect(result.stderr).toContain('[entrypoint] Agentic Workflow Firewall');
    expect(result.stdout).not.toContain('[entrypoint]');
  });

  describe('agent entrypoint module layout', () => {
    const agentDirectory = path.join(__dirname, '..', 'containers', 'agent');
    const modules = [
      'identity-dns-ssl.sh',
      'agent-config.sh',
      'chroot-mounts.sh',
      'chroot-staging.sh',
      'chroot-shims.sh',
      'chroot-env.sh',
      'execution.sh',
    ];
    let directory: string;
    let stagedEntrypoint: string;
    let cwd: string;

    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-entrypoint-'));
      const installation = path.join(directory, 'agent installation with spaces');
      fs.mkdirSync(installation);
      stagedEntrypoint = path.join(installation, 'agent entrypoint.sh');
      fs.copyFileSync(path.join(agentDirectory, 'entrypoint.sh'), stagedEntrypoint);
      fs.cpSync(path.join(agentDirectory, 'lib'), path.join(installation, 'lib'), { recursive: true });
      cwd = path.join(directory, 'unrelated working directory');
      fs.mkdirSync(cwd);
    });

    afterEach(() => {
      fs.rmSync(directory, { recursive: true, force: true });
    });

    it('sources explicit script-relative modules without running main or changing cwd', () => {
      const result = spawnSync('/bin/bash', ['-c', [
        'source "$1"',
        'declare -F main configure_output_routing setup_user_identity build_path_script run_chroot_command >/dev/null',
        // append_toolcache_bins belongs to a generated heredoc, not the entrypoint shell.
        'if declare -F append_toolcache_bins >/dev/null; then exit 1; fi',
        'printf "%s" "$PWD"',
      ].join('\n'), 'entrypoint-layout-test', stagedEntrypoint], { cwd, encoding: 'utf8' });

      expect(result.status).toBe(0);
      expect(result.stdout).toBe(cwd);
      expect(result.stderr).toBe('');
      const orchestrator = fs.readFileSync(stagedEntrypoint, 'utf8');
      expect(orchestrator.match(/^\w+\(\) \{/gm)).toEqual(['main() {']);
      for (const module of modules) {
        expect(orchestrator).toContain(`source "\${AWF_ENTRYPOINT_DIR}/lib/${module}"`);
      }
    });

    it.each(modules)('fails closed before launch when %s is missing', (module) => {
      fs.unlinkSync(path.join(path.dirname(stagedEntrypoint), 'lib', module));
      // A fresh shell keeps errexit active, unlike sourcing in an if condition.
      const result = spawnSync('/bin/bash', ['-c',
        'source "$1"; printf COMMAND_LAUNCHED', 'entrypoint-layout-test', stagedEntrypoint],
      { cwd, encoding: 'utf8' });

      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(`/lib/${module}`);
    });

    it.each(['Dockerfile', 'Dockerfile.minimal'])('packages the modules in %s', (dockerfile) => {
      const source = fs.readFileSync(path.join(agentDirectory, dockerfile), 'utf8');
      expect(source).toMatch(/^COPY entrypoint\.sh \/usr\/local\/bin\/entrypoint\.sh$/m);
      expect(source).toMatch(/^COPY lib\/ \/usr\/local\/bin\/lib\/$/m);
    });

    it.each(['false', 'true'])('preserves startup order and command arguments (chroot=%s)', (chroot) => {
      const startup = [
        'configure_output_routing', 'print_banner', 'setup_user_identity', 'configure_dns',
        'configure_ssl_certs', 'wait_for_iptables', 'check_service_health',
        'configure_claude_api_key', 'configure_jvm_proxy', 'warn_codex_auto_model',
        'log_environment_details', 'determine_capabilities_to_drop', 'log_execution_context',
      ];
      const result = spawnSync('/bin/bash', ['-c', [
        'source "$1"',
        'shift',
        ...startup.map((name) => `${name}() { printf '%s\\n' '${name}'; }`),
        'run_chroot_command() { printf "%s\\n" chroot "$@"; }',
        'run_non_chroot_command() { printf "%s\\n" non-chroot "$@"; }',
        'main "$@"',
      ].join('\n'), 'entrypoint-layout-test', stagedEntrypoint, 'argument with spaces', 'literal;$value'], {
        cwd, encoding: 'utf8',
        env: { ...process.env, AWF_CHROOT_ENABLED: chroot, AWF_AGENT_RUNTIME_START_FILE: '' },
      });

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout.trim().split('\n')).toEqual([
        ...startup, chroot === 'true' ? 'chroot' : 'non-chroot', 'argument with spaces', 'literal;$value',
      ]);
    });

    it('mounts procfs with credential-hiding options before command execution', () => {
      const result = spawnSync('/bin/bash', ['-c', [
        'source "$1"',
        'mkdir() { :; }',
        'mount() { printf "%s\\n" "$@"; }',
        'mount_host_procfs',
      ].join('\n'), 'entrypoint-layout-test', stagedEntrypoint], { cwd, encoding: 'utf8' });

      expect(result.status).toBe(0);
      expect(result.stdout.split('\n').slice(0, 6)).toEqual([
        '-t', 'proc', '-o', 'nosuid,nodev,noexec,hidepid=2', 'proc', '/host/proc',
      ]);
    });

    it('refuses to proceed if the protected procfs mount fails', () => {
      const result = spawnSync('/bin/bash', ['-c', [
        'source "$1"',
        'mkdir() { :; }',
        'mount() { return 1; }',
        'mount_host_procfs',
        'printf COMMAND_LAUNCHED',
      ].join('\n'), 'entrypoint-layout-test', stagedEntrypoint], { cwd, encoding: 'utf8' });

      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Failed to mount procfs');
      expect(result.stdout).not.toContain('COMMAND_LAUNCHED');
    });

    it.each([
      ['true', 'cap_sys_chroot,cap_sys_admin'],
      ['false', ''],
    ])('preserves capability selection (chroot=%s)', (chroot, capabilities) => {
      const result = spawnSync('/bin/bash', ['-c', [
        'source "$1"',
        'determine_capabilities_to_drop >/dev/null',
        'printf "%s" "$CAPS_TO_DROP"',
      ].join('\n'), 'entrypoint-layout-test', stagedEntrypoint], {
        cwd, encoding: 'utf8', env: { ...process.env, AWF_CHROOT_ENABLED: chroot },
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toBe(capabilities);
    });

    it('lets the child cache tokens before clearing the parent and repairing permissions', () => {
      const trace = path.join(directory, 'token-order');
      const result = spawnSync('/bin/bash', ['-c', [
        'source "$1"',
        'export OPENAI_API_KEY=entrypoint-fixture-value',
        'trace="$2"',
        'relax_gh_aw_shared_permissions() {',
        '  [ -z "${OPENAI_API_KEY:-}" ] || exit 99',
        '  printf "cleanup\\n" >> "$trace"',
        '}',
        'run_agent_with_token_protection bash -c \'',
        '  [ "$OPENAI_API_KEY" = entrypoint-fixture-value ] || exit 98',
        '  printf "child-cached\\n" >> "$1"',
        '  exit 42',
        '\' _ "$trace"',
      ].join('\n'), 'entrypoint-layout-test', stagedEntrypoint, trace], {
        cwd, encoding: 'utf8', env: { PATH: process.env.PATH },
      });

      expect(result.status).toBe(42);
      expect(result.stderr).toContain('Unset OPENAI_API_KEY');
      expect(fs.readFileSync(trace, 'utf8')).toBe('child-cached\ncleanup\n');
    });
  });

  it('preserves normal entrypoint output when stdout-only mode is disabled', () => {
    const entrypoint = path.join(__dirname, '..', 'containers', 'agent', 'entrypoint.sh');
    const result = spawnSync(
      '/bin/bash',
      [
        '-c',
        [
          'source "$1"',
          'configure_output_routing',
          'print_banner',
          'run_command_with_stdout printf \'%s\' \'command-output\'',
        ].join('\n'),
        'entrypoint-output-test',
        entrypoint,
      ],
      { encoding: 'utf8' },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('[entrypoint] Agentic Workflow Firewall');
    expect(result.stdout).toContain('command-output');
  });

  it('keeps setup diagnostics out of both command capture streams', () => {
    const entrypoint = path.join(__dirname, '..', 'containers', 'agent', 'entrypoint.sh');
    const result = spawnSync(
      '/bin/bash',
      [
        '-c',
        [
          'source "$1"',
          'export AWF_CAPTURE_COMMAND_OUTPUT=1',
          'configure_output_routing',
          'print_banner',
          'run_command_with_stdout bash -c \'printf stdout-bytes; printf stderr-bytes >&2\'',
        ].join('\n'),
        'entrypoint-output-test',
        entrypoint,
      ],
      { encoding: 'utf8' },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('stdout-bytes');
    expect(result.stderr).toBe('stderr-bytes');
  });
});
