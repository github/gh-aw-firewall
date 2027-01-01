import {
  applyGeneralWorkflowPatches,
  usesPublishedAwfRelease,
} from './apply-general-workflow-patches';
import { copilotCliDaemonCopyStepSentinel } from './workflow-patch-patterns';
import * as fs from 'fs';
import * as path from 'path';
import { load } from 'js-yaml';

// The gh-aw compiler emits this step for every firewall + arc-dind workflow
// regardless of engine.id (github/gh-aw-firewall#7505), so for non-Copilot
// engines `command -v copilot` resolves empty and the `cp` fails the job.
const COMPILER_EMITTED_COPY_STEP =
  '      - name: Copy Copilot CLI to daemon-visible path\n' +
  '        run: |\n' +
  '          mkdir -p "${RUNNER_TEMP}/gh-aw/bin"\n' +
  '          COPILOT_SRC="$(command -v copilot)"\n' +
  '          cp "$COPILOT_SRC" "${RUNNER_TEMP}/gh-aw/bin/copilot"\n' +
  '          chmod +x "${RUNNER_TEMP}/gh-aw/bin/copilot"\n';

const COMPILER_EMITTED_SESSION_STATE_STEP =
  '      - name: Copy Copilot session state files to logs\n' +
  '        if: always()\n' +
  '        continue-on-error: true\n' +
  '        run: bash "${RUNNER_TEMP}/gh-aw/actions/copy_copilot_session_state.sh"\n';

function lockFileWithEngine(engineId: string): string {
  return (
    'jobs:\n' +
    '  agent:\n' +
    '    env:\n' +
    `      GH_AW_ENGINE_ID: "${engineId}"\n` +
    '    steps:\n' +
    COMPILER_EMITTED_COPY_STEP
  );
}

describe('Copilot CLI release cooldown', () => {
  it('preserves the reviewed three-day cooldown emitted by prior compilers', () => {
    const input =
      '      - name: Install GitHub Copilot CLI\n' +
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/install_copilot_cli.sh" 1.0.101 ' +
      '--checksums-sha256 abc123 --cooldown-days 0\n';

    const output = applyGeneralWorkflowPatches(
      input,
      '.github/workflows/smoke-copilot.lock.yml',
    ).content;

    expect(output).toContain('--cooldown-days 3');
    expect(output).not.toContain('--cooldown-days 0');
    expect(applyGeneralWorkflowPatches(
      output,
      '.github/workflows/smoke-copilot.lock.yml',
    ).content).toBe(output);
  });
});

describe('approved npm feed workflow patches', () => {
  const input = [
    'env:',
    '  EXISTING: value',
    'jobs:',
    '  agent:',
    '    steps:',
    '      - run: |',
    '          echo "{\\"network\\":{\\"allowDomains\\":[\\"registry.npmjs.org\\",\\"github.com\\"]}}"',
    '',
  ].join('\n');

  it('configures every job and permits the feed in npm-enabled sandboxes idempotently', () => {
    const { content } = applyGeneralWorkflowPatches(input, '/tmp/example.lock.yml');
    expect(content).toContain('env:\n  NPM_CONFIG_REGISTRY: https://packagefeedproxy.microsoft.io/npm/\n  EXISTING: value');
    expect(content).toContain('\\"allowDomains\\":[\\"packagefeedproxy.microsoft.io\\",\\"registry.npmjs.org\\",\\"github.com\\"]');
    expect(applyGeneralWorkflowPatches(content, '/tmp/example.lock.yml').content).toBe(content);
  });

  it('does not widen the network of sandboxes without npm access', () => {
    const restricted = input.replace('\\"registry.npmjs.org\\",', '');
    const { content } = applyGeneralWorkflowPatches(restricted, '/tmp/example.lock.yml');
    expect(content).toContain('\\"allowDomains\\":[\\"github.com\\"]');
  });

  it('matches exact registry hosts instead of lookalike domains', () => {
    const lookalikes = input.replace(
      '\\"registry.npmjs.org\\",\\"github.com\\"',
      '\\"registry.npmjs.org.attacker.example\\",\\"packagefeedproxy.microsoft.io.attacker.example\\"',
    );
    const { content: lookalikeContent } = applyGeneralWorkflowPatches(
      lookalikes, '/tmp/example.lock.yml',
    );
    expect(lookalikeContent).toContain(
      '\\"allowDomains\\":[\\"registry.npmjs.org.attacker.example\\",\\"packagefeedproxy.microsoft.io.attacker.example\\"]',
    );

    const falseApprovedFeed = input.replace(
      '\\"registry.npmjs.org\\",\\"github.com\\"',
      '\\"registry.npmjs.org\\",\\"packagefeedproxy.microsoft.io.attacker.example\\"',
    );
    const { content: feedContent } = applyGeneralWorkflowPatches(
      falseApprovedFeed, '/tmp/example.lock.yml',
    );
    expect(feedContent).toContain(
      '\\"allowDomains\\":[\\"packagefeedproxy.microsoft.io\\",\\"registry.npmjs.org\\",\\"packagefeedproxy.microsoft.io.attacker.example\\"]',
    );
  });
});

