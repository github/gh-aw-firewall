import * as fs from 'fs';
import * as yaml from 'js-yaml';
import Ajv from 'ajv';
import { applyGeneralWorkflowPatches } from './apply-general-workflow-patches';
import {
  dynamicSourcePath,
  dynamicLockPath,
} from './smoke-enclave-workflow.test-helpers';

describe('smoke enclave dynamic issues workflow', () => {
  const source = fs.readFileSync(dynamicSourcePath, 'utf8');
  const lock = fs.readFileSync(dynamicLockPath, 'utf8');

  it('pins the agent job to Ubuntu 24.04 for credential-preserving sudo', () => {
    const frontmatter = yaml.load(source.split('---')[1]) as { 'runs-on': string };
    const compiled = yaml.load(lock) as {
      jobs: { agent: { 'runs-on': string } };
    };

    expect(frontmatter['runs-on']).toBe('ubuntu-24.04');
    expect(compiled.jobs.agent['runs-on']).toBe('ubuntu-24.04');
  });

  it('passes the pinned Copilot release checksum to the installer', () => {
    const frontmatter = yaml.load(source.split('---')[1]) as {
      engine: { version: string; 'checksums-sha256': string };
    };
    const compiled = yaml.load(lock) as {
      jobs: { agent: { steps: Array<{ name: string; run?: string }> } };
    };
    const install = compiled.jobs.agent.steps.find(step =>
      step.name === 'Install GitHub Copilot CLI');
    const checksum = '243949dfde6b9c0d5852c4bc430f46ddcaacdfc74353bd1b1d2bccce3b789a48';

    expect(frontmatter.engine.version).toBe('1.0.80');
    expect(frontmatter.engine['checksums-sha256']).toBe(checksum);
    expect(install?.run).toBe(
      `bash "\${RUNNER_TEMP}/gh-aw/actions/install_copilot_cli.sh" 1.0.80 --checksums-sha256 ${checksum} --cooldown-days 3`
    );
  });

  it('allows Copilot to invoke only the required enclave tool', () => {
    expect(source).toContain('args: ["--allow-tool", "awf-enclave(enclave_run_agent)"]');
    const start = lock.indexOf('      - name: Execute GitHub Copilot CLI');
    const end = lock.indexOf('      - name: Detect agent errors');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const executeStep = lock.slice(start, end);
    expect(executeStep).toContain("--allow-tool '\\''awf-enclave(enclave_run_agent)'\\''");
    expect(executeStep).not.toContain('--allow-all-tools');
  });

  it('declares dynamic repository delegation without static repos', () => {
    expect(source).toContain('dynamic:\n      allowed-owners: [github]');
    expect(source).toContain('github-policy: github-repository-read-v1');
    expect(source).toContain('sensitivity: internal');
    expect(source).not.toContain('repos:\n      - repo:');
    expect(lock).toContain('\\"dynamic\\":{\\"allowedOwners\\":[\\"github\\"]');
    expect(lock).toContain('\\"version\\":\\"github-repository-read-v1\\"');
    expect(lock).not.toContain('\\"repos\\":[{\\"repo\\":\\"github/gh-aw\\"');
  });

  it('uses mcpg v0.4.36 with the delegation controller', () => {
    expect(lock).toContain('ghcr.io/github/gh-aw-mcpg:v0.4.36');
    expect(lock).toContain('AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY=$(openssl rand -hex 32');
    expect(lock).toContain('AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_ENDPOINT="http://127.0.0.1:8090/internal/awf-enclave-mcp-control/github-repository-delegation-v1"');
    expect(lock).toContain(
      `-p 127.0.0.1:'"\${MCP_GATEWAY_DELEGATION_CONTROL_LISTEN#*:}"':'"\${MCP_GATEWAY_DELEGATION_CONTROL_LISTEN#*:}"'`
    );
    expect(lock).toContain('Install local AWF binary');
    expect(lock).toContain('--build-local');
  });

  it('accepts digest-pinned stdio images under the declared gateway schema', () => {
    const frontmatter = yaml.load(source.split('---')[1]) as {
      sandbox: { mcp: { version: string } };
    };
    const compiled = yaml.load(lock) as {
      jobs: { agent: { steps: Array<{ name: string; run?: string }> } };
    };
    const gateway = compiled.jobs.agent.steps.find(step =>
      step.name === 'Start MCP Gateway')?.run;
    const image = 'ghcr.io/github/gh-aw-mcpg:v0.4.36';
    const digest = 'sha256:b4d2856018959c798b3e3f81ae4ab5b275e06354e123e1f7971de931f2f450f2';
    const pinned = `${image}@${digest}`;
    expect(frontmatter.sandbox.mcp.version).toBe('v0.4.36');
    expect(gateway).toContain(pinned);
    expect(compiled.jobs.agent.steps.find(step =>
      step.name === 'Download container images')?.run).toContain(pinned);
    const manifest = JSON.parse(lock.match(/^# gh-aw-manifest: (.+)$/m)![1]) as {
      containers: Array<{ image: string; digest: string; pinned_image: string }>;
    };
    expect(manifest.containers.filter(container => container.image === image))
      .toEqual([{ image, digest, pinned_image: pinned }]);

    // Container schema from github/gh-aw-mcpg v0.4.36 (github/gh-aw-mcpg#15212).
    const compatible = new Ajv().compile({
      type: 'string',
      minLength: 1,
      pattern: '^[a-zA-Z0-9][a-zA-Z0-9./_-]*(:([a-zA-Z0-9._-]+|latest))?(@sha256:[a-fA-F0-9]{64})?$',
    });
    const images = Array.from(gateway?.matchAll(/"container": "([^"]+)"/g) ?? [],
      match => match[1]);
    expect(images.some(value => value.startsWith('ghcr.io/github/gh-aw-node@sha256:')))
      .toBe(true);
    for (const value of images) {
      expect(compatible(value)).toBe(true);
      if (value.includes('@sha256:')) {
        expect(compatible(value.replace('@sha256:', '@sha512:'))).toBe(false);
      }
    }
  });

  it('keeps the delegation envelope live for the job while bounding identity TTL', () => {
    expect(lock).toContain(
      'GH_AW_ENCLAVE_DYNAMIC_JOB_EXPIRES_EPOCH=$(( $(date -u +%s) + (${GH_AW_TIMEOUT_MINUTES:-20} * 60) ))'
    );
    expect(lock).toContain('\\"max_identity_ttl\\":180');
  });

  it('excludes control capability and gateway keys from primary agent', () => {
    const executeStep = lock.slice(
      lock.indexOf('      - name: Execute GitHub Copilot CLI'),
      lock.indexOf('      - name: Detect agent errors')
    );
    expect(executeStep).toContain('--exclude-env AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY');
    expect(executeStep).toContain('--exclude-env AWF_ENCLAVE_MCP_CAPABILITY');
    expect(executeStep).toContain('--exclude-env GH_TOKEN');
    expect(executeStep.replace(/--exclude-env GH_TOKEN/g, '')).not.toContain('GH_TOKEN');
    expect(executeStep).toContain('--exclude-env MCP_GATEWAY_API_KEY');
  });

  it('post-processes the dynamic enclave backend idempotently', () => {
    const first = applyGeneralWorkflowPatches(lock, dynamicLockPath).content;
    const second = applyGeneralWorkflowPatches(first, dynamicLockPath).content;
    expect(first).toContain('"awf-enclave": {\n                "required": false,');
    expect(second).toBe(first);
  });

  it('validates dynamic read-only enclave audit and execution pass', () => {
    expect(source).toContain('ENCLAVE_DYNAMIC_ISSUES_READ_PASS');
    expect(source).toContain('"list_read": { "type": "boolean" }');
    expect(source).toContain('"issue_read": { "type": "boolean" }');
    expect(lock).toContain('ENCLAVE_DYNAMIC_ISSUES_READ_PASS');
  });
});
