import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import * as yaml from 'js-yaml';
import Ajv from 'ajv';
import { applyGeneralWorkflowPatches } from './apply-general-workflow-patches';
import {
  workflowsDir,
  issuesSourcePath,
  issuesLockPath,
  dynamicLockPath,
  countOccurrences,
} from './smoke-enclave-workflow.test-helpers';

describe('smoke enclave issues workflow', () => {
  const source = fs.readFileSync(issuesSourcePath, 'utf8');
  const lock = fs.readFileSync(issuesLockPath, 'utf8');

  it('pins the Copilot CLI checksum manifest before agent execution', () => {
    const frontmatter = yaml.load(source.split('---')[1]) as {
      engine: { version: string; 'checksums-sha256': string };
    };
    const checksum = '243949dfde6b9c0d5852c4bc430f46ddcaacdfc74353bd1b1d2bccce3b789a48';
    expect(frontmatter.engine.version).toBe('1.0.80');
    expect(frontmatter.engine['checksums-sha256']).toBe(checksum);
    expect(lock).toContain(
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

  it('uses one shared multi-agent MCP gateway', () => {
    expect(countOccurrences(lock, '- name: Start MCP Gateway')).toBe(1);
    expect(lock).not.toContain('Start Enclave GitHub Proxy');
    expect(lock).not.toContain('Stop Enclave GitHub Proxy');
    expect(lock).not.toContain('AWF_ENCLAVE_GITHUB_PROXY_');
    expect(lock).toContain(
      '"agentIds": ["${MCP_GATEWAY_AGENT_ID}","${AWF_ENCLAVE_GITHUB_MCP_AGENT_ID}"]'
    );
    expect(lock).toContain(
      '"${MCP_GATEWAY_AGENT_ID}":{"servers":["awf-enclave","safeoutputs"]'
    );
    expect(lock).toContain('"awf-enclave": {\n                "required": false,');
    expect(lock).toContain('"GITHUB_TOOLSETS": "issues"');
    expect(lock).toContain(
      '"github": {\n                "required": false,\n                "type": "stdio"'
    );
  });

  it('denies the primary agent every direct GitHub data path', () => {
    expect(source).toContain('network:\n  allowed: []');
    expect(source).not.toContain('GH_TOKEN: ${{ github.token }}');
    expect(source).toContain('tools:\n  github: false');
    const networkConfig = lock.match(/\\"network\\":\{(.*?)\},\\"apiProxy\\"/)?.[1];
    expect(networkConfig).toBeDefined();
    expect(networkConfig).toContain('\\"isolation\\":true,\\"topologyAttach\\":[\\"awmg-mcpg\\"]');
    expect(networkConfig).not.toMatch(
      /\\?"(?:api\.github\.com|github\.com|raw\.githubusercontent\.com|gist\.github\.com|uploads\.github\.com)\\?"/
    );
    expect(lock).not.toContain(
      '"${MCP_GATEWAY_AGENT_ID}":{"servers":["awf-enclave","github","safeoutputs"]'
    );

    const executeStep = lock.slice(
      lock.indexOf('      - name: Execute GitHub Copilot CLI'),
      lock.indexOf('      - name: Detect agent errors')
    );
    expect(executeStep).not.toContain('GITHUB_MCP_SERVER_TOKEN:');
    expect(executeStep).toContain(
      'GH_TOKEN: ${{ secrets.GH_AW_GITHUB_MCP_SERVER_TOKEN || secrets.GH_AW_GITHUB_TOKEN || secrets.GITHUB_TOKEN }}'
    );
    expect(executeStep).toContain('--exclude-env GH_TOKEN');
    expect(executeStep).toContain('--exclude-env AWF_ENCLAVE_GITHUB_MCP_AGENT_ID');
  });

  it('restricts the enclave identity to the declared GitHub read surface', () => {
    expect(lock).toContain(
      '"${AWF_ENCLAVE_GITHUB_MCP_AGENT_ID}":{"servers":["github"],' +
        '"tools":{"github":["list_issues","issue_read"]},' +
        '"allow-only":{"min-integrity":"approved","repos":["github/gh-aw"]}}'
    );
    expect(lock).toContain(
      '"min-integrity": "approved",\n                    "repos": [\n                      "github/gh-aw"\n                    ]'
    );
    expect(source).toContain('Use only the `github` MCP server');
    expect(source).toContain('GitHub CLI, GraphQL, search, writes, or any other GitHub tool');
    expect(source).toContain('the discovered issue number');
    expect(source).not.toContain('issue_number: 50920');
  });

  it('keeps the enclave identity out of the primary agent', () => {
    expect(lock).toContain(
      'AWF_ENCLAVE_GITHUB_MCP_AGENT_ID=$(openssl rand -base64 45'
    );
    expect(lock).toContain('echo "::add-mask::${AWF_ENCLAVE_GITHUB_MCP_AGENT_ID}"');
    expect(lock).toContain('--exclude-env AWF_ENCLAVE_GITHUB_MCP_AGENT_ID');
    expect(lock).toContain('--exclude-env MCP_GATEWAY_AGENT_ID');
    expect(lock).toContain(
      'MCP_GATEWAY_API_KEY: ${{ steps.start-mcp-gateway.outputs.gateway-api-key }}'
    );
    expect(lock).toContain('--exclude-env MCP_GATEWAY_API_KEY');
  });

  it('tests the local AWF implementation with mcpg v0.4.36', () => {
    expect(lock).toContain('ghcr.io/github/gh-aw-mcpg:v0.4.36');
    expect(lock).toContain('Install local AWF binary');
    expect(lock).toContain('--build-local');
    expect(lock).not.toMatch(
      /download_docker_images\.sh[^\n]*ghcr\.io\/github\/gh-aw-firewall\/enclave-(?:agent|mcp-server)/
    );
  });

  it('preserves AWF credentials and sudo secure_path with sudo-rs without exposing token arguments', () => {
    const frontmatter = yaml.load(source.split('---')[1]) as {
      sandbox: { agent: { command: string } };
    };
    const command = frontmatter.sandbox.agent.command;
    expect(command).toBe(
      'sudo --preserve-env=AWF_REFLECT_ENABLED,COPILOT_AGENT_RUNNER_TYPE,COPILOT_DUMMY_BYOK,COPILOT_GITHUB_TOKEN,COPILOT_MODEL,GH_AW_LLM_PROVIDER,GH_AW_MAX_AI_CREDITS,GH_AW_MAX_TURNS,GH_AW_PHASE,GH_AW_PROMPT,GH_AW_SAFE_OUTPUTS,GH_AW_TIMEOUT_MINUTES,GH_AW_VERSION,GITHUB_API_URL,GITHUB_AW,GITHUB_COPILOT_INTEGRATION_ID,GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS,GITHUB_HEAD_REF,GITHUB_REF_NAME,GITHUB_SERVER_URL,GITHUB_STEP_SUMMARY,GITHUB_WORKSPACE,GIT_AUTHOR_EMAIL,GIT_AUTHOR_NAME,GIT_COMMITTER_EMAIL,GIT_COMMITTER_NAME,MCP_GATEWAY_API_KEY,GH_TOKEN,RUNNER_TEMP,RUNNER_TOOL_CACHE,S2STOKENS,TRACEPARENT,AWF_ENCLAVE_MCP_CAPABILITY,AWF_ENCLAVE_MCP_GATEWAY_CONTAINER,AWF_ENCLAVE_MCP_GATEWAY_ENDPOINT,AWF_ENCLAVE_MCP_GATEWAY_IDENTITY,AWF_ENCLAVE_MCP_READINESS_TIMEOUT_MS,AWF_ENCLAVE_GITHUB_MCP_AGENT_ID,GH_AW_AWF_EXECUTION_COMPONENT,GH_AW_AWF_EXECUTION_EVIDENCE_FILE,GH_AW_AWF_ENGINE_NAME,GH_AW_AWF_HARNESS_MARKER,GH_AW_AWF_LOG_FILE,GH_AW_AWF_ATTEMPT_LOG_NAME,GH_AW_NODE_BIN /usr/local/bin/awf'
    );
    expect(lock).toContain(`${command} --config`);
    expect(lock).toContain('COPILOT_GITHUB_TOKEN: ${{ github.token }}');
    expect(lock).toContain('--exclude-env COPILOT_GITHUB_TOKEN');
    const handoff = {
      AWF_ENCLAVE_MCP_GATEWAY_CONTAINER: 'awmg-mcpg',
      AWF_ENCLAVE_MCP_GATEWAY_ENDPOINT: 'http://localhost:8080/mcp/awf-enclave',
      AWF_ENCLAVE_MCP_GATEWAY_IDENTITY: 'gh-aw-test-run',
      AWF_ENCLAVE_MCP_READINESS_TIMEOUT_MS: '120000',
      AWF_ENCLAVE_GITHUB_MCP_AGENT_ID: 'synthetic-enclave-agent-identity',
    };
    for (const name of Object.keys(handoff)) {
      expect(lock).toContain(`--exclude-env ${name}`);
      expect(lock).toContain(`printf '%s=%s\\n' ${name} "$${name}"`);
    }

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'enclave-sudo-env-'));
    try {
      const awf = path.join(directory, 'awf');
      const sudoArgs = path.join(directory, 'sudo-args');
      const securePath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
      fs.writeFileSync(awf, `#!/bin/bash
printf '%s\\0' "$COPILOT_GITHUB_TOKEN" "$MCP_GATEWAY_API_KEY" "$AWF_ENCLAVE_MCP_CAPABILITY" "$RUNNER_TEMP" "$PATH" "$@"
printf '%s\\0' ${Object.keys(handoff).map(name => `"$${name}"`).join(' ')}
`, { mode: 0o700 });
      const script = `sudo() {
  printf '%s\\0' "$@" > ${JSON.stringify(sudoArgs)}
  local names=() preserved=() name
  case "$1" in
    --preserve-env=*) IFS=, read -r -a names <<< "\${1#*=}"; shift ;;
    --preserve-env|-E) shift ;;
  esac
  for name in "\${names[@]}"; do
    preserved+=("$name=\${!name}")
  done
  # Model sudoers secure_path overriding the preserved PATH.
  preserved+=("PATH=/usr/sbin:/usr/bin:/sbin:/bin")
  /usr/bin/env -i "\${preserved[@]}" PATH=${JSON.stringify(securePath)} "$@"
}
${command.replace('/usr/local/bin/awf', JSON.stringify(awf))} --config /tmp/awf-config.json`;
      const env = {
        PATH: `${directory}:/usr/bin:/bin`,
        COPILOT_GITHUB_TOKEN: 'synthetic-copilot-credential',
        MCP_GATEWAY_API_KEY: 'synthetic-gateway-credential',
        AWF_ENCLAVE_MCP_CAPABILITY: 'synthetic-enclave-capability',
        RUNNER_TEMP: directory,
        ...handoff,
      };
      const result = execFileSync('/bin/bash', ['--noprofile', '--norc', '-c', script],
        { env, encoding: 'utf8', timeout: 5000 }).split('\0').slice(0, -1);
      expect(result).toEqual([env.COPILOT_GITHUB_TOKEN, env.MCP_GATEWAY_API_KEY,
        env.AWF_ENCLAVE_MCP_CAPABILITY, env.RUNNER_TEMP, securePath,
        '--config', '/tmp/awf-config.json', ...Object.values(handoff)]);
      const args = fs.readFileSync(sudoArgs, 'utf8');
      for (const name of Object.keys(env).filter(name => name !== 'PATH')) {
        expect(args.split('\0')[0].slice('--preserve-env='.length).split(',')).toContain(name);
      }
      for (const credential of [env.COPILOT_GITHUB_TOKEN, env.MCP_GATEWAY_API_KEY,
        env.AWF_ENCLAVE_MCP_CAPABILITY, env.AWF_ENCLAVE_GITHUB_MCP_AGENT_ID]) {
        expect(args).not.toContain(credential);
      }
      const insecureScript = script.replace(
        command.replace('/usr/local/bin/awf', JSON.stringify(awf)),
        command.replace('/usr/local/bin/awf', `/usr/bin/env PATH="$PATH" ${JSON.stringify(awf)}`)
      );
      const insecureResult = execFileSync('/bin/bash', ['--noprofile', '--norc', '-c',
        insecureScript], { env, encoding: 'utf8', timeout: 5000 }).split('\0');
      expect(insecureResult[4]).toBe(env.PATH);
      expect(insecureResult[4]).not.toBe(securePath);
      const oldScript = script.replace(
        command.replace('/usr/local/bin/awf', JSON.stringify(awf)),
        `sudo --preserve-env /usr/bin/env PATH="$PATH" ${JSON.stringify(awf)}`
      );
      const oldResult = execFileSync('/bin/bash', ['--noprofile', '--norc', '-c',
        oldScript], { env, encoding: 'utf8', timeout: 5000 }).split('\0');
      expect(oldResult.slice(0, 4)).toEqual(['', '', '', '']);
      expect(oldResult.slice(7, 12)).toEqual(['', '', '', '', '']);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('accepts the emitted stdio image under the pinned gateway container schema', () => {
    const frontmatter = yaml.load(source.split('---')[1]) as {
      sandbox: { mcp?: { version?: string } };
    };
    const compiled = yaml.load(lock) as {
      jobs: { agent: { steps: Array<{ name: string; run?: string }> } };
    };
    const gateway = compiled.jobs.agent.steps.find(step =>
      step.name === 'Start MCP Gateway')?.run;
    const images = Array.from(gateway?.matchAll(/"container": "([^"]+)"/g) ?? [],
      match => match[1]);
    // Exact container subschemas from internal/config/schema/mcp-gateway-config.schema.json
    // at github/gh-aw-mcpg v0.4.15 and v0.4.36 (fix: github/gh-aw-mcpg#15212).
    const legacyPattern = '^[a-zA-Z0-9][a-zA-Z0-9./_-]*(:([a-zA-Z0-9._-]+|latest))?$';
    const digestPattern =
      '^[a-zA-Z0-9][a-zA-Z0-9./_-]*(:([a-zA-Z0-9._-]+|latest))?(@sha256:[a-fA-F0-9]{64})?$';
    const ajv = new Ajv();
    const legacy = ajv.compile({ type: 'string', minLength: 1, pattern: legacyPattern });
    const compatible = ajv.compile({ type: 'string', minLength: 1, pattern: digestPattern });
    expect(frontmatter.sandbox.mcp?.version).toBeUndefined();
    const gatewayImage = 'ghcr.io/github/gh-aw-mcpg:v0.4.36';
    const gatewayDigest = 'sha256:b4d2856018959c798b3e3f81ae4ab5b275e06354e123e1f7971de931f2f450f2';
    const pinnedGateway = `${gatewayImage}@${gatewayDigest}`;
    const manifest = JSON.parse(lock.match(/^# gh-aw-manifest: (.+)$/m)![1]) as {
      containers: Array<{ image: string; digest: string; pinned_image: string }>;
    };
    expect(manifest.containers.filter(container => container.image === gatewayImage))
      .toEqual([{ image: gatewayImage, digest: gatewayDigest, pinned_image: pinnedGateway }]);
    expect(gateway).toContain(pinnedGateway);
    expect(compiled.jobs.agent.steps.find(step =>
      step.name === 'Download container images')?.run).toContain(pinnedGateway);
    const pins = JSON.parse(fs.readFileSync(
      path.join(workflowsDir, '..', 'aw', 'actions-lock.json'), 'utf8')) as {
      containers: Record<string, { pinned_image: string }>;
    };
    expect(pins.containers[gatewayImage].pinned_image).toBe(pinnedGateway);
    expect(lock).toContain('GH_AW_INFO_AWMG_VERSION: "v0.4.36"');
    expect(images).toHaveLength(2);
    const githubImage = images.find(image =>
      image.startsWith('ghcr.io/github/github-mcp-server:'));
    if (!githubImage) throw new Error('Generated gateway configuration lacks the GitHub stdio image');
    expect(legacy(githubImage)).toBe(false);
    for (const image of images) expect(compatible(image)).toBe(true);
    expect(compatible(githubImage.slice(0, -1))).toBe(false);
    expect(compatible(githubImage.replace(/.$/, 'g'))).toBe(false);
    expect(compatible(githubImage.replace('@sha256:', '@sha512:'))).toBe(false);

    const oldGateway = 'ghcr.io/github/gh-aw-mcpg:v0.4.15';
    const oldDigest = `sha256:${'e'.repeat(64)}`;
    const compilerOutput = lock.split(gatewayImage).join(oldGateway)
      .split(gatewayDigest).join(oldDigest)
      .replace('GH_AW_INFO_AWMG_VERSION: "v0.4.36"', 'GH_AW_INFO_AWMG_VERSION: ""');
    const patched = applyGeneralWorkflowPatches(compilerOutput, issuesLockPath).content;
    expect(patched).toBe(lock);
    expect(applyGeneralWorkflowPatches(patched, issuesLockPath).content).toBe(patched);
    expect(applyGeneralWorkflowPatches(compilerOutput, dynamicLockPath).content)
      .toContain(`${oldGateway}@${oldDigest}`);
  });

  it('pins the last-green flat-response GitHub server in runtime and manifest', () => {
    const image = 'ghcr.io/github/github-mcp-server:v1.12.2';
    const digest = 'sha256:508a0857ec762b1ab1cece29193345b501fab1dd9d1228a7b617062954cecac6';
    const pinned = `${image}@${digest}`;
    const manifest = JSON.parse(lock.match(/^# gh-aw-manifest: (.+)$/m)![1]) as {
      containers: Array<{ image: string; digest: string; pinned_image: string }>;
    };
    expect(manifest.containers.filter(container =>
      container.image.startsWith('ghcr.io/github/github-mcp-server:')))
      .toEqual([{ image, digest, pinned_image: pinned }]);
    expect(lock).toContain(`"container": "${pinned}"`);
    const compiled = yaml.load(lock) as {
      jobs: { agent: { steps: Array<{ name: string; run?: string }> } };
    };
    expect(compiled.jobs.agent.steps.find(step =>
      step.name === 'Download container images')?.run).toContain(pinned);
    expect(lock).not.toContain('ghcr.io/github/github-mcp-server:v2.');
    expect(source).toContain('`issue_number` set to the discovered issue number as a JSON number');

    const incompatibleImage = 'ghcr.io/github/github-mcp-server:v2.0.2';
    const incompatibleDigest = `sha256:${'f'.repeat(64)}`;
    const compilerOutput = lock.split(image).join(incompatibleImage)
      .split(digest).join(incompatibleDigest);
    const patched = applyGeneralWorkflowPatches(compilerOutput, issuesLockPath).content;
    expect(patched).toBe(lock);
    expect(applyGeneralWorkflowPatches(patched, issuesLockPath).content).toBe(patched);
    expect(applyGeneralWorkflowPatches(compilerOutput, dynamicLockPath).content)
      .toContain(`${incompatibleImage}@${incompatibleDigest}`);
  });

  it('rejects v2 envelopes even when the nested issue author is approved', () => {
    // The pinned gateway labels the returned object itself, not a nested "issue".
    const ajv = new Ajv();
    const issue = ajv.compile({
      type: 'object',
      required: ['number', 'author_association'],
      properties: {
        number: { type: 'integer' },
        author_association: { type: 'string' },
      },
    });
    const comments = ajv.compile({ type: 'array', items: { type: 'object' } });
    const approvedIssue = { number: 42, author_association: 'MEMBER' };
    const approvedComments = [{ id: 1, author_association: 'MEMBER' }];

    expect(issue(approvedIssue)).toBe(true);
    expect(comments(approvedComments)).toBe(true);
    expect(comments([])).toBe(true);
    expect(issue({ method: 'get', issue: approvedIssue })).toBe(false);
    expect(comments({ method: 'get_comments', comments: approvedComments })).toBe(false);
    expect(comments({ method: 'get_comments', comments: [] })).toBe(false);
  });

  it('bounds the single enclave disclosure', () => {
    expect(source).toContain('max-invocations: 1');
    expect(source).toContain('max-output-bytes: 1024');
    expect(source).toContain('"issue_number": { "type": "integer"');
    expect(source).toContain('ENCLAVE_ISSUES_READ_PASS');
  });

  it('requires a terminal incomplete output on every failure path', () => {
    expect(source).toContain('call `report_incomplete` on the `safeoutputs`');
    expect(source).toContain('reason based only on the bounded enclave result');
    expect(source).toContain('Never\nreport a failure through `noop`');
    expect(source).toContain('`report_missing_data` is diagnostic only');
    expect(source).toContain('Finish with exactly one terminal safe output');
    expect(source).toContain('`report_incomplete` on failure');
    expect(source).not.toContain('call `safeoutputs missing_data`');
    expect(lock).toContain('const terminalOutputs = outputs.filter((record) =>');
    expect(lock).toContain('agent did not report exactly one terminal safe output');
    expect(lock).not.toContain('const result = outputs.find');
    const manifest = JSON.parse(lock.match(/^# gh-aw-manifest: (.+)$/m)![1]) as {
      mcp_servers: Array<{ name: string; tools: string[] }>;
    };
    expect(manifest.mcp_servers.find(server => server.name === 'safeoutputs')?.tools)
      .toEqual(expect.arrayContaining(['noop', 'report_incomplete']));
  });

  it.each([
    ['successful reads', { type: 'noop', message: 'ENCLAVE_ISSUES_READ_PASS ' +
      '{"list_read":true,"issue_read":true,"comments_read":true,"issue_number":42}' }, true],
    ['diagnostic alongside successful reads', [
      { type: 'report_missing_data', reason: 'comments read may be incomplete' },
      { type: 'noop', message: 'ENCLAVE_ISSUES_READ_PASS ' +
        '{"list_read":true,"issue_read":true,"comments_read":true,"issue_number":42}' },
    ], true],
    ['duplicate success outputs', [
      { type: 'noop', message: 'ENCLAVE_ISSUES_READ_PASS ' +
        '{"list_read":true,"issue_read":true,"comments_read":true,"issue_number":42}' },
      { type: 'noop', message: 'ENCLAVE_ISSUES_READ_PASS ' +
        '{"list_read":true,"issue_read":true,"comments_read":true,"issue_number":42}' },
    ], false],
    ['conflicting terminal outputs', [
      { type: 'noop', message: 'ENCLAVE_ISSUES_READ_PASS ' +
        '{"list_read":true,"issue_read":true,"comments_read":true,"issue_number":42}' },
      { type: 'report_incomplete', reason: 'comments read failed' },
    ], false],
    ['failed comments read', { type: 'noop', message: 'ENCLAVE_ISSUES_READ_PASS ' +
      '{"list_read":true,"issue_read":true,"comments_read":false,"issue_number":42}' }, false],
    ['incomplete result', { type: 'report_incomplete', reason: 'comments read failed' }, false],
    ['diagnostic only', { type: 'report_missing_data', reason: 'comments read failed' }, false],
  ])('keeps the success validator fail-closed for %s', (_name, output, passes) => {
    const frontmatter = yaml.load(source.split('---')[1]) as {
      'post-steps': Array<{ name: string; run: string }>;
    };
    const run = frontmatter['post-steps'].find(step =>
      step.name === 'Validate read-only enclave invocation')!.run;
    const script = run.split("<<'NODE'\n")[1].split('\nNODE')[0];
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'enclave-issues-output-'));
    try {
      const audit = path.join(directory, 'audit.jsonl');
      const outputs = path.join(directory, 'outputs.jsonl');
      fs.writeFileSync(audit, JSON.stringify({
        kind: 'invocation', repo: 'github/gh-aw', sensitivity: 'internal',
      }) + '\n');
      const outputRecords = Array.isArray(output) ? output : [output];
      fs.writeFileSync(outputs, outputRecords.map(record => JSON.stringify(record)).join('\n') + '\n');
      const result = spawnSync(process.execPath, ['-', audit, outputs], {
        input: script, encoding: 'utf8', timeout: 5000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(passes ? 0 : 1);
      if (!passes) expect(result.stderr).toMatch(/agent (?:did not report|reported an invalid)/);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