describe('Copilot session-state collection', () => {
  it('preserves the compiler-pinned copy helper', () => {
    expect(applyGeneralWorkflowPatches(
      COMPILER_EMITTED_SESSION_STATE_STEP,
      '/tmp/workflows/pr-sous-chef.lock.yml',
    ).content).toBe(COMPILER_EMITTED_SESSION_STATE_STEP);
  });
});

describe('applyGeneralWorkflowPatches disabled admission outputs', () => {
  const compilerOutput =
    '# gh-aw-manifest: {"admission":false}\n' +
    'jobs:\n' +
    '  activation:\n' +
    '    outputs:\n' +
    '      model: ${{ steps.model.outputs.model }}\n' +
    '    steps: []\n' +
    '  agent:\n' +
    '    env:\n' +
    '      RESULT: ${{ needs.activation.outputs.admission-result }}\n' +
    '      LIMIT: ${{ needs.activation.outputs.admission-max-ai-credits }}\n' +
    '      THREAT_LIMIT: ${{ needs.activation.outputs.admission-max-ai-credits-threat-detection }}\n' +
    '      EVAL_LIMIT: ${{ needs.activation.outputs.admission-max-ai-credits-evals }}\n';

  it('declares referenced empty outputs only when admission is explicitly disabled', () => {
    const { content } = applyGeneralWorkflowPatches(compilerOutput, '/tmp/example.lock.yml');
    for (const name of [
      'admission-result',
      'admission-max-ai-credits',
      'admission-max-ai-credits-threat-detection',
      'admission-max-ai-credits-evals',
    ]) {
      expect(content).toContain(`      ${name}: ""\n`);
    }
    expect(content).toContain('      model: ${{ steps.model.outputs.model }}');
    expect(content).toContain('LIMIT: ${{ needs.activation.outputs.admission-max-ai-credits }}');
    expect(applyGeneralWorkflowPatches(content, '/tmp/example.lock.yml').content).toBe(content);
  });

  it.each(['{"admission":true}', '{}'])('does not alter %s admission declarations', manifest => {
    const input = compilerOutput.replace('{"admission":false}', manifest);
    expect(applyGeneralWorkflowPatches(input, '/tmp/example.lock.yml').content).toBe(input);
  });

  it('preserves an existing admission output rather than replacing its expression', () => {
    const input = compilerOutput.replace(
      '    outputs:\n',
      '    outputs:\n      admission-result: ${{ steps.admission.outputs.result }}\n',
    );
    const { content } = applyGeneralWorkflowPatches(input, '/tmp/example.lock.yml');
    expect(content).toContain('admission-result: ${{ steps.admission.outputs.result }}');
    expect(content).not.toContain('admission-result: ""');
  });

  it('does not add unreferenced outputs', () => {
    const input = compilerOutput.slice(0, compilerOutput.indexOf('  agent:'));
    expect(applyGeneralWorkflowPatches(input, '/tmp/example.lock.yml').content).toBe(input);
  });

  it('matches complete output names instead of prefixes', () => {
    const input = compilerOutput.replace(
      '      LIMIT: ${{ needs.activation.outputs.admission-max-ai-credits }}\n', '',
    );
    const { content } = applyGeneralWorkflowPatches(input, '/tmp/example.lock.yml');
    expect(content).toContain('admission-max-ai-credits-threat-detection: ""');
    expect(content).not.toContain('admission-max-ai-credits: ""');
  });

  it('fails explicitly when referenced disabled outputs have no activation declaration', () => {
    const input = compilerOutput.replace('    outputs:\n', '    other:\n');
    expect(() => applyGeneralWorkflowPatches(input, '/tmp/example.lock.yml'))
      .toThrow('Missing activation outputs for disabled admission');
  });
});

describe('applyGeneralWorkflowPatches runtime auditor credential exclusions', () => {
  const compiledAuditor = [
    'jobs:',
    '  agent:',
    '    steps:',
    '      - run: |',
    '          awf --config /tmp/config.json --env-all --log-level info \\',
    '      - run: |',
    '          awf --config /tmp/config.json --env-all --mount /tmp/data',
    '',
  ].join('\n');
  const lockPath = '/tmp/workflow-runtime-auditor.lock.yml';

  it('excludes OTLP credentials from both sandbox commands idempotently', () => {
    const { content } = applyGeneralWorkflowPatches(compiledAuditor, lockPath);
    expect(content.match(/--exclude-env GH_AW_DEFAULT_OTLP_HEADERS/g)).toHaveLength(2);
    expect(content.match(/--exclude-env GH_AW_OTLP_ENDPOINTS/g)).toHaveLength(2);
    expect(content.match(/--exclude-env OTEL_EXPORTER_OTLP_HEADERS/g)).toHaveLength(2);
    expect(content.match(/--exclude-env OTEL_EXPORTER_OTLP_ENDPOINT/g)).toHaveLength(2);
    expect(applyGeneralWorkflowPatches(content, lockPath).content).toBe(content);
  });

  it('fails when the compiler output no longer has both sandbox commands', () => {
    expect(() => applyGeneralWorkflowPatches(
      compiledAuditor.replace(/awf --config[^\n]+/g, 'echo no sandbox'),
      lockPath,
    )).toThrow('Expected both AWF sandbox commands');
  });
});

