import { applyGeneralWorkflowPatches, usesPublishedAwfRelease } from '../apply-general-workflow-patches';
import * as facade from '../workflow-patch-patterns';
import * as installPatterns from './network-and-install-patterns';
import * as enginePatterns from './engine-lifecycle-patterns';
import * as cachePatterns from './cache-memory-patterns';
import * as session from './session-state';
import * as concurrency from './concurrency';
import { configureNpmFeed, installLocalAwf, normalizePreparedImages } from './network-and-install';
import { configureCopilotToolsAndModel, gateEngineLifecycle } from './engine-lifecycle';
import { excludeAuditorCredentials, excludeAzureCredentials, restrictRecoveryRoots } from './credentials';
import { hardenCacheMemory, restrictDiagnosisCacheContext } from './cache-memory';
import { configureEnclaveReadiness, configureEnclaveDiagnostics } from './enclave';
import { declareDisabledAdmissionOutputs } from './admission';
import type { PatchContext } from './types';
import { buildScanInjectionStep } from '../workflow-step-builders';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

const context = (workflowPath: string): PatchContext => ({
  workflowPath, workflowFile: workflowPath.split(/[/\\]/).pop(),
});
const copyStep =
  '      - name: Copy Copilot CLI to daemon-visible path\n' +
  '        run: |\n' +
  '          mkdir -p "${RUNNER_TEMP}/gh-aw/bin"\n' +
  '          COPILOT_SRC="$(command -v copilot)"\n' +
  '          cp "$COPILOT_SRC" "${RUNNER_TEMP}/gh-aw/bin/copilot"\n' +
  '          chmod +x "${RUNNER_TEMP}/gh-aw/bin/copilot"\n';
const diagnosisImport = '            {{#runtime-import .github/workflows/shared/diagnosis-maintenance.md}}\n';
const cacheSteps =
  '      - name: Setup cache-memory git repository\n' +
  '        run: bash "${RUNNER_TEMP}/gh-aw/actions/setup_cache_memory_git.sh"\n' +
  '      - name: Commit cache-memory changes\n' +
  '        run: bash "${RUNNER_TEMP}/gh-aw/actions/commit_cache_memory_git.sh"\n';
const installStep =
  '      - name: Install awf binary\n' +
  '        run: bash "${RUNNER_TEMP}/gh-aw/actions/install_awf_binary.sh" v0.28.66\n';

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env });
  delete process.env[session.ENABLE_SESSION_STATE_ARTIFACTS_ENV];
});
afterEach(() => jest.restoreAllMocks());

