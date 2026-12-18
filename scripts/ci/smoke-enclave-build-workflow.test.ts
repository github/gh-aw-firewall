import * as fs from 'fs';
import * as yaml from 'js-yaml';
import { applyGeneralWorkflowPatches } from './apply-general-workflow-patches';
import {
  sourcePath,
  lockPath,
  setupAction,
} from './smoke-enclave-workflow.test-helpers';

describe('smoke enclave build workflow', () => {
  const source = fs.readFileSync(sourcePath, 'utf8');
  const lock = fs.readFileSync(lockPath, 'utf8');

  it('pins the agent runner to Ubuntu 24.04 for sudo environment preservation', () => {
    const frontmatter = yaml.load(source.split('---')[1]) as { 'runs-on': string };
    const compiled = yaml.load(lock) as {
      jobs: { agent: { 'runs-on': string } };
    };

    expect(frontmatter['runs-on']).toBe('ubuntu-24.04');
    expect(compiled.jobs.agent['runs-on']).toBe('ubuntu-24.04');
  });

  it('installs the authored CLI version above the generated feature minimum with a verified checksum', () => {
    const frontmatter = yaml.load(source.split('---')[1]) as {
      engine: { version: string; 'checksums-sha256': string };
    };
    const compiled = yaml.load(lock) as {
      jobs: { agent: {
        env: Record<string, string>;
        steps: Array<{ name: string; run?: string; env?: Record<string, string> }>;
      } };
    };
    const install = compiled.jobs.agent.steps.find(step =>
      step.name === 'Install GitHub Copilot CLI');
    const minimum = install?.env?.GH_AW_COPILOT_MIN_VERSION;
    // Reviewed by setup/sh/release_integrity.sh in the pinned gh-aw-actions revision.
    expect(frontmatter.engine).toMatchObject({
      version: '1.0.98',
      'checksums-sha256': '372f0c8d3d50076455cd19ef080dc59dc2a32401d8b2d4f77ce190c8ab13bc59',
    });
    expect(lock).toContain(setupAction);
    expect(compiled.jobs.agent.env.GH_AW_ENGINE_VERSION).toBe(frontmatter.engine.version);
    expect(minimum).toMatch(/^\d+\.\d+\.\d+$/);
    expect('1.0.34'.localeCompare(minimum!, 'en', { numeric: true })).toBeLessThan(0);
    expect(frontmatter.engine.version.localeCompare(minimum!, 'en', { numeric: true }))
      .toBeGreaterThanOrEqual(0);
    expect(install?.run).toBe(
      `bash "\${RUNNER_TEMP}/gh-aw/actions/install_copilot_cli.sh" ${frontmatter.engine.version} --checksums-sha256 ${frontmatter.engine['checksums-sha256']} --cooldown-days 3`
    );
    expect(lock).toContain(`"engine_versions":{"copilot":"${frontmatter.engine.version}"}`);
  });

  it('uses gh-aw as an internal pseudo-private script enclave', () => {
    expect(source).toContain('repo: github/gh-aw');
    expect(source).toContain('sensitivity: internal');
    expect(source).toContain('memory-limit: 2g');
    expect(source).toContain('tmpfs-limit: 1g');
    expect(lock).toContain('\\"repo\\":\\"github/gh-aw\\",\\"sensitivity\\":\\"internal\\"');
    expect(lock).toContain('\\"memoryLimit\\":\\"2g\\"');
    expect(lock).toContain('\\"tmpfsLimit\\":\\"1g\\"');
    expect(lock).toContain('"tools": ["enclave_run_script"]');
  });

  it('allows Copilot to invoke only the required enclave tool', () => {
    expect(source).toContain('args: ["--allow-tool", "awf-enclave(enclave_run_script)"]');
    const start = lock.indexOf('      - name: Execute GitHub Copilot CLI');
    const end = lock.indexOf('      - name: Detect agent errors');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const executeStep = lock.slice(start, end);
    expect(executeStep).toContain("--allow-tool '\\''awf-enclave(enclave_run_script)'\\''");
    expect(executeStep).not.toContain('--allow-all-tools');
  });

  it('pins a gateway that tolerates the deferred enclave until local AWF starts', () => {
    expect(yaml.load(source.split('---')[1])).toMatchObject({
      sandbox: { mcp: { version: 'v0.5.20' } },
    });
    const gateway =
      'ghcr.io/github/gh-aw-mcpg:v0.5.20@sha256:a8e95addd6ee6e49dd162f7a6944c6844dcada3e96e3b538eeddb8ffccdcac43';
    expect(lock).toContain('export GH_AW_MCP_DEFERRED_SERVERS="awf-enclave"');
    expect(lock.split('\n').find(line => line.includes('export MCP_GATEWAY_DOCKER_COMMAND=')))
      .toContain(gateway);
    expect(lock).toContain('"awf-enclave": {\n                "required": false,');
    expect(lock).toContain('Install local AWF binary');
    expect(lock).toContain('--build-local');
  });

  it('post-processes the late-starting enclave backend idempotently', () => {
    const compiled = [
      '              "awf-enclave": {',
      '                "type": "http",',
      '                "url": "http://awf-enclave-mcp:8080/mcp"',
      '      - name: Execute GitHub Copilot CLI',
      '        run: awf --env-all --exclude-env MCP_GATEWAY_AGENT_ID',
      '        env:',
      '          AWF_REFLECT_ENABLED: 1',
    ].join('\n');
    const first = applyGeneralWorkflowPatches(compiled, lockPath).content;
    const second = applyGeneralWorkflowPatches(first, lockPath).content;

    expect(first).toContain('"awf-enclave": {\n                "required": false,');
    expect(first).toContain(
      'MCP_GATEWAY_API_KEY: ${{ steps.start-mcp-gateway.outputs.gateway-api-key }}'
    );
    expect(first).toContain(
      '--exclude-env MCP_GATEWAY_API_KEY --exclude-env MCP_GATEWAY_AGENT_ID'
    );
    expect(second).toBe(first);
  });

  it('keeps the gateway capability out of the primary agent', () => {
    expect(source).toContain('GH_TOKEN: ${{ github.token }}');
    expect(lock).toContain('--exclude-env AWF_ENCLAVE_MCP_CAPABILITY');
    expect(lock).toContain('--exclude-env AWF_ENCLAVE_MCP_GATEWAY_ENDPOINT');
  });

  it('passes gateway authentication to AWF but not the primary agent', () => {
    const executeStep = lock.slice(
      lock.indexOf('      - name: Execute GitHub Copilot CLI'),
      lock.indexOf('      - name: Detect agent errors')
    );

    expect(executeStep).toContain(
      'MCP_GATEWAY_API_KEY: ${{ steps.start-mcp-gateway.outputs.gateway-api-key }}'
    );
    expect(executeStep).toContain('--exclude-env MCP_GATEWAY_API_KEY');
  });

  it('validates the protected enclave audit', () => {
    expect(source).toContain('/tmp/gh-aw/sandbox/firewall/audit/enclave.jsonl');
    expect(source).toContain('ENCLAVE_BUILD_PASS');
    expect(source).toContain('"go_mod":true,"makefile":true');
  });

  it('gives the agent a valid finite-disclosure schema', () => {
    expect(source).toContain("uses AWF's finite-disclosure schema algebra, not JSON");
    expect(source).toContain('"fields": {');
    expect(source).toContain('"type": "enum", "values": ["github.com/github/gh-aw"]');
    expect(source).not.toContain('"properties": {');
    expect(source).not.toContain('"additionalProperties": false');
  });
});