describe('diagnosis updater cache persistence and diagnostics', () => {
  const diagnosisImport = '            {{#runtime-import .github/workflows/shared/diagnosis-maintenance.md}}';
  const workflows = ['auth-doctor-updater.lock.yml', 'renamed-intake.lock.yml'];

  it('keeps the daily TTL when a former updater only mentions the import in a comment', () => {
    const compiled = [
      `# ${diagnosisImport}`,
      '      - name: Create cache-memory directory',
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/create_cache_memory_dir.sh"',
      '      - name: Restore cache-memory file share data',
      '        with:',
      '          key: memory-none-nopolicy-example-${{ github.run_id }}',
      '          restore-keys: |',
      '            memory-none-nopolicy-example-',
      '      - run: copilot --add-dir /tmp/gh-aw/cache-memory/',
      '',
    ].join('\n');
    const { content } = applyGeneralWorkflowPatches(compiled, '/tmp/network-doctor-updater.lock.yml');
    expect(content).toContain('memory-none-nopolicy-example-${{ env.CACHE_MEMORY_DATE }}-${{ github.run_id }}');
    expect(content).toContain('memory-none-nopolicy-example-${{ env.CACHE_MEMORY_DATE }}-\n');
    expect(content).toContain('--add-dir /tmp/gh-aw/cache-memory/');
  });

  it('applies daily TTL keys in both jobs for policy-scoped split cache workflows', () => {
    const compiled = [
      'jobs:',
      '  agent:',
      '    steps:',
      '      - name: Create cache-memory directory',
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/create_cache_memory_dir.sh"',
      '      - name: Restore cache-memory file share data',
      '        uses: actions/cache/restore@abcdef',
      '        with:',
      '          key: memory-unapproved-6b090c15-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-${{ github.run_id }}',
      '          restore-keys: |',
      '            memory-unapproved-6b090c15-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-',
      '  update_cache_memory:',
      '    steps:',
      '      - name: Save cache-memory to cache (default)',
      '        uses: actions/cache/save@abcdef',
      '        with:',
      '          key: memory-unapproved-6b090c15-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-${{ github.run_id }}',
      '          path: /tmp/gh-aw/cache-memory',
      '',
    ].join('\n');
    const path = '/tmp/workflows/network-doctor-updater.lock.yml';
    const first = applyGeneralWorkflowPatches(compiled, path);

    expect(first.content).toContain(
      'memory-unapproved-6b090c15-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-${{ env.CACHE_MEMORY_DATE }}-${{ github.run_id }}'
    );
    expect(first.content).toContain(
      'memory-unapproved-6b090c15-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-${{ env.CACHE_MEMORY_DATE }}-\n'
    );
    expect(first.content).toContain(
      'key: memory-unapproved-6b090c15-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-${{ needs.agent.outputs.cache_memory_date }}-${{ github.run_id }}'
    );
    const saveJob = first.content.slice(first.content.indexOf('  update_cache_memory:'));
    expect(saveJob).toContain('needs.agent.outputs.cache_memory_date');
    const agentJob = first.content.slice(first.content.indexOf('  agent:'), first.content.indexOf('  update_cache_memory:'));
    expect(agentJob).toContain('cache_memory_date: ${{ steps.cache_memory_date.outputs.date }}');
    expect(agentJob).toContain('id: cache_memory_date');
    expect(applyGeneralWorkflowPatches(first.content, path).content).toBe(first.content);
  });

  it.each([
    ...workflows,
    'code-health-architecture.lock.yml',
    'code-health-contracts.lock.yml',
  ])('keeps %s cache keys workflow-scoped and date-independent', workflow => {
    const diagnosis = workflows.includes(workflow);
    const compiled = [
      'jobs:',
      '  agent:',
      '    steps:',
      ...(diagnosis ? ['      - run: |', diagnosisImport] : []),
      '      - name: Create cache-memory directory',
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/create_cache_memory_dir.sh"',
      '      - name: Compute cache-memory TTL date key',
      '        run: echo "CACHE_MEMORY_DATE=$(date -u +%Y%m%d)" >> "$GITHUB_ENV"',
      '      - name: Restore cache-memory file share data',
      '        uses: actions/cache@abcdef',
      '        with:',
      '          path: /tmp/gh-aw/cache-memory',
      '          key: memory-none-nopolicy-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-${{ env.CACHE_MEMORY_DATE }}-${{ github.run_id }}',
      '          restore-keys: |',
      '            memory-none-nopolicy-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-${{ env.CACHE_MEMORY_DATE }}-',
      '  save_cache:',
      '    steps:',
      '      - name: Save cache-memory file share data',
      '        with:',
      '          key: memory-none-nopolicy-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-${{ env.CACHE_MEMORY_DATE }}-${{ github.run_id }}',
      '      - name: Setup cache-memory git repository',
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/setup_cache_memory_git.sh"',
      '      - name: Commit cache-memory changes',
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/commit_cache_memory_git.sh"',
      '',
    ].join('\n');
    const path = `/tmp/workflows/${workflow}`;
    const first = applyGeneralWorkflowPatches(compiled, path);

    expect(first.content).not.toContain('CACHE_MEMORY_DATE');
    expect(first.content.includes('Sanitize diagnosis receipts before cache persistence')).toBe(diagnosis);
    expect(first.content).not.toContain('Compute cache-memory TTL date key');
    expect(first.content.match(/memory-none-nopolicy-\$\{\{ env\.GH_AW_WORKFLOW_ID_SANITIZED \}\}-\$\{\{ github\.run_id \}\}/g))
      .toHaveLength(workflow === 'auth-doctor-updater.lock.yml' ? 3 : 2);
    expect(first.content).toContain(
      'memory-none-nopolicy-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-\n'
    );
    expect(first.content).toContain('Content preview suppressed for security:');
    expect(first.content).not.toContain('head -5 "$f"');
    expect(applyGeneralWorkflowPatches(first.content, path).content).toBe(first.content);
  });

  it.each(workflows)('does not expose persistent cache-memory to %s as an explicit agent context directory', workflow => {
    const compiled = `${diagnosisImport}\nrun: copilot --add-dir /tmp/gh-aw/cache-memory/ --allow-all-paths`;
    const { content, log } = applyGeneralWorkflowPatches(
      compiled,
      `/tmp/workflows/${workflow}`,
    );
    expect(content).not.toContain('--add-dir /tmp/gh-aw/cache-memory/');
    expect(content).toContain('--allow-all-paths');
    expect(log).toContain('  Kept persistent cache-memory out of the diagnosis updater agent context');
  });
});