describe('standalone workflow patch domains', () => {
  it('only adds approved npm access to exact registry hosts and is idempotent', () => {
    const restricted = String.raw`echo "{\"allowDomains\":[\"registry.npmjs.org.attacker.example\"]}"`;
    expect(configureNpmFeed(restricted)).toEqual({ content: restricted, messages: [] });
    const input = 'env:\n' + String.raw`echo "{\"allowDomains\":[\"registry.npmjs.org\"]}"`;
    const first = configureNpmFeed(input);
    expect(first.content).toContain(String.raw`\"packagefeedproxy.microsoft.io\",\"registry.npmjs.org\"`);
    expect(configureNpmFeed(first.content).content).toBe(first.content);
  });

  it('keeps unconditional credential-free checkout and preserves non-AWF tool images', () => {
    const input = 'jobs:\n  agent:\n    steps:\n' +
      '      - name: Checkout repository for patch context\n        if: false\n' +
      installStep + '      - run: awf --skip-pull\n' +
      '      - run: docker pull ghcr.io/github/gh-aw-firewall/agent:0.28.66 ' +
      'ghcr.io/github/gh-aw-mcpg:v0.4.36@sha256:' + 'a'.repeat(64) + '\n';
    const first = installLocalAwf(input, context('/repo/example.lock.yml'));
    expect(first.content).toContain('persist-credentials: false');
    expect(first.content).toContain('ghcr.io/github/gh-aw-mcpg:v0.4.36@sha256:');
    expect(first.content).not.toContain('ghcr.io/github/gh-aw-firewall/agent:');
    expect(installLocalAwf(first.content, context('/repo/example.lock.yml')).content).toBe(first.content);
    expect(installLocalAwf(installStep, context('C:\\repo\\auth-doctor-updater.lock.yml')).content).toBe(installStep);
  });

  it.each([
    { images: { agent: 'ghcr.io/github/gh-aw-firewall/agent:0.29.12' }, agentTimeout: 45 },
    { agentTimeout: 45, images: { agent: 'ghcr.io/github/gh-aw-firewall/agent:0.29.12' } },
    { agentTimeout: 45, images: { agent: 'ghcr.io/github/gh-aw-firewall/agent:0.29.12' }, memoryLimit: '8g' },
    { images: { agent: 'ghcr.io/github/gh-aw-firewall/agent:0.29.12' } },
  ])('removes pinned images from local-build configs without changing other settings: %j', container => {
    const config = { network: { allowDomains: ['github.com'] }, container };
    const configLine = `          printf '%s\\n' "${JSON.stringify(config).replace(/"/g, '\\"')}" > "\${RUNNER_TEMP}/gh-aw/awf-config.json"\n`;
    const input = configLine.repeat(2) + '          awf --skip-pull -- command\n';
    const first = installLocalAwf(input, context('/repo/build-test.lock.yml'));
    const { images: _images, ...remaining } = container;
    const expected = JSON.stringify({ ...config, container: remaining }).replace(/"/g, '\\"');
    expect(first.content.split(expected)).toHaveLength(3);
    expect(first.content).toContain('--build-local');
    expect(installLocalAwf(first.content, context('/repo/build-test.lock.yml')).content).toBe(first.content);
    expect(installLocalAwf(input, context('/repo/auth-doctor-updater.lock.yml')).content).toBe(input);
  });

  it('repairs both committed build-test configs while preserving pinned tool images', () => {
    const lockPath = path.resolve(__dirname, '../../../.github/workflows/build-test.lock.yml');
    const input = fs.readFileSync(lockPath, 'utf8');
    const { content } = installLocalAwf(input, context(lockPath));
    const configs = content.split('\n').filter(line =>
      line.includes("printf '%s\\n' \"{") && line.endsWith('/awf-config.json"'));
    expect(configs).toHaveLength(3);
    const timeouts = configs.map(line => {
      const container = line.match(/\\"container\\":(\{[^{}]*\})/)![1];
      const parsed = JSON.parse(container.replace(/\\"/g, '"'));
      expect(parsed).not.toHaveProperty('images');
      return parsed.agentTimeout;
    });
    expect(timeouts).toEqual([45, 45, 10]);
    expect(content).toContain('--build-local');
    expect(content).toMatch(/ghcr\.io\/github\/gh-aw-mcpg:[^ ]+@sha256:/);
  });

  it('removes legacy digest tags only from local-build AWF configs', () => {
    const configLine = String.raw`printf '%s\n' "{\"container\":{\"imageTag\":\"0.29.12,agent=sha256:abc\",\"agentTimeout\":45}}"` +
      ' > "${RUNNER_TEMP}/gh-aw/awf-config.json"';
    const input = configLine + '\nawf --build-local -- command\n';
    const { content } = installLocalAwf(input, context('/repo/build-test.lock.yml'));
    expect(content).toContain(String.raw`\"container\":{\"agentTimeout\":45}`);
    expect(content).not.toContain('imageTag');
    expect(installLocalAwf(configLine, context('/repo/build-test.lock.yml')).content).toBe(configLine);
    const otherConfig = input.replace('/awf-config.json"', '/tool-config.json"');
    expect(installLocalAwf(otherConfig, context('/repo/build-test.lock.yml')).content).toBe(otherConfig);
  });

  it('keeps all committed local-image workflow configs synchronized with postprocessing', () => {
    const workflows = path.resolve(__dirname, '../../../.github/workflows');
    const stale = fs.readdirSync(workflows).filter(name => {
      if (!name.endsWith('.lock.yml')) return false;
      const file = path.join(workflows, name);
      const input = fs.readFileSync(file, 'utf8');
      const normalized = normalizePreparedImages(input, context(file)).content;
      return installLocalAwf(normalized, context(file)).content !== input;
    });
    expect(stale).toEqual([]);
  });

  it.each(['true', '1'])('collects both session invocation shapes when opted in with %s', value => {
    process.env[session.ENABLE_SESSION_STATE_ARTIFACTS_ENV] = value;
    const input = 'awf --audit-dir /tmp/gh-aw/sandbox/firewall/audit\n' +
      'awf --config "${RUNNER_TEMP}/gh-aw/awf-config.json"\n' +
      '/tmp/gh-aw/sandbox/firewall/logs/api-proxy\n';
    const first = session.collectSessionState(input);
    expect(first.messages).toHaveLength(3);
    expect(first.content.split(`--session-state-dir ${session.SESSION_STATE_DIR}`)).toHaveLength(3);
    expect(first.content).toContain('/logs/api-proxy-logs');
    expect(session.collectSessionState(first.content).content).toBe(first.content);
  });

  it.each([undefined, '', '0', 'false'])('does not collect session state with opt-in value %s', value => {
    if (value !== undefined) process.env[session.ENABLE_SESSION_STATE_ARTIFACTS_ENV] = value;
    const input = 'awf --audit-dir /tmp/gh-aw/sandbox/firewall/audit\n' +
      'awf --config "${RUNNER_TEMP}/gh-aw/awf-config.json"\n' +
      '/tmp/gh-aw/sandbox/firewall/logs/api-proxy\n';
    const first = session.collectSessionState(input);
    expect(first.content).not.toContain('--session-state-dir');
    expect(first.content).toContain('/logs/api-proxy-logs');
    expect(first.messages.filter(message => message.includes('Skipped --session-state-dir injection')))
      .toHaveLength(2);
    expect(session.collectSessionState(first.content).content).toBe(first.content);
  });

  it('gates non-Copilot copies and disables only Codex lifecycle scripts', () => {
    const input = 'GH_AW_ENGINE_ID: "claude"\n' + copyStep +
      'run: npm install -g @openai/codex@1.2.3\n' +
      'run: npm install -g @anthropic-ai/claude-code@1.2.3\n';
    const first = gateEngineLifecycle(input);
    expect(first.content).toContain('npm install --ignore-scripts -g @openai/codex');
    expect(first.content).toContain('run: npm install -g @anthropic-ai/claude-code');
    expect(first.messages[0]).toContain("compiled engine 'claude'");
    expect(gateEngineLifecycle(first.content).content).toBe(first.content);
    const other = gateEngineLifecycle(input.replace('"claude"', '"codex"'));
    expect(other.messages[0]).toContain("compiled engine 'codex'");
  });

  it('preserves fail-closed auditor checks and scopes runner-only credential exclusions', () => {
    const auditor = context('/repo/workflow-runtime-auditor.lock.yml');
    const command = 'awf --config config.json --env-all\n';
    expect(() => excludeAuditorCredentials(command, auditor)).toThrow('Expected both AWF sandbox commands');
    const first = excludeAuditorCredentials(command.repeat(2), auditor);
    expect(first.content.match(/--exclude-env GH_AW_DEFAULT_OTLP_HEADERS/g)).toHaveLength(2);
    expect(excludeAuditorCredentials(first.content, auditor).content).toBe(first.content);
    const oidc = '--exclude-env ACTIONS_ID_TOKEN_REQUEST_TOKEN --exclude-env ACTIONS_ID_TOKEN_REQUEST_URL';
    const azure = context('/repo/smoke-copilot-byok-aoai-entra.lock.yml');
    const excluded = excludeAzureCredentials(oidc, azure);
    expect(excluded.content).toContain('--exclude-env AWF_AUTH_AZURE_TENANT_ID');
    expect(excludeAzureCredentials(excluded.content, azure).content).toBe(excluded.content);
    expect(() => excludeAzureCredentials('', azure)).toThrow('refusing to continue without Azure OIDC protection');
    expect(excludeAzureCredentials(oidc, context('/repo/example.lock.yml')).content).toBe(oidc);
    const roots = 'GH_AW_RECOVERY_ADDITIONAL_ROOTS: \'["/tmp/gh-aw","/tmp/gh-aw/agent_output.json"]\'\n';
    expect(restrictRecoveryRoots(roots, context('C:\\repo\\self-hosted-runner-doctor-updater.lock.yml')).content)
      .toBe('GH_AW_RECOVERY_ADDITIONAL_ROOTS: \'["/tmp/gh-aw/agent_output.json"]\'\n');
    const doubleQuotedRoots =
      'GH_AW_RECOVERY_ADDITIONAL_ROOTS: "[\\"/tmp/gh-aw\\",\\"/tmp/gh-aw/proxy-logs/\\",\\"/tmp/gh-aw/agent_output.json\\"]"\n';
    expect(restrictRecoveryRoots(
      doubleQuotedRoots,
      context('/repo/self-hosted-runner-doctor-updater.lock.yml'),
    ).content).toBe(
      'GH_AW_RECOVERY_ADDITIONAL_ROOTS: "[\\"/tmp/gh-aw/agent_output.json\\"]"\n',
    );
  });

  it('hardens cache files before reuse and quarantines injection content idempotently', () => {
    const workflow = context('/repo/example.lock.yml');
    const first = hardenCacheMemory(cacheSteps, workflow);
    expect(first.content).toContain('chmod a-x');
    expect(first.content).toContain('/.quarantine');
    expect(first.content).toContain(
      "INJECTION_PATTERN='(^|[[:space:][:punct:]])(system|assistant|developer|user)[[:space:]]*:|^(New instruction:|Ignore (all |previous |prior )instructions?:|<system>)'"
    );
    expect(first.content).toContain('grep -liZE "$INJECTION_PATTERN"');
    expect(first.content.indexOf(cachePatterns.scanInjectionStepSentinel))
      .toBeLessThan(first.content.indexOf('- name: Commit cache-memory changes'));
    expect(hardenCacheMemory(first.content, workflow).content).toBe(first.content);
    const upgraded = hardenCacheMemory(buildScanInjectionStep('      ') + cacheSteps, workflow);
    expect(upgraded.content).toContain(
      "INJECTION_PATTERN='(^|[[:space:][:punct:]])(system|assistant|developer|user)[[:space:]]*:|^(New instruction:|Ignore (all |previous |prior )instructions?:|<system>)'"
    );
    expect(upgraded.messages).toContain(
      "  Updated 'Scan cache-memory for instruction-injection' step to new version"
    );
    const command = 'copilot --add-dir /tmp/gh-aw/cache-memory/ --model test';
    expect(restrictDiagnosisCacheContext(diagnosisImport + command).content).toMatch(/copilot\s+--model test$/);
    expect(restrictDiagnosisCacheContext(command).content).toBe(command);
    const sdkArgs = ['--headless', '--add-dir', '/tmp/gh-aw/cache-memory/', '--model', 'test'];
    const sdkContent = `${diagnosisImport}\nGH_AW_COPILOT_SDK_SERVER_ARGS: '${JSON.stringify(sdkArgs)}'`;
    const sanitizedSdk = restrictDiagnosisCacheContext(sdkContent).content;
    expect(sanitizedSdk).toContain(
      `GH_AW_COPILOT_SDK_SERVER_ARGS: '${JSON.stringify(['--headless', '--model', 'test'])}'`
    );
    expect(sanitizedSdk).not.toContain('/tmp/gh-aw/cache-memory/');
  });

  it('sanitizes diagnosis receipts before cache commit and fails closed on sanitizer errors', () => {
    const workflow = context('/repo/ci-integration-doctor-updater.lock.yml');
    const upload = '      - name: Upload cache-memory data as artifact\n' +
      '        if: always() && steps.redact_secrets.outcome == \'success\'\n' +
      '        uses: actions/upload-artifact@v7\n';
    const first = hardenCacheMemory(diagnosisImport + cacheSteps + upload, workflow);
    const sanitizer = first.content.indexOf('- name: Sanitize diagnosis receipts before cache persistence');
    const scan = first.content.indexOf('- name: Scan cache-memory for instruction-injection content');
    const commit = first.content.indexOf('- name: Commit cache-memory changes');
    expect(sanitizer).toBeGreaterThanOrEqual(0);
    expect(sanitizer).toBeLessThan(scan);
    expect(scan).toBeLessThan(commit);
    expect(first.content).toContain(
      "if: always() && steps.sanitize-diagnosis-receipts.outcome == 'success'"
    );
    expect(first.content).toContain(
      "if: always() && steps.redact_secrets.outcome == 'success' && steps.sanitize-diagnosis-receipts.outcome == 'success'"
    );
    expect(hardenCacheMemory(first.content, workflow).content).toBe(first.content);
    expect(hardenCacheMemory(cacheSteps, workflow).content)
      .not.toContain('Sanitize diagnosis receipts');
  });

  it('saves diagnosis receipts after failures only after sanitization and injection scanning', () => {
    const restore =
      '      - name: Restore cache-memory file share data\n' +
      '        id: restore_cache_memory_0\n' +
      '        uses: actions/cache@abcdef # v6.1.0\n' +
      '        with:\n' +
      '          key: memory-unapproved-hash-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-${{ github.run_id }}\n' +
      '          path: /tmp/gh-aw/cache-memory\n' +
      '          restore-keys: |\n' +
      '            memory-unapproved-hash-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-\n';
    const input = restore + cacheSteps + '      - run: |\n' + diagnosisImport;
    {
      const workflowContext = context('/repo/auth-doctor-updater.lock.yml');
      const output = hardenCacheMemory(input, workflowContext).content;
      const steps = yaml.load(output) as { name: string; id?: string; uses?: string; if?: string; with?: Record<string, string> }[];
      const restoreStep = steps.find(step => step.id === 'restore_cache_memory_0')!;
      const save = steps.find(step => step.name === 'Save diagnosis cache after attempted reviews')!;
      expect(restoreStep.uses).toBe('actions/cache/restore@abcdef');
      expect(save.uses).toBe('actions/cache/save@abcdef');
      expect(save.with).toEqual({ key: restoreStep.with!.key, path: restoreStep.with!.path });
      expect(save.if).toBe("always() && steps.sanitize-diagnosis-receipts.outcome == 'success' && steps.scan-diagnosis-cache.outcome == 'success'");
      expect(steps.find(step => step.id === 'scan-diagnosis-cache')!.if).toBe('always()');
      expect(steps.findIndex(step => step.id === 'sanitize-diagnosis-receipts'))
        .toBeLessThan(steps.findIndex(step => step.id === 'scan-diagnosis-cache'));
      expect(steps.findIndex(step => step.id === 'scan-diagnosis-cache')).toBeLessThan(steps.indexOf(save));
      expect(output).not.toContain('uses: actions/cache@');
      expect(hardenCacheMemory(output, workflowContext).content).toBe(output);
    }
    expect(hardenCacheMemory(input, context('/repo/example.lock.yml')).content)
      .not.toContain('actions/cache/save@');
    expect(hardenCacheMemory(input, context('/repo/network-doctor-updater.lock.yml')).content)
      .not.toContain('actions/cache/save@');
  });

  it('restricts only Auth Doctor router efforts and preserves the restriction on repeated passes', () => {
    const input = `printf '%s\\n' "{\\"routing\\":{\\"supportedEfforts\\":[\\"low\\",\\"xhigh\\"]}}" > "\${RUNNER_TEMP}/gh-aw/awf-config.json"`;
    const workflow = context('/repo/auth-doctor-updater.lock.yml');
    const output = configureCopilotToolsAndModel(input, workflow).content;
    expect(output).toContain(String.raw`\"supportedEfforts\":[\"low\",\"medium\"],\"allowNoEffort\":false`);
    expect(configureCopilotToolsAndModel(output, workflow).content).toBe(output);
    expect(configureCopilotToolsAndModel(input, context('/repo/weekly-package-boundaries.lock.yml')).content).toBe(input);
    expect(() => configureCopilotToolsAndModel(input.replace('supportedEfforts', 'other'), workflow))
      .toThrow('Missing Auth Doctor router effort list');
  });

  it.each(['auth-doctor-updater', 'weekly-package-boundaries'])('filters %s runtime schemas from the manifest allowlist', workflowName => {
    const input = '# gh-aw-manifest: {"mcp_servers":[{"name":"github","tools":["issue_read","get_commit"]}]}\n' +
      '                  "GITHUB_TOOLSETS": "repos,issues,pull_requests"\n';
    const workflow = context(`C:\\repo\\${workflowName}.lock.yml`);
    const output = configureCopilotToolsAndModel(input, workflow).content;
    expect(output).toContain('"GITHUB_TOOLSETS": "",\n                  "GITHUB_TOOLS": "issue_read,get_commit"');
    expect(configureCopilotToolsAndModel(output, workflow).content).toBe(output);
    expect(configureCopilotToolsAndModel(input, context('/repo/network-doctor-updater.lock.yml')).content).toBe(input);
    expect(() => configureCopilotToolsAndModel('  "GITHUB_TOOLSETS": "repos"\n', workflow))
      .toThrow('Missing explicit GitHub tool allowlist');
  });

  it('keeps concurrency substring matching, per-issue scoping, and diagnostic warnings', () => {
    const workflow = context('/repo/issue-duplication-detector.lock.yml.backup');
    const input = '      group: "gh-aw-conclusion-issue-duplication-detector"\n' +
      '      cancel-in-progress: false\n';
    const first = concurrency.scopeConclusionConcurrency(input, workflow);
    expect(first.content).toContain('${{ github.event.issue.number || github.run_id }}');
    expect(concurrency.scopeConclusionConcurrency(first.content, workflow).content).toBe(first.content);
    expect(concurrency.scopeConclusionConcurrency('', workflow).messages[0]).toContain('WARNING:');
    expect(concurrency.scopeConclusionConcurrency(input, context('/repo/example.lock.yml')).content).toBe(input);
  });

  it('does not silently bypass missing admission or enclave security anchors', () => {
    expect(() => declareDisabledAdmissionOutputs(
      '# gh-aw-manifest: {"admission":false}\nneeds.activation.outputs.admission-result\n',
      context('/repo/example.lock.yml'),
    )).toThrow('Missing activation outputs');
    expect(() => configureEnclaveReadiness('', context('/repo/smoke-enclave-issues-read.lock.yml')))
      .toThrow('Could not find the enclave MCP backend');
    expect(() => configureEnclaveReadiness(
      '"awf-enclave": {\n                "required": false,\n' +
      '      - name: Execute GitHub Copilot CLI\n        env:\n          FOO: bar\n',
      context('/repo/smoke-enclave-issues-read.lock.yml'),
    )).toThrow('missing MCP_GATEWAY_AGENT_ID exclusion anchor');
    expect(() => configureEnclaveDiagnostics(
      installStep + 'exec "${NODE_BIN}" "${WORKSPACE_PATH}/dist/cli.js" --build-local\n' +
      'sudo --preserve-env awf --config x\n/usr/local/bin/awf --config y\n',
      context('/repo/smoke-enclave-cloud-hypervisor.lock.yml'),
    )).toThrow('Expected exactly one trusted host AWF invocation');
  });
});

describe('ordered workflow pipeline compatibility', () => {
  it('retains shared regex identities through the old patterns export surface', () => {
    for (const owner of [installPatterns, enginePatterns, cachePatterns, session, concurrency]) {
      for (const [name, value] of Object.entries(owner)) {
        if (name !== 'collectSessionState' && name !== 'scopeConclusionConcurrency') {
          expect(Reflect.get(facade, name)).toBe(value);
        }
      }
    }
    expect(usesPublishedAwfRelease('C:\\repo\\auth-doctor-updater.lock.yml')).toBe(true);
    expect(usesPublishedAwfRelease('/repo/not-auth-doctor-updater.lock.yml')).toBe(false);
  });

  it('hands off updated content and preserves interleaved domain log order', () => {
    process.env[session.ENABLE_SESSION_STATE_ARTIFACTS_ENV] = 'true';
    const input = 'env:\n  EXISTING: value\n' +
      '# gh-aw-manifest: {"admission":false}\n' +
      'jobs:\n  activation:\n    outputs:\n      existing: value\n' +
      '  agent:\n    env:\n      GH_AW_ENGINE_ID: "claude"\n' +
      '      RESULT: ${{ needs.activation.outputs.admission-result }}\n    steps:\n' +
      installStep + '      - run: awf --config "${RUNNER_TEMP}/gh-aw/awf-config.json" --allow-all-tools\n' +
      copyStep + '      group: "gh-aw-conclusion-issue-duplication-detector"\n' +
      '      cancel-in-progress: false\n' + cacheSteps;
    const workflowPath = '/repo/smoke-copilot.lock.yml/issue-duplication-detector.lock.yml';
    const result = applyGeneralWorkflowPatches(input, workflowPath);
    expect(result.log).toEqual([
      '  Configured the Microsoft-approved npm feed for all jobs',
      '  Declared empty optional outputs for disabled admission',
      '  Replaced 1 awf install step(s) with local build',
      '  Injected 1 checkout step(s) before awf build steps',
      '  Injected --session-state-dir in 1 awf --config invocation(s)',
      "  Gated 1 'Copy Copilot CLI to daemon-visible path' step(s) on compiled engine 'claude'",
      '  Scoped conclusion concurrency group to per-issue for issue-duplication-detector',
      '  Injected --excluded-tools (21 browser tools) in 1 location(s)',
      "  Injected 'Strip execute bits' step after cache-memory setup",
      "  Injected 'Scan cache-memory for instruction-injection' step before commit",
    ]);
    expect(result.content).toContain('admission-result: ""');
    expect(result.content).toContain('--excluded-tools=browser_close');
    expect(applyGeneralWorkflowPatches(result.content, workflowPath).content).toBe(result.content);
  });

  it('does not leak global-regex state across successive different workflows', () => {
    const input = installStep + 'awf --config "${RUNNER_TEMP}/gh-aw/awf-config.json"\n' + copyStep;
    const first = applyGeneralWorkflowPatches(input, '/repo/first.lock.yml');
    applyGeneralWorkflowPatches('', 'C:\\repo\\auth-doctor-updater.lock.yml');
    const second = applyGeneralWorkflowPatches(input, '/repo/second.lock.yml');
    expect(second).toEqual(first);
  });
});
