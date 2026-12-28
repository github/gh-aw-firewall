import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';

const repoRoot = path.join(__dirname, '..', '..');
const containersRoot = path.join(repoRoot, 'containers');
const dockerfilePath = path.join(containersRoot, 'enclave', 'Dockerfile');

describe('enclave image contract', () => {
  it('pins and seals all coding engines with their native optional dependencies', () => {
    const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
    expect(dockerfile).toContain('ARG CODEX_VERSION=0.159.3');
    expect(dockerfile).toContain('ARG CLAUDE_VERSION=2.1.280');
    expect(dockerfile).toContain('npm_config_ignore_scripts=false npm install --global --include=optional --install-strategy=nested');
    expect(dockerfile).toContain('"@openai/codex@${CODEX_VERSION}"');
    expect(dockerfile).toContain(
      '"@openai/codex-linux-${codex_arch}@npm:@openai/codex@${CODEX_VERSION}-linux-${codex_arch}"',
    );
    expect(dockerfile).toContain('"@anthropic-ai/claude-code@${CLAUDE_VERSION}"');
    for (const scope of ['@openai', '@anthropic-ai']) {
      expect(dockerfile).toContain(
        `COPY --from=enclave-agent-build /usr/local/lib/node_modules/${scope}/ /usr/local/lib/node_modules/${scope}/`,
      );
    }
    expect(dockerfile).toContain('libgcc-s1 libstdc++6');
    expect(dockerfile).toContain('chmod -R a+rX,a-w /usr/local/lib/node_modules/@openai /usr/local/lib/node_modules/@anthropic-ai');
    expect(dockerfile).toContain('codex --version && claude --version');
    expect(dockerfile).toContain('LABEL io.github.awf.enclave.role="script"');
  });

  it('selects the Codex native package for every enclave-agent release architecture', () => {
    const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
    const release = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8');
    const releaseJob = release.match(
      /build-enclave-agent-platform:[\s\S]+?(?=\n {2}build-enclave-agent:)/,
    )?.[0];
    const architectures = [...(releaseJob?.matchAll(/^\s+- arch: (.+)$/gm) ?? [])]
      .map((match) => match[1]);

    expect(architectures).toEqual(['amd64', 'arm64']);
    expect(dockerfile).toContain('ARG TARGETARCH');
    expect(dockerfile).toContain('amd64) codex_arch=x64');
    expect(dockerfile).toContain('arm64) codex_arch=arm64');
    expect(dockerfile).toContain('Unsupported Codex architecture: $TARGETARCH');
    expect(dockerfile).not.toContain(
      '"@openai/codex-linux-x64@npm:@openai/codex@${CODEX_VERSION}-linux-x64"',
    );
  });

  it('builds all three enclave images from one neutral Dockerfile', () => {
    const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
    for (const target of ['AS enclave-script', 'AS enclave-agent', 'AS enclave-mcp-server']) {
      expect(dockerfile).toContain(target);
    }
    for (const copy of [
      'COPY bounded-execution/ /opt/awf/bounded-execution/',
      'COPY enclave/script-executor/ /opt/awf/enclave/script-executor/',
      'COPY enclave/agent-executor/ /opt/awf/enclave/agent-executor/',
      'COPY enclave/mcp-server/ /opt/awf/enclave/mcp-server/',
      'COPY enclave/seccomp.json /opt/awf/enclave-seccomp.json',
    ]) {
      expect(dockerfile).toContain(copy);
    }
  });

  it('resolves the complete server module graph from the image layout', () => {
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-enclave-image-'));
    const awf = path.join(stage, 'opt', 'awf');
    try {
      fs.mkdirSync(awf, { recursive: true });
      for (const [source, destination] of [
        ['bounded-execution', 'bounded-execution'],
        ['enclave/script-executor', 'enclave/script-executor'],
        ['enclave/agent-executor', 'enclave/agent-executor'],
        ['enclave/mcp-server', 'enclave/mcp-server'],
      ]) {
        fs.cpSync(path.join(containersRoot, source), path.join(awf, destination), { recursive: true });
      }
      for (const relative of [
        'enclave/mcp-server/server.js',
        'enclave/mcp-server/startup-plan.js',
        'enclave/mcp-server/startup-state.js',
        'enclave/mcp-server/startup-executors.js',
        'enclave/mcp-server/agent-executor.js',
        'enclave/mcp-server/config.js',
        'enclave/mcp-server/mcp-protocol.js',
        'enclave/agent-executor/enclave-runner.js',
        'enclave/agent-executor/workspace.js',
        'enclave/agent-executor/framing.js',
        'enclave/script-executor/executor-handler.js',
        'enclave/script-executor/executor-admission.js',
        'enclave/script-executor/executor-invocation.js',
        'enclave/script-executor/executor-telemetry.js',
        'enclave/script-executor/executor-settlement.js',
        'enclave/script-executor/script-runner.js',
      ]) {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        expect(require(path.join(awf, relative))).toBeDefined();
      }
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  });

  it('launches Copilot through the copied Node interpreter without env', () => {
    const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
    const patch = dockerfile.match(
      /sed -i '([^']+)' \/usr\/local\/lib\/node_modules\/@github\/copilot\/npm-loader\.js/,
    );
    expect(patch?.[1]).toBe('1c#!/usr/local/bin/node');
    expect(dockerfile).toContain(
      'ln -s ../lib/node_modules/@github/copilot/npm-loader.js /usr/local/bin/copilot',
    );
    expect(dockerfile.match(/COPILOT_CLI_VERSION="\$\(node -p/g)).toHaveLength(2);
    expect(dockerfile).not.toContain('ARG COPILOT_CLI_VERSION');
    expect(dockerfile).toContain('FROM ${BUILD_TOOLS_IMAGE} AS enclave-agent');
    expect(dockerfile).toContain('libatomic1 python3 ripgrep');
    expect(dockerfile).toContain("node --version | grep -qE '^v26\\.'");

    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-copilot-launcher-'));
    try {
      const loader = path.join(stage, 'npm-loader.js');
      const launcher = path.join(stage, 'copilot');
      const body = [
        'console.log(JSON.stringify(process.argv.slice(2)));',
        'process.exit(process.argv.includes("--fail") ? 23 : 0);',
        '',
      ].join('\n');
      fs.writeFileSync(loader, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
      fs.symlinkSync('npm-loader.js', launcher);
      const patchedShebang = patch![1].slice(2).replace('/usr/local/bin/node', process.execPath);
      fs.writeFileSync(loader, `${patchedShebang}\n${body}`);
      expect(fs.readFileSync(loader, 'utf8')).toBe(`#!${process.execPath}\n${body}`);
      // An empty PATH ensures the launcher cannot fall back to env's Node lookup.
      const options = { encoding: 'utf8' as const, env: { ...process.env, PATH: stage } };
      expect(JSON.parse(execFileSync(launcher, ['--version', 'argument with spaces', ''], options)))
        .toEqual(['--version', 'argument with spaces', '']);
      expect(spawnSync(launcher, ['--fail'], options).status).toBe(23);
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  });

  it('publishes only the unified enclave images', () => {
    const release = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8');
    expect(release).toContain('file: ./containers/enclave/Dockerfile');
    for (const image of ['enclave-script', 'enclave-agent', 'enclave-mcp-server']) {
      expect(release).toContain(image);
    }
  });

  it('seals a build-extracted Copilot distribution outside invocation storage', () => {
    const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
    expect(dockerfile).toContain('COPILOT_CACHE_HOME=/usr/local/lib/node_modules/@github/copilot/cache');
    expect(dockerfile).toContain('copilot --no-auto-update --version');
    expect(dockerfile).toContain('cache/pkg/$(node -p \'process.platform + "-" + process.arch\')/${COPILOT_CLI_VERSION}');
    expect(dockerfile).toContain('test -r /usr/local/lib/node_modules/@github/copilot/runtime/index.js');
    expect(dockerfile.indexOf('find /usr/local/lib/node_modules/@github/copilot')).toBeGreaterThan(
      dockerfile.indexOf('copilot --no-auto-update --version'),
    );
    expect(dockerfile.indexOf('copilot --no-auto-update --version')).toBeGreaterThanOrEqual(0);
    for (const image of ['enclave', 'cloud-hypervisor']) {
      const source = fs.readFileSync(path.join(containersRoot, image, 'Dockerfile'), 'utf8');
      expect(source).toContain('ENV COPILOT_CLI_DIST_DIR=/usr/local/lib/node_modules/@github/copilot/runtime');
    }
    expect(dockerfile).toContain('chown -R 0:0 /usr/local/lib/node_modules/@github/copilot');
    expect(dockerfile).toContain('chmod -R a+rX,a-w /usr/local/lib/node_modules/@github/copilot');
  });
});