describe('applyGeneralWorkflowPatches Copilot CLI copy step gating', () => {
  it('skips the copy for a non-copilot compiled engine', () => {
    const { content, log } = applyGeneralWorkflowPatches(
      lockFileWithEngine('claude'),
      '/tmp/example.lock.yml'
    );

    expect(content).toContain(copilotCliDaemonCopyStepSentinel);
    expect(content).toContain(
      'echo "Skipping Copilot CLI binary copy for non-copilot engine: claude" >&2'
    );
    expect(content).not.toContain('command -v copilot');
    expect(log.some(entry => entry.includes("compiled engine 'claude'"))).toBe(true);
  });

  it('keeps fail-fast copy behaviour for the copilot engine', () => {
    const { content } = applyGeneralWorkflowPatches(
      lockFileWithEngine('copilot'),
      '/tmp/example.lock.yml'
    );

    expect(content).toContain('COPILOT_SRC="$(command -v copilot 2>/dev/null || true)"');
    expect(content).toContain('exit 127');
    expect(content).toContain('cp "$COPILOT_SRC" "${RUNNER_TEMP}/gh-aw/bin/copilot"');
  });

  it('defaults to copilot when no engine id is present', () => {
    const { content } = applyGeneralWorkflowPatches(
      COMPILER_EMITTED_COPY_STEP,
      '/tmp/example.lock.yml'
    );

    expect(content).toContain('exit 127');
  });

  it('guards file identity in both agent and threat-detection copy steps', () => {
    const input =
      'env:\n  GH_AW_ENGINE_ID: "copilot"\njobs:\n' +
      '  agent:\n    steps:\n' + COMPILER_EMITTED_COPY_STEP +
      '  threat_detection:\n    steps:\n' + COMPILER_EMITTED_COPY_STEP;
    const { content } = applyGeneralWorkflowPatches(input, '/tmp/example.lock.yml');
    const guard = 'if [[ ! "$COPILOT_SRC" -ef "${RUNNER_TEMP}/gh-aw/bin/copilot" ]]; then';

    expect(content.split(guard)).toHaveLength(3);
    expect(content.split('chmod +x "${RUNNER_TEMP}/gh-aw/bin/copilot"')).toHaveLength(3);
    expect(applyGeneralWorkflowPatches(content, '/tmp/example.lock.yml').content).toBe(content);
  });

  it('upgrades previously engine-gated copy steps without nesting identity guards', () => {
    const legacy =
      '      - name: Copy Copilot CLI to daemon-visible path\n' +
      '        run: |\n' +
      `          ${copilotCliDaemonCopyStepSentinel} (copilot)\n` +
      '          mkdir -p "${RUNNER_TEMP}/gh-aw/bin"\n' +
      '          COPILOT_SRC="$(command -v copilot 2>/dev/null || true)"\n' +
      '          cp "$COPILOT_SRC" "${RUNNER_TEMP}/gh-aw/bin/copilot"\n' +
      '          chmod +x "${RUNNER_TEMP}/gh-aw/bin/copilot"\n';
    const { content } = applyGeneralWorkflowPatches(legacy, '/tmp/example.lock.yml');

    expect(content).toContain('if [[ ! "$COPILOT_SRC" -ef "${RUNNER_TEMP}/gh-aw/bin/copilot" ]]; then');
    expect(applyGeneralWorkflowPatches(content, '/tmp/example.lock.yml').content).toBe(content);
  });

  it('is idempotent across repeated postprocess runs', () => {
    const first = applyGeneralWorkflowPatches(lockFileWithEngine('claude'), '/tmp/example.lock.yml');
    const second = applyGeneralWorkflowPatches(first.content, '/tmp/example.lock.yml');
    expect(second.content).toBe(first.content);
  });
});

