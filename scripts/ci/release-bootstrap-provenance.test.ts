import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { execFileSync, spawnSync } from 'child_process';
import * as yaml from 'js-yaml';

const root = path.resolve(__dirname, '../..');
const installer = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
type Step = {
  name: string;
  id?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
const action = yaml.load(fs.readFileSync(path.join(root, 'action.yml'), 'utf8')) as {
  runs: { steps: Step[] };
};
const installAction = action.runs.steps.find(step => step.name === 'Install awf')!.run!;
const pullAction = action.runs.steps.find(step => step.name === 'Pull Docker images')!.run!;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-bootstrap-provenance-'));
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const tag = 'v1.2.3';
const images = [
  'squid', 'agent', 'agent-act', 'api-proxy', 'router', 'cli-proxy',
  'enclave-script', 'enclave-agent', 'enclave-mcp-server',
];
let sequence = 0;

function fixture(options: { bundle?: boolean; identityTag?: string; containers?: string; helper?: boolean } = {}) {
  const directory = path.join(scratch, String(sequence++));
  const bin = path.join(directory, 'bin');
  const assets = path.join(directory, 'assets');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(assets);
  fs.mkdirSync(path.join(directory, 'installed'));
  const payload = options.bundle ? '#!/usr/bin/env node\nconsole.log("awf");\n' : 'test ELF payload\n';
  const helper = fs.readFileSync(path.join(root, 'scripts/enclave-storage-helper.py'), 'utf8')
    .replace(/^VERSION = "[^"]+"$/m, 'VERSION = "1.2.3"');
  const containers = options.containers ??
    images.map(image => `ghcr.io/github/gh-aw-firewall/${image}@sha256:${'a'.repeat(64)}\n`).join('');
  const checksums = [
    `${hash(payload)}  awf-linux-x64`,
    `${hash(payload)}  awf-bundle.js`,
    `${hash(containers)}  containers.txt`,
    ...(options.helper === false ? [] : [`${hash(helper)}  enclave-storage-helper.py`]),
    '',
  ].join('\n');
  for (const [name, content] of Object.entries({
    'awf-linux-x64': payload,
    'awf-bundle.js': payload,
    'checksums.txt': checksums,
    'containers.txt': containers,
    ...(options.helper === false ? {} : { 'enclave-storage-helper.py': helper }),
    'release-identity.txt': `${hash(checksums)}  refs/tags/${options.identityTag ?? tag}\n`,
  })) fs.writeFileSync(path.join(assets, name), content);
  const scripts = {
    gh: `#!/bin/bash
printf '%s\\n' "$*" >> "$CASE_DIR/gh-invocations.log"
if [ "$3" = "--help" ]; then
  [ "\${GH_NO_SUPPORT:-}" != "1" ] || exit 1
  if [ "\${GH_MISSING_FLAG:-}" != "1" ]; then
    echo "--signer-workflow --deny-self-hosted-runners"
  fi
  if [ "\${GH_LARGE_HELP:-}" = "1" ]; then
    # Exceed the pipe buffer so an early-exiting reader reliably breaks the writer.
    set -e
    for ((i = 0; i < 16384; i++)); do
      printf '%s\\n' 'Additional attestation verify help text'
    done
  fi
  exit "\${GH_HELP_STATUS:-0}"
fi
printf '%s\\n' "$*" >> "$CASE_DIR/gh.log"
printf '%s:%s:%s:%s\\n' "\${GH_TOKEN:+present}" "\${GITHUB_TOKEN:+present}" \
  "\${GH_ENTERPRISE_TOKEN:+present}" "\${GITHUB_ENTERPRISE_TOKEN:+present}" >> "$CASE_DIR/gh-auth.log"
[ "$1 $2" = "attestation verify" ] || exit 51
[[ "$*" == *"--hostname github.com"* ]] || exit 52
[[ "$*" == *"--repo github/gh-aw-firewall"* ]] || exit 53
[[ "$*" == *"--signer-workflow github/gh-aw-firewall/.github/workflows/release.yml"* ]] || exit 54
[[ "$*" == *"--cert-oidc-issuer https://token.actions.githubusercontent.com"* ]] || exit 55
[[ "$*" == *"--deny-self-hosted-runners"* ]] || exit 56
if [ "\${VERIFY_ANONYMOUS:-}" = "1" ]; then
  [[ -z "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}\${GH_ENTERPRISE_TOKEN:-}\${GITHUB_ENTERPRISE_TOKEN:-}" ]] || exit 58
  [[ "$GH_HOST" == github.com && "$GH_CONFIG_DIR" == "$CASE_DIR/"*/gh-config.* ]] || exit 59
  [[ -d "$GH_CONFIG_DIR" && -z "$(ls -A "$GH_CONFIG_DIR")" ]] || exit 62
  [[ "$4" == --bundle && -s "$5" ]] || exit 60
  expected='{"signature":"fixture"}'
  [ "$(cat "$5")" = "\${EXPECTED_BUNDLES:-$expected}" ] || exit 61
fi
if [ -n "\${FAIL_ATTESTATION:-}" ] && [[ "$3" == *"$FAIL_ATTESTATION"* ]]; then
  echo "\${ATTESTATION_ERROR:-attestation rejected}" >&2
  exit 57
fi
`,
    curl: `#!/bin/bash
url=""
printf '%s\\n' "$*" >> "$CASE_DIR/curl-invocations.log"
printf '%s\\n' "\${GITHUB_TOKEN:+present}" >> "$CASE_DIR/curl-auth-env.log"
if [ "\${VERIFY_ANONYMOUS:-}" = "1" ] && [[ "$*" == *"Authorization:"* ]]; then exit 58; fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) output="$2"; shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
asset="\${url##*/}"
printf '%s\\n' "$asset" >> "$CASE_DIR/curl.log"
if [[ "$url" == https://api.github.com/repos/github/gh-aw-firewall/attestations/sha256:* ]]; then
  [ "\${ATTESTATION_API_STATUS:-0}" = 0 ] || exit "$ATTESTATION_API_STATUS"
  if [ -n "\${ATTESTATION_RESPONSE:-}" ]; then
    printf '%s\\n' "$ATTESTATION_RESPONSE"
  else
    printf '%s\\n' '{"attestations":[{"bundle":{"signature":"fixture"}}]}'
  fi
  exit
fi
if [ "$url" = "https://bundles.example.test/fixture" ]; then
  [ "\${BUNDLE_STATUS:-0}" = 0 ] || exit "$BUNDLE_STATUS"
  response='{"signature":"fixture"}'
  printf '%s\\n' "\${BUNDLE_RESPONSE:-$response}"
  exit
fi
if [ "$asset" = latest ]; then
  [ "\${CURL_LATEST_STATUS:-0}" = "0" ] || { echo "latest lookup failed" >&2; exit "$CURL_LATEST_STATUS"; }
  printf '{"tag_name": "%s"}\\n' "\${LATEST_TAG:-v1.2.3}"
  exit
fi
cp "$CASE_DIR/assets/$asset" "$output"
`,
    file: '#!/bin/bash\necho "$1: ELF 64-bit LSB executable"\n',
    uname: '#!/bin/bash\nif [ "$1" = "-s" ]; then echo Linux; else echo x86_64; fi\n',
    docker: '#!/bin/bash\nprintf "%s\\n" "$*" >> "$CASE_DIR/docker.log"\nexit "${DOCKER_STATUS:-0}"\n',
    node: '#!/bin/bash\n[ "\${NODE_STATUS:-0}" = "0" ] || exit "$NODE_STATUS"\necho v22.0.0\n',
    'helper-installer': `#!/bin/bash
cat > "$CASE_DIR/helper-install-body"
printf '%s\\n' "$*" >> "$CASE_DIR/helper-install.log"
grep -q 'VERSION = "1.2.3"' "$1"
`,
    'helper-host-check': `#!/bin/bash
printf "%s" "\${GH_TOKEN+x}" > ${JSON.stringify(path.join(directory, 'helper-host-check-token'))}
[ ! -e ${JSON.stringify(path.join(directory, 'unsupported-storage-host'))} ] || exit 1
`,
  };
  for (const [name, script] of Object.entries(scripts)) {
    fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
  }
  return {
    directory,
    assets,
    run(target: 'installer' | 'action' | 'pull', overrides: Record<string, string> = {}, args: string[] = []) {
      if (overrides.UNSUPPORTED_STORAGE_HOST) {
        fs.writeFileSync(path.join(directory, 'unsupported-storage-host'), '');
      }
      const script = target === 'installer'
        ? installer.replace(/\nmain "\$@"\s*$/, '\n')
          .replace('TEMP_DIR=$(mktemp -d -t awf-install.XXXXXX)',
            'TEMP_DIR="$CASE_DIR/downloads"; mkdir "$TEMP_DIR"')
          .replace('/usr/bin/python3 -I - "$TEMP_DIR/$helper" "${VERSION#v}" "${SUDO_UID:-}"',
            '"$CASE_DIR/bin/helper-installer" "$TEMP_DIR/$helper" "${VERSION#v}" "${SUDO_UID:-}"')
          .replace('/usr/bin/python3 -I "$TEMP_DIR/$helper" check-install-host',
            '"$CASE_DIR/bin/helper-host-check" "$TEMP_DIR/$helper"') +
          '\ncheck_sudo() { :; }\n' +
          // Keep installer writes inside the private fixture directory.
          'INSTALL_DIR="$CASE_DIR/installed"\nmain "$INPUT_VERSION" "$@"\n'
        : target === 'action' ? installAction : pullAction;
      return spawnSync('bash', ['-c', script, 'test', ...args], {
        cwd: directory,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          CASE_DIR: directory,
          AWF_VERSION: '',
          AWF_FORCE_BINARY: options.bundle ? '' : '1',
          INPUT_VERSION: tag,
          GH_TOKEN: '',
          GITHUB_TOKEN: '',
          GH_ENTERPRISE_TOKEN: '',
          GITHUB_ENTERPRISE_TOKEN: '',
          GITHUB_SERVER_URL: 'https://github.com',
          RUNNER_TEMP: directory,
          GITHUB_OUTPUT: path.join(directory, 'output'),
          GITHUB_PATH: path.join(directory, 'github-path'),
          ...overrides,
        },
      });
    },
    log(name: string) {
      const file = path.join(directory, name);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    },
  };
}

afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

describe('release bootstrap authentication', () => {
  it('validates the isolated signed fixtures used by composite-action CI', () => {
    execFileSync(process.execPath, ['--test', 'scripts/ci/action-fixture-smoke.cjs'], { cwd: root, stdio: 'pipe' });
  }, 30000);

  it('isolates action fixtures from the optional live attested-release test', () => {
    const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/test-action.yml'), 'utf8')) as {
      jobs: Record<string, { if?: string; steps: Step[] }>;
    };
    for (const name of ['test-action-latest', 'test-action-specific-version', 'test-action-with-images']) {
      const steps = workflow.jobs[name].steps;
      const prepare = steps.findIndex(step => step.run === 'node scripts/ci/setup-action-test-fixtures.cjs');
      const install = steps.findIndex(step => step.uses === './');
      expect(prepare).toBeGreaterThanOrEqual(0);
      expect(prepare).toBeLessThan(install);
      expect(steps[install].with?.version).toBe(name === 'test-action-latest' ? undefined : tag);
      expect(steps.some(step => step.run?.includes('verified.log'))).toBe(true);
    }
    const live = workflow.jobs['test-action-live-attested-release'];
    expect(live.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(live.steps.some(step => step.run?.includes('setup-action-test-fixtures'))).toBe(false);
    expect(live.steps.find(step => step.uses === './')?.with?.['pull-images']).toBe('true');
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps.filter(step => step.run)) {
        expect(spawnSync('bash', ['-n'], { input: step.run, encoding: 'utf8' }).status).toBe(0);
      }
    }
  });

  it.each(['installer', 'action'] as const)('installs an authenticated %s payload', target => {
    const f = fixture();
    const result = f.run(target, target === 'installer' ? { GH_TOKEN: 'present' } : {});
    expect(result.stderr + result.stdout).not.toContain('::error::');
    expect(result.status).toBe(0);
    const destination = path.join(f.directory, target === 'installer' ? 'installed/awf' : 'awf-bin/awf');
    const fd = fs.openSync(destination, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const installed = fs.fstatSync(fd);
      expect(installed.isFile() && (installed.mode & 0o111) !== 0).toBe(true);
      expect(fs.readFileSync(fd, 'utf8')).toBe('test ELF payload\n');
    } finally {
      fs.closeSync(fd);
    }
    const calls = f.log('gh.log').trim().split('\n');
    expect(calls[0]).toContain('release-identity.txt');
    expect(calls[1]).toContain('checksums.txt');
    expect(calls[2]).toContain('awf-linux-x64');
    if (target === 'action') {
      expect(calls[3]).toContain('containers.txt');
      expect(f.log('output')).toContain(`squid=sha256:${'a'.repeat(64)}`);
    } else {
      expect(calls).toHaveLength(3);
      expect(f.log('curl.log')).not.toContain('enclave-storage-helper.py');
      expect(f.log('helper-install.log')).toBe('');
    }
  });

  for (const target of ['installer', 'action'] as const) {
    it.each([
      'https://acme.ghe.com',
      'https://github.company.com',
    ])(`${target} verifies public attestations anonymously from %s`, serverUrl => {
      const f = fixture();
      const config = path.join(f.directory, 'original-config');
      fs.mkdirSync(config);
      fs.writeFileSync(path.join(config, 'hosts.yml'), 'untrusted fixture config\n');
      const result = f.run(target, {
        GITHUB_SERVER_URL: serverUrl,
        GH_HOST: new URL(serverUrl).hostname,
        GH_CONFIG_DIR: config,
        GH_TOKEN: 'enterprise-fixture',
        GITHUB_TOKEN: 'enterprise-fixture',
        GH_ENTERPRISE_TOKEN: 'enterprise-fixture',
        GITHUB_ENTERPRISE_TOKEN: 'enterprise-fixture',
        VERIFY_ANONYMOUS: '1',
        INPUT_VERSION: target === 'installer' ? '' : 'latest',
      });
      expect(result.status).toBe(0);
      const calls = f.log('gh.log').trim().split('\n');
      expect(calls).toHaveLength(target === 'installer' ? 3 : 4);
      for (const call of calls) expect(call).toContain('--bundle');
      expect(f.log('gh-auth.log').trim().split('\n')).toEqual(calls.map(() => ':::'));
      expect(f.log('curl.log').trim().split('\n').filter(asset => asset.startsWith('sha256:')))
        .toHaveLength(calls.length);
      if (target === 'action') {
        expect(f.log('curl-invocations.log').split('\n').find(line => line.includes('/releases/latest')))
          .toMatch(/^-q /);
      }
      expect(fs.readFileSync(path.join(config, 'hosts.yml'), 'utf8')).toBe('untrusted fixture config\n');
      const installDirectory = path.join(f.directory, target === 'installer' ? 'downloads' : 'awf-bin');
      if (fs.existsSync(installDirectory)) {
        expect(fs.readdirSync(installDirectory).some(name => name.startsWith('gh-config.'))).toBe(false);
      }
      // Credential removal is confined to the verifier subprocess.
      expect(f.log('curl-auth-env.log').trim().split('\n').every(line => line === 'present')).toBe(true);
      expect(fs.existsSync(path.join(f.directory, target === 'installer' ? 'installed/awf' : 'awf-bin/awf'))).toBe(true);
    });

    it.each([
      ['URL-only', '{"attestations":[{"bundle":null,"bundle_url":"https://bundles.example.test/fixture"}]}', '{"signature":"fixture"}'],
      ['mixed', '{"attestations":[{"bundle":null,"bundle_url":"https://bundles.example.test/fixture"},{"bundle":{"signature":"fixture"}}]}', '{"signature":"fixture"}\n{"signature":"fixture"}'],
    ])(`${target} verifies %s bundles anonymously`, (_kind, response, expected) => {
      const f = fixture();
      const result = f.run(target, {
        GITHUB_SERVER_URL: 'https://acme.ghe.com',
        GITHUB_TOKEN: 'enterprise-fixture',
        VERIFY_ANONYMOUS: '1',
        ATTESTATION_RESPONSE: response,
        EXPECTED_BUNDLES: expected,
      });
      expect(result.stderr + result.stdout).not.toContain('Release provenance lookup failed');
      expect(result.status).toBe(0);
      const requests = f.log('curl-invocations.log').trim().split('\n')
        .filter(line => line.split(/\s+/).some(token => {
          try {
            const u = new URL(token);
            return u.protocol === 'https:' && u.host === 'bundles.example.test' && u.pathname === '/fixture';
          } catch {
            return false;
          }
        }));
      expect(requests).toHaveLength(target === 'installer' ? 3 : 4);
      for (const request of requests) expect(request).toMatch(/^-q .*--proto =https --proto-redir =https -- /);
    });

    it.each(['https://github.com', ''])(`${target} retains github.com authentication (server URL=%s)`, serverUrl => {
      const f = fixture();
      const result = f.run(target, {
        GITHUB_SERVER_URL: serverUrl,
        GH_TOKEN: 'public-fixture',
        GITHUB_TOKEN: 'public-fixture',
      });
      expect(result.status).toBe(0);
      expect(f.log('gh.log')).not.toContain('--bundle');
      expect(f.log('gh-auth.log').trim().split('\n').every(line => line === 'present:present::')).toBe(true);
      expect(f.log('curl.log')).not.toContain('sha256:');
    });

    it.each<Record<string, string>>([
      { ATTESTATION_API_STATUS: '22' },
      { ATTESTATION_RESPONSE: '{"attestations":[]}' },
      { ATTESTATION_RESPONSE: 'invalid JSON' },
      { ATTESTATION_RESPONSE: '{"attestations":[{"bundle":null}]}' },
      { ATTESTATION_RESPONSE: '{"attestations":[{"bundle":null,"bundle_url":"http://example.test/fixture"}]}' },
      { ATTESTATION_RESPONSE: '{"attestations":[{"bundle":null,"bundle_url":"https://bundles.example.test/fixture"}]}', BUNDLE_STATUS: '22' },
      { ATTESTATION_RESPONSE: '{"attestations":[{"bundle":null,"bundle_url":"https://bundles.example.test/fixture"}]}', BUNDLE_RESPONSE: 'invalid JSON' },
      { ATTESTATION_RESPONSE: '{"attestations":[{"bundle":null,"bundle_url":"https://bundles.example.test/fixture"}]}', BUNDLE_RESPONSE: 'null' },
      { FAIL_ATTESTATION: 'release-identity.txt' },
    ])(`${target} fails closed on enterprise attestation lookup or verification failure: %j`, failure => {
      const f = fixture();
      const result = f.run(target, {
        GITHUB_SERVER_URL: 'https://acme.ghe.com',
        GH_TOKEN: 'enterprise-fixture',
        GITHUB_TOKEN: 'enterprise-fixture',
        VERIFY_ANONYMOUS: '1',
        ...failure,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr + result.stdout).toMatch(/Release provenance (lookup|verification) failed/);
      expect(fs.existsSync(path.join(f.directory, 'installed/awf'))).toBe(false);
      expect(fs.existsSync(path.join(f.directory, 'awf-bin/awf'))).toBe(false);
      expect(f.log('github-path')).toBe('');
    });
  }

  it('retains curl configuration and authentication for public action latest lookups', () => {
    const f = fixture();
    const result = f.run('action', { INPUT_VERSION: 'latest', GITHUB_TOKEN: 'public-fixture' });
    expect(result.status).toBe(0);
    expect(f.log('curl-invocations.log').split('\n').find(line => line.includes('/releases/latest')))
      .toMatch(/^-fsSL .*Authorization:/);
  });

  it.each([false, true])('installs a pinned CLI without gh or identity metadata (bundle=%s)', bundle => {
    const f = fixture({ bundle });
    const digest = hash(fs.readFileSync(path.join(f.assets, 'checksums.txt'), 'utf8'));
    fs.unlinkSync(path.join(f.assets, 'release-identity.txt'));
    const result = f.run('installer', { GH_NO_SUPPORT: '1' }, ['--checksums-sha256', digest.toUpperCase()]);
    expect(result.status).toBe(0);
    expect(f.log('gh-invocations.log')).toBe('');
    expect(f.log('curl.log')).not.toMatch(/release-identity|enclave-storage-helper|latest/);
    expect(fs.existsSync(path.join(f.directory, 'installed/awf'))).toBe(true);
  });

  it.each([false, true])('installs a pinned CLI when Sigstore is blocked (bundle=%s)', bundle => {
    const f = fixture({ bundle });
    const digest = hash(fs.readFileSync(path.join(f.assets, 'checksums.txt'), 'utf8'));
    const result = f.run('installer', {
      FAIL_ATTESTATION: '.',
      ATTESTATION_ERROR: 'public good verifier is not available (initialization may have failed)',
    }, ['--checksums-sha256', digest]);
    expect(result.status).toBe(0);
    expect(f.log('gh-invocations.log')).toBe('');
    expect(f.log('curl.log').trim().split('\n')).toEqual([
      'checksums.txt', bundle ? 'awf-bundle.js' : 'awf-linux-x64',
    ]);
    expect(fs.existsSync(path.join(f.directory, 'installed/awf'))).toBe(true);
  });

  it('supports rootless pinned installation into the user bin directory', () => {
    const f = fixture({ bundle: true });
    const digest = hash(fs.readFileSync(path.join(f.assets, 'checksums.txt'), 'utf8'));
    const result = f.run('installer', { HOME: f.directory }, ['--checksums-sha256', digest, '--rootless']);
    expect(result.status).toBe(0);
    expect(fs.existsSync(path.join(f.directory, '.local/bin/awf'))).toBe(true);
    expect(f.log('gh-invocations.log')).toBe('');
  });

  it.each([
    ['--checksums-sha256'],
    ['--checksums-sha256', 'not-a-digest'],
    ['--checksums-sha256', 'a'.repeat(64), '--checksums-sha256', 'a'.repeat(64)],
    ['--rootless', '--install-enclave-storage-helper'],
    ['--unknown'],
  ])('rejects invalid installer arguments before download: %j', (...args) => {
    const f = fixture();
    expect(f.run('installer', {}, args).status).not.toBe(0);
    expect(f.log('curl.log')).toBe('');
  });

  it('requires an explicit version for a manifest pin instead of resolving latest', () => {
    const f = fixture();
    const result = f.run('installer', { INPUT_VERSION: '' }, ['--checksums-sha256', 'a'.repeat(64)]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('explicit release version');
    expect(f.log('curl.log')).toBe('');
  });

  it('reports latest release lookup failures instead of exiting before diagnostics', () => {
    const f = fixture();
    const result = f.run('installer', { INPUT_VERSION: '', CURL_LATEST_STATUS: '22' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('latest lookup failed');
    expect(result.stderr).toContain('Failed to fetch latest version from GitHub API');
  });

  it('falls back to the standalone binary when the Node.js shim fails', () => {
    const f = fixture({ bundle: true });
    const result = f.run('installer', { NODE_STATUS: '1' });
    expect(result.status).toBe(0);
    expect(f.log('curl.log')).toContain('awf-linux-x64');
  });

  it('accepts a pinned AWF_VERSION and a binary-mode checksum entry', () => {
    const f = fixture();
    const manifest = path.join(f.assets, 'checksums.txt');
    fs.writeFileSync(manifest, fs.readFileSync(manifest, 'utf8').replace('  awf-linux-x64', ' *awf-linux-x64'));
    const digest = hash(fs.readFileSync(manifest, 'utf8'));
    expect(f.run('installer', { INPUT_VERSION: '', AWF_VERSION: tag },
      ['--checksums-sha256', digest]).status).toBe(0);
    expect(f.log('gh-invocations.log')).toBe('');
    expect(f.log('curl.log')).not.toContain('latest');
  });

  it.each(['manifest', 'payload', 'duplicate', 'missing', 'malformed', 'suffix'])('fails closed on pinned %s corruption', failure => {
    const f = fixture();
    const manifest = path.join(f.assets, 'checksums.txt');
    if (failure === 'duplicate') fs.appendFileSync(manifest, `${hash('test ELF payload\n')}  awf-linux-x64\n`);
    if (failure === 'missing') fs.writeFileSync(manifest, `${hash('other')}  other\n`);
    if (failure === 'malformed') fs.writeFileSync(manifest, 'invalid  awf-linux-x64\n');
    if (failure === 'suffix') fs.writeFileSync(manifest, `${hash('test ELF payload\n')}  awf-linux-x64 backup\n`);
    const digest = hash(fs.readFileSync(manifest, 'utf8'));
    if (failure === 'manifest') {
      const payload = 'substituted payload\n';
      fs.writeFileSync(path.join(f.assets, 'awf-linux-x64'), payload);
      fs.writeFileSync(manifest, `${hash(payload)}  awf-linux-x64\n`);
    }
    if (failure === 'payload') fs.appendFileSync(path.join(f.assets, 'awf-linux-x64'), 'changed\n');
    const result = f.run('installer', {}, ['--checksums-sha256', digest]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/verification failed|exactly one checksum|Invalid checksum/);
    expect(fs.existsSync(path.join(f.directory, 'installed/awf'))).toBe(false);
    expect(f.log('gh-invocations.log')).toBe('');
    if (failure === 'manifest') expect(f.log('curl.log').trim()).toBe('checksums.txt');
  });

  it('keeps all provenance checks when a pinned install explicitly provisions the helper', () => {
    const f = fixture();
    const digest = hash(fs.readFileSync(path.join(f.assets, 'checksums.txt'), 'utf8'));
    const result = f.run('installer', { GH_TOKEN: 'present' },
      ['--checksums-sha256', digest, '--install-enclave-storage-helper']);
    expect(result.status).toBe(0);
    const calls = f.log('gh.log').trim().split('\n');
    expect(calls).toHaveLength(4);
    expect(calls[0]).toContain('release-identity.txt');
    expect(calls[1]).toContain('checksums.txt');
    expect(calls[2]).toContain('awf-linux-x64');
    expect(calls[3]).toContain('enclave-storage-helper.py');
    expect(f.log('helper-install.log')).toContain('1.2.3');
    expect(f.log('helper-host-check-token')).toBe('');
  });

  it('authenticates the lightweight bundle before installation', () => {
    const f = fixture({ bundle: true });
    expect(f.run('installer').status).toBe(0);
    expect(f.log('gh.log')).toContain('awf-bundle.js');
  });

  it('authenticates the helper before privileged installation or publishing AWF', () => {
    const f = fixture();
    const digest = hash(fs.readFileSync(path.join(f.assets, 'checksums.txt'), 'utf8'));
    expect(f.run('installer', { FAIL_ATTESTATION: 'enclave-storage-helper.py' },
      ['--checksums-sha256', digest, '--install-enclave-storage-helper']).status).not.toBe(0);
    expect(f.log('helper-install.log')).toBe('');
    expect(fs.existsSync(path.join(f.directory, 'installed/awf'))).toBe(false);
  });

  it('rejects helper checksum substitution before privileged installation', () => {
    const f = fixture();
    fs.appendFileSync(path.join(f.assets, 'enclave-storage-helper.py'), '# changed\n');
    const result = f.run('installer', {}, ['--install-enclave-storage-helper']);
    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toContain('Checksum verification failed');
    expect(f.log('helper-install.log')).toBe('');
    expect(fs.existsSync(path.join(f.directory, 'installed/awf'))).toBe(false);
  });

  it('preserves authenticated legacy CLI installs without advertising helper support', () => {
    const f = fixture({ helper: false });
    const result = f.run('installer', {}, ['--install-enclave-storage-helper']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('no unprivileged Docker enclave support');
    expect(f.log('curl.log')).not.toContain('enclave-storage-helper.py');
    expect(f.log('helper-install.log')).toBe('');
    expect(fs.existsSync(path.join(f.directory, 'installed/awf'))).toBe(true);
  });

  it('fails closed when the signed manifest lists an unavailable helper', () => {
    const f = fixture();
    fs.unlinkSync(path.join(f.assets, 'enclave-storage-helper.py'));
    const result = f.run('installer', {}, ['--install-enclave-storage-helper']);
    expect(result.status).not.toBe(0);
    expect(f.log('helper-install.log')).toBe('');
    expect(fs.existsSync(path.join(f.directory, 'installed/awf'))).toBe(false);
  });

  it('preserves ordinary CLI installs on unsupported storage hosts only after authenticating the helper', () => {
    const f = fixture();
    const result = f.run('installer', { UNSUPPORTED_STORAGE_HOST: '1' }, ['--install-enclave-storage-helper']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('not a supported privileged storage host');
    expect(f.log('gh.log')).toContain('enclave-storage-helper.py');
    expect(f.log('helper-install.log')).toBe('');
    expect(fs.readFileSync(path.join(f.directory, 'installed/awf'), 'utf8')).toBe('test ELF payload\n');
    const bad = fixture();
    expect(bad.run('installer', {
      UNSUPPORTED_STORAGE_HOST: '1', FAIL_ATTESTATION: 'enclave-storage-helper.py',
    }, ['--install-enclave-storage-helper']).status).not.toBe(0);
  });

  it('packages, attests and uploads the version-matched narrow helper', () => {
    const release = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8')) as {
      jobs: Record<string, { steps: Step[] }>;
    };
    const steps = Object.values(release.jobs).flatMap(job => job.steps || []);
    const packageStep = steps.find(step => step.name === 'Package host enclave storage helper')!;
    expect(packageStep.run).toBe('node scripts/build-enclave-storage-helper.mjs');
    const attest = steps.find(step => step.name === 'Attest AWF release payloads and metadata')!;
    expect(attest.with?.['subject-path']).toContain('release/enclave-storage-helper.py');
    expect(steps.some(step => String(step.with?.files || '').includes('release/enclave-storage-helper.py'))).toBe(true);
    expect(installer).toContain('/var/lib/awf/enclave-storage-helper.py *');
    expect(installer).toContain('os.O_NOFOLLOW');
    expect(installer).toContain('"/usr/sbin/visudo", "-cf"');
  });

  it.each(['installer', 'action'] as const)('%s accepts supported gh help larger than the pipe buffer under pipefail', target => {
    const f = fixture();
    const result = f.run(target, { GH_LARGE_HELP: '1' });
    expect(result.stderr + result.stdout).not.toContain('::error::');
    expect(result.status).toBe(0);
    expect(f.log('gh.log')).toContain('awf-linux-x64');
  });

  for (const target of ['installer', 'action'] as const) {
    it.each<Record<string, string>>([
      { GH_MISSING_FLAG: '1' },
      { GH_HELP_STATUS: '1' },
    ])(`${target} rejects unsupported or failed gh help before downloading: %j`, overrides => {
      const f = fixture();
      const result = f.run(target, overrides);
      expect(result.status).not.toBe(0);
      expect(result.stderr + result.stdout).toMatch(/trusted gh CLI/);
      expect(f.log('curl.log')).toBe('');
    });
  }

  it('rejects an unattested lightweight bundle', () => {
    const f = fixture({ bundle: true });
    expect(f.run('installer', { FAIL_ATTESTATION: 'awf-bundle.js' }).status).not.toBe(0);
    expect(fs.existsSync(path.join(f.directory, 'installed/awf'))).toBe(false);
  });

  for (const target of ['installer', 'action'] as const) {
    it(`${target} explains blocked Sigstore trust roots without falling back`, () => {
      const f = fixture();
      const message = 'public good verifier is not available (initialization may have failed)';
      const result = f.run(target, {
        FAIL_ATTESTATION: 'release-identity.txt',
        ATTESTATION_ERROR: message,
      });
      expect(result.status).not.toBe(0);
      const output = result.stderr + result.stdout;
      expect(output).toContain(message);
      expect(output).toContain('Sigstore public-good trust root could not be fetched');
      for (const host of [
        'api.github.com', 'tuf-repo.github.com', 'tuf-repo-cdn.sigstore.dev',
      ]) expect(output).toContain(host);
      for (const host of [
        'sigstore-tuf-root.storage.googleapis.com', 'rekor.sigstore.dev', 'fulcio.sigstore.dev',
      ]) expect(output).not.toContain(host);
      expect(f.log('gh.log').trim().split('\n')).toHaveLength(1);
      expect(f.log('github-path')).toBe('');
      expect(fs.existsSync(path.join(f.directory, 'installed/awf'))).toBe(false);
      expect(fs.existsSync(path.join(f.directory, 'awf-bin/awf'))).toBe(false);
    });

    it(`${target} preserves other attestation errors without blaming the trust root`, () => {
      const f = fixture();
      const result = f.run(target, {
        FAIL_ATTESTATION: 'release-identity.txt',
        ATTESTATION_ERROR: 'certificate identity mismatch',
      });
      expect(result.status).not.toBe(0);
      const output = result.stderr + result.stdout;
      expect(output).toContain('certificate identity mismatch');
      expect(output).not.toContain('trust root could not be fetched');
    });

    it(`${target} requires a trusted, attestation-capable verifier before any download`, () => {
      const f = fixture();
      const result = f.run(target, { GH_NO_SUPPORT: '1' });
      expect(result.status).not.toBe(0);
      expect(result.stderr + result.stdout).toMatch(/trusted gh CLI/);
      expect(f.log('curl.log')).toBe('');
    });

    it.each(['release-identity.txt', 'checksums.txt', 'awf-linux-x64'])(
      `${target} rejects failed provenance for %s`,
      asset => {
        const f = fixture();
        const result = f.run(target, { FAIL_ATTESTATION: asset });
        expect(result.status).not.toBe(0);
        expect(result.stderr + result.stdout).toMatch(/attested release/i);
        expect(f.log('github-path')).toBe('');
        expect(fs.existsSync(path.join(f.directory, 'installed/awf'))).toBe(false);
        expect(fs.existsSync(path.join(f.directory, 'awf-bin/awf'))).toBe(false);
      },
    );

    it(`${target} rejects another release's signed identity`, () => {
      const f = fixture({ identityTag: 'v9.9.9' });
      expect(f.run(target).status).not.toBe(0);
      expect(f.log('gh.log').trim().split('\n')).toHaveLength(1);
    });

    it(`${target} rejects same-channel substitution of payload and checksums`, () => {
      const f = fixture();
      const payload = 'attacker controlled executable';
      fs.writeFileSync(path.join(f.assets, 'awf-linux-x64'), payload);
      fs.writeFileSync(path.join(f.assets, 'checksums.txt'), `${hash(payload)}  awf-linux-x64\n`);
      const result = f.run(target);
      expect(result.status).not.toBe(0);
      expect(result.stderr + result.stdout).toContain('Release identity does not bind');
    });

    it(`${target} retains checksum validation in addition to provenance`, () => {
      const f = fixture();
      fs.appendFileSync(path.join(f.assets, 'awf-linux-x64'), 'changed\n');
      const result = f.run(target);
      expect(result.status).not.toBe(0);
      expect(result.stderr + result.stdout).toContain('Checksum verification failed');
    });

    it(`${target} fails closed for legacy releases missing identity metadata`, () => {
      const f = fixture();
      fs.unlinkSync(path.join(f.assets, 'release-identity.txt'));
      expect(f.run(target).status).not.toBe(0);
      expect(f.log('gh.log')).toBe('');
    });

    it(`${target} validates a latest API response before downloading assets`, () => {
      const f = fixture();
      expect(f.run(target, { INPUT_VERSION: target === 'installer' ? '' : 'latest', LATEST_TAG: '../bad' }).status).not.toBe(0);
      expect(f.log('curl.log').trim()).toBe('latest');
    });
  }

  it.each(['missing', 'unattested', 'substituted', 'duplicate', 'incomplete'])(
    'rejects a %s container manifest without tag fallback',
    failure => {
      const containers = `ghcr.io/github/gh-aw-firewall/squid@sha256:${'a'.repeat(64)}\n`;
      const f = fixture(failure === 'duplicate' ? { containers: containers.repeat(2) } :
        failure === 'incomplete' ? { containers } : {});
      if (failure === 'missing') fs.unlinkSync(path.join(f.assets, 'containers.txt'));
      if (failure === 'substituted') fs.appendFileSync(path.join(f.assets, 'containers.txt'), 'changed\n');
      const result = f.run('action', failure === 'unattested' ? { FAIL_ATTESTATION: 'containers.txt' } : {});
      expect(result.status).not.toBe(0);
      expect(f.log('output')).not.toContain('image_tag=');
      expect(f.log('github-path')).toBe('');
    },
  );

  it.each(['absent', 'valid', 'duplicate', 'invalid'])(
    'handles a %s browser-runner digest in the authenticated manifest',
    kind => {
      const base = images.map(image => `ghcr.io/github/gh-aw-firewall/${image}@sha256:${'a'.repeat(64)}\n`).join('');
      const entry = `ghcr.io/github/gh-aw-firewall/browser-runner@sha256:${'B'.repeat(64)}\n`;
      const containers = base + (kind === 'absent' ? '' : kind === 'duplicate' ? entry + entry :
        kind === 'invalid' ? 'ghcr.io/github/gh-aw-firewall/browser-runner@sha256:bad\n' : entry);
      const f = fixture({ containers });
      const result = f.run('action');
      if (kind === 'absent' || kind === 'valid') {
        expect(result.status).toBe(0);
        if (kind === 'valid') expect(f.log('output')).toContain(`browser-runner=sha256:${'b'.repeat(64)}`);
        else expect(f.log('output')).not.toContain('browser-runner=');
      } else {
        expect(result.status).not.toBe(0);
        expect(f.log('output')).not.toContain('image_tag=');
      }
    },
  );

  it('pulls only authenticated digest-pinned images and does not retry latest on failure', () => {
    const f = fixture();
    const imageTag = `${tag.slice(1)},squid=sha256:${'a'.repeat(64)},agent=sha256:${'b'.repeat(64)}`;
    expect(f.run('pull', { IMAGE_TAG: imageTag }).status).toBe(0);
    expect(f.log('docker.log')).toBe(
      `pull ghcr.io/github/gh-aw-firewall/squid@sha256:${'a'.repeat(64)}\n` +
      `pull ghcr.io/github/gh-aw-firewall/agent@sha256:${'b'.repeat(64)}\n`,
    );
    const failed = fixture();
    expect(failed.run('pull', { IMAGE_TAG: imageTag, DOCKER_STATUS: '1' }).status).not.toBe(0);
    expect(failed.log('docker.log').trim().split('\n')).toHaveLength(1);
    expect(failed.log('docker.log')).not.toContain('latest');
  });
});

describe('release provenance publication', () => {
  const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8')) as {
    permissions: Record<string, string>;
    jobs: Record<string, { steps: Step[] }>;
  };
  const steps = workflow.jobs.release.steps;

  it('attests every bootstrap subject after generation and before publication', () => {
    const attest = steps.findIndex(step => step.name === 'Attest AWF release payloads and metadata');
    const bundle = steps.findIndex(step => step.name === 'Bundle AWF release provenance for offline verification');
    const identity = steps.findIndex(step => step.name === 'Bind release tag to checksums');
    const checksums = steps.findIndex(step => step.name === 'Generate checksums');
    const publish = steps.findIndex(step => step.name === 'Create GitHub Release');
    expect(workflow.permissions.attestations).toBe('write');
    expect(checksums).toBeLessThan(identity);
    expect(identity).toBeLessThan(attest);
    expect(attest).toBeLessThan(publish);
    expect(bundle).toBeGreaterThan(attest);
    expect(bundle).toBeLessThan(publish);
    expect(steps[attest].uses).toBe(
      'actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8',
    );
    expect(steps[attest].id).toBe('attest_awf_release');
    expect(steps[bundle].env?.BUNDLE_PATH).toBe('${{ steps.attest_awf_release.outputs.bundle-path }}');
    expect(steps[bundle].run).toContain('test -s "$BUNDLE_PATH"');
    expect(steps[bundle].run).toContain('release/awf-release-provenance.sigstore.jsonl');
    expect(steps[publish].with?.files).toContain('release/awf-release-provenance.sigstore.jsonl');
    for (const asset of [
      'awf-linux-x64', 'awf-linux-arm64', 'awf-darwin-x64', 'awf-darwin-arm64',
      'awf-bundle.js', 'awf.tgz', 'checksums.txt', 'containers.txt', 'release-identity.txt',
    ]) {
      expect(steps[attest].with?.['subject-path']).toContain(`release/${asset}\n`);
      expect(steps[publish].with?.files).toContain(`release/${asset}\n`);
    }
    expect(steps[identity].run).toContain('refs/tags/${RELEASE_TAG}^{commit}');
    expect(steps[identity].run).toContain('sha256sum release/checksums.txt');
    expect(steps[identity].run).toContain('refs/tags/%s');
  });
});