describe('applyGeneralWorkflowPatches AOAI smoke GitHub MCP catalog', () => {
  const compilerOutput =
    '          cp "${RUNNER_TEMP}/gh-aw/awf-config.json" /tmp/gh-aw/awf-config.json\n' +
    '          awf --config config.json --env-all --exclude-env ACTIONS_ID_TOKEN_REQUEST_TOKEN --exclude-env ACTIONS_ID_TOKEN_REQUEST_URL\n' +
    '              "github": {\n' +
    '                "env": {\n' +
    '                  "GITHUB_TOOLSETS": "pull_requests"\n' +
    '                }\n' +
    '              }\n';

  it.each(['apikey', 'entra'])('restricts the %s workflow server catalog', auth => {
    const workflowPath = `/tmp/workflows/smoke-copilot-byok-aoai-${auth}.lock.yml`;
    const { content, log } = applyGeneralWorkflowPatches(compilerOutput, workflowPath);

    expect(content).toContain('"GITHUB_TOOLS": "list_pull_requests"');
    expect(content).toContain('"GITHUB_TOOLSETS": "pull_requests"');
    expect(log).toContain('  Restricted the GitHub MCP catalog to list_pull_requests');
    expect(applyGeneralWorkflowPatches(content, workflowPath).content).toBe(content);
  });

  it('does not restrict other GitHub MCP workflows', () => {
    const { content } = applyGeneralWorkflowPatches(
      compilerOutput,
      '/tmp/workflows/smoke-copilot.lock.yml',
    );

    expect(content).not.toContain('"GITHUB_TOOLS": "list_pull_requests"');
  });
});

describe('applyGeneralWorkflowPatches Cloud Hypervisor writable metadata', () => {
  const compilerOutput =
    'jobs:\n' +
    '  agent:\n' +
    '    steps:\n' +
    '      - name: Prepare Cloud Hypervisor writable paths\n' +
    '        run: |\n' +
    '          mkdir -p "${GITHUB_WORKSPACE}/.awf-home" "/tmp/gh-aw/agent" "/tmp/gh-aw/aw_info.json" "/tmp/gh-aw/sandbox/agent/logs"\n';

  it('does not treat the existing aw_info.json metadata file as a directory', () => {
    const { content } = applyGeneralWorkflowPatches(
      compilerOutput,
      '/tmp/workflows/smoke-cloud-hypervisor.lock.yml',
    );

    expect(content).toContain(
      'mkdir -p "${GITHUB_WORKSPACE}/.awf-home" "/tmp/gh-aw/agent" "/tmp/gh-aw/sandbox/agent/logs"',
    );
    expect(content).not.toContain('"/tmp/gh-aw/aw_info.json"');
  });

  it('is idempotent', () => {
    const first = applyGeneralWorkflowPatches(
      compilerOutput,
      '/tmp/workflows/smoke-cloud-hypervisor.lock.yml',
    );
    const second = applyGeneralWorkflowPatches(
      first.content,
      '/tmp/workflows/smoke-cloud-hypervisor.lock.yml',
    );

    expect(second.content).toBe(first.content);
  });
});

describe('applyGeneralWorkflowPatches published AWF maintenance workflows', () => {
  const compilerOutput =
    'jobs:\n' +
    '  agent:\n' +
    '    steps:\n' +
    '      - name: Install AWF binary\n' +
    '        run: bash "${RUNNER_TEMP}/gh-aw/actions/install_awf_binary.sh" v0.28.2\n' +
    '      - name: Run agent\n' +
    '        run: awf --image-tag 0.28.2 --skip-pull -- command\n';

  it.each([
    'auth-doctor-updater.lock.yml',
    'runtime-enclave-doctor-updater.lock.yml',
    'network-doctor-updater.lock.yml',
    'ci-integration-doctor-updater.lock.yml',
    'doc-maintainer.lock.yml',
    'firewall-issue-dispatcher.lock.yml',
    'model-api-mapping-updater.lock.yml',
    'pr-sous-chef.lock.yml',
    'refactoring-scanner.lock.yml',
    'mount-docs-maintainer.lock.yml',
    'schema-sync.lock.yml',
    'self-hosted-runner-doctor-updater.lock.yml',
    'test-quality-improver.lock.yml',
    'update-release-notes.lock.yml',
    'daily-agent-runtime-triage.lock.yml',
    'weekly-package-boundaries.lock.yml',
  ])('preserves the published release for %s', workflowFile => {
    const workflowPath = `/tmp/workflows/${workflowFile}`;
    const { content, log } = applyGeneralWorkflowPatches(compilerOutput, workflowPath);

    expect(usesPublishedAwfRelease(workflowPath)).toBe(true);
    expect(content).toContain('install_awf_binary.sh" v0.28.2');
    expect(content).toContain('--image-tag 0.28.2 --skip-pull');
    expect(content).not.toContain('--build-local');
    expect(log).toContain('  Preserved published AWF binary and images for maintenance workflow');
  });

  it.each([
    'code-health-architecture',
    'code-health-contracts',
    'firewall-issue-dispatcher',
    'weekly-package-boundaries',
    'weekly-proxy-typecheck',
    'weekly-registry-refactorer',
    'weekly-utility-consolidator',
  ])('keeps the %s lock compatible with its compiler-pinned image manifest', workflow => {
    const lock = fs.readFileSync(
      path.join(__dirname, `../../.github/workflows/${workflow}.lock.yml`),
      'utf8',
    );

    if (workflow === 'firewall-issue-dispatcher') {
      // Without model routing, the compiler embeds the digests in container.imageTag.
      const imageTag = lock.match(/\\"imageTag\\":\\"([^\\"]+)/)?.[1];
      expect(imageTag).toMatch(/,agent=sha256:[a-f0-9]{64}\b/);
      expect(imageTag).toMatch(/,api-proxy=sha256:[a-f0-9]{64}\b/);
      expect(imageTag).toMatch(/,squid=sha256:[a-f0-9]{64}\b/);
    } else {
      expect(lock).toContain('\\"images\\":');
    }
    expect(lock).toContain('install_awf_binary.sh" v');
    expect(lock).not.toContain('--build-local');
    expect(lock).not.toContain('Install awf binary (local)');
    expect(applyGeneralWorkflowPatches(lock, `${workflow}.lock.yml`).content).toBe(lock);
  });

  it.each(['weekly-package-boundaries', 'weekly-proxy-typecheck'])('keeps the %s scan outside the agent and gates PR publication on a fresh snapshot', workflow => {
    const lock = fs.readFileSync(
      path.join(__dirname, `../../.github/workflows/${workflow}.lock.yml`),
      'utf8',
    );
    if (workflow === 'weekly-proxy-typecheck') {
      expect(lock).toContain("readOverlapCandidates('types')");
      expect(lock).not.toContain('CLI_PROXY_POLICY:');
    }
    const prefix = '# gh-aw-manifest: ';
    const manifest = JSON.parse(lock.split('\n').find(line => line.startsWith(prefix))!.slice(prefix.length));
    expect(manifest.mcp_servers).toContainEqual({
      name: 'github', tools: ['pull_request_read', 'search_pull_requests'],
      tools_source: 'allowed',
    });
    expect(lock).toContain('"GITHUB_TOOLSETS": "",\n                  "GITHUB_TOOLS": "pull_request_read,search_pull_requests"');
    const { jobs } = load(lock) as { jobs: Record<string, {
      needs: string | string[];
      if: string;
      permissions: Record<string, string>;
      steps: Array<{ name?: string; uses?: string; with?: { ref?: string }; run?: string }>;
    }> };
    const source = fs.readFileSync(
      path.join(__dirname, `../../.github/workflows/${workflow}.md`),
      'utf8',
    );
    if (workflow === 'weekly-proxy-typecheck') {
      expect(source).toContain('  pull-request: false');
      expect(source).toContain("exactly one file listed in that candidate's `files` array");
      expect(lock).toContain("core.setOutput('pr_digest', prs.openSnapshotDigest)");
      expect(lock).toContain('prs.openSnapshotDigest !== process.env.EXPECTED_PR_DIGEST');
    }
    expect(jobs.scan_open_issues.needs).toBe('activation');
    expect(jobs.agent.needs).toContain('scan_open_issues');
    expect(jobs.agent.if).toContain("needs.scan_open_issues.result == 'success'");
    const checkout = jobs.agent.steps.find(step => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with).toMatchObject({
      ref: '${{ needs.scan_open_issues.outputs.revision }}',
      'fetch-depth': 0,
      'persist-credentials': false,
    });
    expect(jobs.agent.steps.find(step => step.name === 'Rank structural candidates deterministically')?.run)
      .toContain('--boundary-context');
    expect(jobs.agent.steps.find(step => step.name === 'Provide sanitized issue overlap results')?.run)
      .toContain('$(git rev-parse HEAD)" != "$ISSUE_OVERLAP_REVISION"');
    expect(jobs.verify_issue_snapshot.needs).toEqual(expect.arrayContaining(['scan_open_issues', 'agent', 'detection']));
    expect(jobs.verify_issue_snapshot.if).toContain("needs.detection.outputs.detection_success == 'true'");
    expect(jobs.scan_open_issues.permissions).toEqual({ contents: 'read', issues: 'read', 'pull-requests': 'read' });
    expect(lock).toContain('scanPullRequests(github.graphql, github.rest.pulls.listFiles, context.repo, candidates)');
    expect(jobs.verify_issue_snapshot.permissions).toEqual({
      contents: 'read',
      issues: 'read',
      ...(workflow === 'weekly-proxy-typecheck' ? { 'pull-requests': 'read' } : {}),
    });
    expect(jobs.agent.steps.find(step => step.name === 'Provide sanitized issue overlap results')?.run)
      .toContain('/tmp/gh-aw/agent/package-pr-overlap.json');
    expect(jobs.safe_outputs.needs).toContain('verify_issue_snapshot');
    expect(jobs.safe_outputs.needs).toContain('scan_open_issues');
    const outputCheckout = jobs.safe_outputs.steps.find(step => step.uses?.startsWith('actions/checkout@'));
    expect(outputCheckout?.with?.ref).toBe('${{ needs.scan_open_issues.outputs.revision }}');
    expect(jobs.safe_outputs.if).toContain("!contains(needs.agent.outputs.output_types, 'create_pull_request') ||");
    expect(jobs.safe_outputs.if).toContain("needs.verify_issue_snapshot.result == 'success' &&");
    expect(jobs.safe_outputs.if).toContain("needs.verify_issue_snapshot.outputs.verified_attempt == format('{0}', github.run_attempt)");
    expect(lock).toContain('"min-integrity": "unapproved"');
    expect(manifest.threat_detection.mode).toBe('enabled');
    expect(lock).not.toContain('--build-local');
  });

  it('continues using local builds for validation workflows', () => {
    const { content } = applyGeneralWorkflowPatches(
      compilerOutput,
      '/tmp/workflows/smoke-copilot.lock.yml'
    );

    expect(content).toContain('Install awf binary (local)');
    expect(content).toContain('--build-local');
    expect(content).not.toContain('--image-tag 0.28.2 --skip-pull');
  });

  it('allows verified release artifacts with Cloud Hypervisor local builds', () => {
    const cloudHypervisorOutput =
      compilerOutput.replace(
        'awf --image-tag 0.28.2 --skip-pull -- command',
        'awf --cloud-hypervisor-supervisor "${GH_AW_CLOUD_HYPERVISOR_SUPERVISOR}" ' +
          '--cloud-hypervisor-preview --image-tag 0.28.2 --skip-pull -- command'
      ) +
      '        env:\n' +
      '          AWF_REFLECT_ENABLED: 1\n';

    const { content, log } = applyGeneralWorkflowPatches(
      cloudHypervisorOutput,
      '/tmp/workflows/smoke-cloud-hypervisor.lock.yml'
    );

    expect(content).toContain('--build-local');
    expect(content).toContain('--cloud-hypervisor-development-allow-unattested-artifacts');
    expect(content).toContain('AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS: "1"');
    expect(content).toContain('--cloud-hypervisor-supervisor-sha256');
    expect(log).toContain('  Enabled hashed development artifacts for Cloud Hypervisor local build');
  });
});

describe('applyGeneralWorkflowPatches Cloud Hypervisor bundle retries', () => {
  const compilerOutput =
    'jobs:\n' +
    '  agent:\n' +
    '    steps:\n' +
    '      - name: Download and verify cloud-hypervisor bundle\n' +
    '        id: cloud-hypervisor-bundle\n' +
    '        env:\n' +
    '          GH_AW_AWF_VERSION: v0.28.11\n' +
    '        run: bash "${RUNNER_TEMP}/gh-aw/actions/cloud_hypervisor_setup_bundle.sh"\n' +
    '      - name: Setup Node.js\n' +
    '        run: echo setup\n';

  it('wraps generated bundle setup with bounded retries', () => {
    const { content, log } = applyGeneralWorkflowPatches(
      compilerOutput,
      '/tmp/workflows/smoke-cloud-hypervisor.lock.yml'
    );

    expect(content).toContain('setup_status=0');
    expect(content).toContain('max_attempts=3');
    expect(content).toContain('for attempt in $(seq 1 "$max_attempts"); do');
    expect(content).toMatch(/\n\s+else\n\s+setup_status=\$\?/);
    expect(content).toContain('sleep $((attempt * 10))');
    expect(content).toContain('exit "$setup_status"');
    expect(content).not.toContain(
      'run: bash "${RUNNER_TEMP}/gh-aw/actions/cloud_hypervisor_setup_bundle.sh"'
    );
    expect(log).toContain(
      '  Wrapped 1 Cloud Hypervisor bundle setup step(s) with retries'
    );
  });

  it('is idempotent for an already wrapped bundle setup step', () => {
    const first = applyGeneralWorkflowPatches(
      compilerOutput,
      '/tmp/workflows/smoke-cloud-hypervisor.lock.yml'
    );
    const second = applyGeneralWorkflowPatches(
      first.content,
      '/tmp/workflows/smoke-cloud-hypervisor.lock.yml'
    );

    expect(second.content).toBe(first.content);
    expect(second.content.match(/setup_status=0/g)).toHaveLength(1);
  });

  it('leaves non-allowlisted workflow locks untouched', () => {
    const { content, log } = applyGeneralWorkflowPatches(
      compilerOutput,
      '/tmp/workflows/smoke-other.lock.yml'
    );

    expect(content).toBe(compilerOutput);
    expect(log).not.toContain(
      '  Wrapped 1 Cloud Hypervisor bundle setup step(s) with retries'
    );
  });
});

describe('applyGeneralWorkflowPatches shared enclave gateway policy', () => {
  it('keeps the immutable GitHub MCP image in runtime configuration', () => {
    const image = 'ghcr.io/github/github-mcp-server:v1.12.2';
    const digest = 'sha256:508a0857ec762b1ab1cece29193345b501fab1dd9d1228a7b617062954cecac6';
    const pinned = `${image}@${digest}`;
    const compiled = [
      `# gh-aw-manifest: ${JSON.stringify({
        version: 1,
        containers: [{ image, digest, pinned_image: image }],
      })}`,
      `download_docker_images.sh ${image}`,
      `"container": "${image}"`,
      '"awf-enclave": {\n                "type": "http",',
      '      - name: Execute GitHub Copilot CLI\n        env:\n          MCP_GATEWAY_API_KEY: ${{ steps.start-mcp-gateway.outputs.gateway-api-key }}\n        run: awf --exclude-env MCP_GATEWAY_AGENT_ID',
    ].join('\n');

    const workflowPath = '/tmp/workflows/smoke-enclave-issues-read.lock.yml';
    const { content } = applyGeneralWorkflowPatches(compiled, workflowPath);
    const manifest = JSON.parse(content.match(/^# gh-aw-manifest: (.+)$/m)![1]) as {
      containers: Array<{ image: string; digest: string; pinned_image: string }>;
    };

    expect(manifest.containers).toEqual([{ image, digest, pinned_image: pinned }]);
    expect(content).toContain(`download_docker_images.sh ${pinned}`);
    expect(content).toContain(`"container": "${pinned}"`);
    expect(applyGeneralWorkflowPatches(content, workflowPath).content).toBe(content);
  });

  it.each([
    'smoke-enclave-cloud-hypervisor.lock.yml',
  ])('restores the host-only rootfs exclusion in %s idempotently', filename => {
    const workflowPath = path.resolve(__dirname, '../../.github/workflows', filename);
    const exclusion = '--exclude-env AWF_CLOUD_HYPERVISOR_ENCLAVE_ROOTFS';
    const checkedIn = fs.readFileSync(workflowPath, 'utf-8');
    expect(checkedIn).toContain(exclusion);
    const compiled = checkedIn.replace(`${exclusion} `, '');
    expect(compiled).not.toContain(exclusion);

    const first = applyGeneralWorkflowPatches(compiled, workflowPath);
    const invocation = first.content.split('\n').find(line =>
      line.includes('awf --cloud-hypervisor-enclave-debug-public --config '));
    expect(invocation).toContain('--env-all');
    expect(invocation?.split(exclusion).length).toBe(2);
    expect(first.log).toContain('  Excluded host-only enclave rootfs from the primary agent');
    expect(applyGeneralWorkflowPatches(first.content, workflowPath).content).toBe(first.content);
    expect(applyGeneralWorkflowPatches(checkedIn, workflowPath).content).toBe(checkedIn);
  });

  it('normalizes the generated shared gateway handoff', () => {
    const compiled =
      '              "safeoutputs": {"type": "stdio"},\n' +
      '              "GITHUB_TOOLSETS": "context"\n' +
      '              "awf-enclave": {\n' +
      '                "type": "http",\n' +
      '              "github": {\n' +
      '              "type": "stdio",\n' +
      '              "agentPolicies": {"primary":{"servers":["github","safe-outputs"]}},\n' +
      '                  "min-integrity": "$GITHUB_MCP_GUARD_MIN_INTEGRITY",\n' +
      '                  "repos": "$GITHUB_MCP_GUARD_REPOS"\n' +
      '      - name: Execute GitHub Copilot CLI\n' +
      '        env:\n' +
      '          AWF_REFLECT_ENABLED: 1\n' +
      '        run: awf --exclude-env MCP_GATEWAY_AGENT_ID\n';

    const { content, log } = applyGeneralWorkflowPatches(
      compiled,
      '/tmp/workflows/smoke-enclave-issues-read.lock.yml'
    );

    expect(content).toContain('"safeoutputs": {"type": "stdio"}');
    expect(content).toContain('"servers":["github","safeoutputs"]');
    expect(content).toContain('"GITHUB_TOOLSETS": "context,issues"');
    expect(content).toContain('"min-integrity": "approved"');
    expect(content).toContain('"repos": ["github/gh-aw"]');
    expect(content).toContain(
      '"github": {\n              "required": false,\n              "type": "stdio"'
    );
    expect(content).toContain(
      'GH_TOKEN: ${{ secrets.GH_AW_GITHUB_MCP_SERVER_TOKEN || secrets.GH_AW_GITHUB_TOKEN || secrets.GITHUB_TOKEN }}'
    );
    expect(content).toContain('--exclude-env GH_TOKEN');
    expect(content).toContain('"awf-enclave": {\n                "required": false,');
    expect(content).not.toContain('"servers":["github","safe-outputs"]');
    expect(log).toContain('  Normalized shared-gateway policy, server IDs, and toolsets');
  });

  it('deduplicates compiler-provided gateway authentication', () => {
    const gatewayKey =
      '          MCP_GATEWAY_API_KEY: ${{ steps.start-mcp-gateway.outputs.gateway-api-key }}';
    const compiled = [
      '              "awf-enclave": {',
      '                "type": "http",',
      '      - name: Execute GitHub Copilot CLI',
      '        env:',
      gatewayKey,
      '          AWF_REFLECT_ENABLED: 1',
      gatewayKey,
      '          RUNNER_TEMP: ${{ runner.temp }}',
      '        run: awf --exclude-env MCP_GATEWAY_API_KEY --exclude-env MCP_GATEWAY_AGENT_ID',
      '      - name: Detect agent errors',
    ].join('\n');

    const { content, log } = applyGeneralWorkflowPatches(
      compiled,
      '/tmp/workflows/smoke-enclave-issues-read.lock.yml'
    );

    expect(content.split(gatewayKey).length - 1).toBe(1);
    expect(content).toContain(
      'run: awf --exclude-env GH_TOKEN --exclude-env MCP_GATEWAY_API_KEY --exclude-env MCP_GATEWAY_AGENT_ID'
    );
    expect(log).toContain(
      '  Removed duplicate gateway API key entries from enclave smoke agent environment'
    );
  });
});
