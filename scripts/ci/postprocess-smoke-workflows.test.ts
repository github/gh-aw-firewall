/**
 * Tests for postprocess-smoke-workflows.ts regex patterns.
 *
 * These tests verify that the install-step regex correctly handles both
 * quoted and unquoted paths, covering the fix for gh-aw compilers that
 * emit double-quoted ${RUNNER_TEMP}/... paths.
 *
 * Regex constants and step-builder functions are imported directly from the
 * modules that own them, eliminating the previous duplication.
 */

import * as path from 'path';
import * as fs from 'fs';
import { useTempDir } from '../../src/test-helpers/docker-test-fixtures.test-utils';
import { spawnSync } from 'child_process';
import * as yaml from 'js-yaml';
import {
  installStepRegex,
  duplicateSetupNodeRegex,
  setupCacheMemoryStepRegex,
  cacheMemoryCommitStepRegex,
  createCacheDirStepRegex,
  cacheMemoryKeyLineRegex,
  cacheRestoreKeyPrefixRegex,
  codexConfigTomlHeredocRegex,
  CODEX_PROXY_ENV_KEY_REGEX,
  SESSION_STATE_DIR,
  sessionStateDirInjectionRegex,
  sessionStateDirConfigInjectionRegex,
  legacyApiProxyLogsDirRegex,
  copilotCliDaemonCopyStepRegex,
  copilotCliDaemonCopyStepSentinel,
  copilotModelOverrideRegex,
  issueDuplicationConclusionConcurrencyRegex,
  issueDuplicationConclusionConcurrencySentinel,
  ripgrepInstallStepRegex,
  patchLocalBuildCloudHypervisorArtifacts,
  assertCloudHypervisorSmokePrimaryRuntime,
  removeCopilotGithubCliPermission,
} from './workflow-patch-patterns';
import { buildCopilotCliDaemonCopyStep } from './workflow-step-builders';
import { applyCodexWorkflowPatches } from './apply-codex-workflow-patches';
import { applyGeneralWorkflowPatches } from './apply-general-workflow-patches';

describe('runner doctor recovery roots', () => {
  it('removes broad generated roots while preserving specific recovery files', () => {
    const input =
      "          GH_AW_RECOVERY_ADDITIONAL_ROOTS: " +
      "'[\"/tmp/gh-aw/agent_output.json\",\"/tmp/gh-aw/proxy-logs/\",\"/tmp/gh-aw\"," +
      "\"/tmp/gh-aw/awf-config.json\"]'\n";
    const workflowPath = path.join(
      '.github/workflows',
      'self-hosted-runner-doctor-updater.lock.yml',
    );

    const output = applyGeneralWorkflowPatches(input, workflowPath).content;

    expect(output).toContain('/tmp/gh-aw/agent_output.json');
    expect(output).toContain('/tmp/gh-aw/awf-config.json');
    expect(output).not.toContain('"/tmp/gh-aw/proxy-logs/"');
    expect(output).not.toContain('"/tmp/gh-aw"');
    expect(applyGeneralWorkflowPatches(output, workflowPath).content).toBe(output);
  });
});

describe('assertCloudHypervisorSmokePrimaryRuntime', () => {
  it('preserves the explicit Cloud Hypervisor primary runtime', () => {
    const input =
      String.raw`awf --container-runtime cloud-hypervisor --config config.json ` +
      String.raw`"enclaves":[{"runtime":"cloud-hypervisor"}]`;

    expect(assertCloudHypervisorSmokePrimaryRuntime(input)).toBe(input);
  });

  it('rejects missing or non-Cloud-Hypervisor primary runtime selection', () => {
    expect(() => assertCloudHypervisorSmokePrimaryRuntime(
      String.raw`awf --container-runtime gvisor --config config.json`,
    )).toThrow('Cloud Hypervisor enclave smoke must select the Cloud Hypervisor primary runtime');
    expect(() => assertCloudHypervisorSmokePrimaryRuntime(
      String.raw`\"container\":{\"containerRuntime\":\"docker\"}`,
    )).toThrow('Cloud Hypervisor enclave smoke must select the Cloud Hypervisor primary runtime');
    expect(() => assertCloudHypervisorSmokePrimaryRuntime(
      String.raw`\"container\":{\"imageTag\":\"0.28.51\"}`,
    )).toThrow('Cloud Hypervisor enclave smoke must select the Cloud Hypervisor primary runtime');
    expect(() => assertCloudHypervisorSmokePrimaryRuntime(
      String.raw`awf --container-runtime docker --config config.json`,
    )).toThrow('Cloud Hypervisor enclave smoke must select the Cloud Hypervisor primary runtime');
  });
});

describe('removeCopilotGithubCliPermission', () => {
  it('removes the broad GitHub CLI route but preserves the explicit MCP tool', () => {
    const input = String.raw`--allow-tool '\''github(list_pull_requests)'\'' --allow-tool '\''shell(github:*)'\'' --allow-tool '\''shell(cat)'\''`;
    const result = removeCopilotGithubCliPermission(input);

    expect(result).toBe(
      String.raw`--allow-tool '\''github(list_pull_requests)'\'' --allow-tool '\''shell(cat)'\''`,
    );
    expect(removeCopilotGithubCliPermission(result)).toBe(result);
  });
});

describe('installStepRegex', () => {
  it('should match unquoted /opt/gh-aw path', () => {
    const input =
      '      - name: Install awf binary\n' +
      '        run: bash /opt/gh-aw/actions/install_awf_binary.sh v0.25.17\n';
    expect(installStepRegex.test(input)).toBe(true);
  });

  it('should match unquoted ${RUNNER_TEMP}/gh-aw path', () => {
    const input =
      '      - name: Install awf binary\n' +
      '        run: bash ${RUNNER_TEMP}/gh-aw/actions/install_awf_binary.sh v0.25.17\n';
    expect(installStepRegex.test(input)).toBe(true);
  });

  it('should match double-quoted ${RUNNER_TEMP}/gh-aw path', () => {
    const input =
      '      - name: Install awf binary\n' +
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/install_awf_binary.sh" v0.25.17\n';
    expect(installStepRegex.test(input)).toBe(true);
  });

  it('should match double-quoted /opt/gh-aw path', () => {
    const input =
      '      - name: Install awf binary\n' +
      '        run: bash "/opt/gh-aw/actions/install_awf_binary.sh" v0.25.17\n';
    expect(installStepRegex.test(input)).toBe(true);
  });

  it('should match case-insensitive AWF in step name', () => {
    const input =
      '      - name: Install AWF binary\n' +
      '        run: bash /opt/gh-aw/actions/install_awf_binary.sh v0.25.17\n';
    expect(installStepRegex.test(input)).toBe(true);
  });

  it('should match version followed by trailing --rootless flag (gh-aw v0.82+)', () => {
    const input =
      '      - name: Install AWF binary\n' +
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/install_awf_binary.sh" v0.27.16 --rootless\n';
    expect(installStepRegex.test(input)).toBe(true);
  });

  it('should match a generated environment block before the install command', () => {
    const input =
      '      - name: Install AWF binary\n' +
      '        env:\n' +
      '          GH_TOKEN: ${{ github.token }}\n' +
      '          GH_HOST: github.com\n' +
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/install_awf_binary.sh" v0.29.7 --rootless\n';
    expect(installStepRegex.test(input)).toBe(true);
  });

  it('should not match step with wrong name', () => {
    const input =
      '      - name: Install something else\n' +
      '        run: bash /opt/gh-aw/actions/install_awf_binary.sh v0.25.17\n';
    expect(installStepRegex.test(input)).toBe(false);
  });

  it('should capture indentation for replacement', () => {
    const input =
      '          - name: Install awf binary\n' +
      '            run: bash "${RUNNER_TEMP}/gh-aw/actions/install_awf_binary.sh" v0.25.17\n';
    const match = input.match(installStepRegex);
    expect(match).not.toBeNull();
    expect(match![1]).toBe('          ');
  });
});

describe('ripgrepInstallStepRegex', () => {
  it('matches the generated installer before a timeout is added', () => {
    const input =
      '      - name: Install ripgrep\n' +
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/install_ripgrep.sh"\n';

    expect(ripgrepInstallStepRegex.test(input)).toBe(true);
    ripgrepInstallStepRegex.lastIndex = 0;
  });

  describe('patchLocalBuildCloudHypervisorArtifacts', () => {
    it.each(['1', '"1"'])('enables the development bypass when AWF_REFLECT_ENABLED is %s', reflectValue => {
      const input =
        '        env:\n' +
        `          AWF_REFLECT_ENABLED: ${reflectValue}\n` +
        '          sudo awf --cloud-hypervisor-supervisor "${GH_AW_CLOUD_HYPERVISOR_SUPERVISOR}" ' +
        '--cloud-hypervisor-artifact-manifest "$MANIFEST" --cloud-hypervisor-preview --build-local\n';

      const output = patchLocalBuildCloudHypervisorArtifacts(input);

      expect(output).toContain('--cloud-hypervisor-artifact-manifest "$MANIFEST"');
      expect(output).toContain('--cloud-hypervisor-mount-policy workspace-and-tool-cache');
      expect(output).toContain('AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS: "1"');
      expect(output).toContain('--cloud-hypervisor-development-allow-unattested-artifacts');
      for (const artifact of ['binary', 'virtiofsd', 'kernel', 'rootfs', 'supervisor']) {
        expect(output).toContain(`--cloud-hypervisor-${artifact}-sha256`);
      }
      for (const manifestKey of ['cloudHypervisor', 'virtiofsd', 'kernel', 'rootfs', 'supervisor']) {
        expect(output).toContain(`.artifacts.${manifestKey}.sha256`);
      }
    });

    it('is idempotent when the local-build workflow is already patched', () => {
      const input =
        '        env:\n' +
        '          AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS: "1"\n' +
        '          AWF_REFLECT_ENABLED: 1\n' +
        'sudo awf --cloud-hypervisor-supervisor "${GH_AW_CLOUD_HYPERVISOR_SUPERVISOR}" ' +
        '--cloud-hypervisor-binary-sha256 "$DIGEST" --cloud-hypervisor-preview ' +
        '--cloud-hypervisor-development-allow-unattested-artifacts ' +
        '--cloud-hypervisor-mount-policy workspace-and-tool-cache --build-local\n';

      expect(patchLocalBuildCloudHypervisorArtifacts(input)).toBe(input);
    });
  });

  it('matches an installer that already has a step timeout', () => {
    const input =
      '      - name: Install ripgrep\n' +
      '        timeout-minutes: 5\n' +
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/install_ripgrep.sh"\n';

    expect(ripgrepInstallStepRegex.test(input)).toBe(true);
    ripgrepInstallStepRegex.lastIndex = 0;
  });

  it('matches the fully bounded installer for idempotent replacement', () => {
    const input =
      '      - name: Install ripgrep\n' +
      '        timeout-minutes: 5\n' +
      '        run: timeout --foreground --kill-after=10s 4m bash "${RUNNER_TEMP}/gh-aw/actions/install_ripgrep.sh"\n';

    expect(ripgrepInstallStepRegex.test(input)).toBe(true);
    ripgrepInstallStepRegex.lastIndex = 0;
  });
});

// ── Duplicate Setup Node.js collapse regex test ───────────────────────────
// The backreference guarantees only byte-identical consecutive blocks collapse.

describe('duplicateSetupNodeRegex', () => {
  const block = [
    "      - name: Setup Node.js",
    "        uses: actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e # v6.4.0",
    "        with:",
    "          node-version: '24'",
    "          package-manager-cache: false",
    "",
  ].join("\n");

  it('collapses two consecutive identical Setup Node.js blocks into one', () => {
    const input = block + block + "      - name: Install awf dependencies\n";
    const output = input.replace(duplicateSetupNodeRegex, '$1');
    expect(output).toBe(block + "      - name: Install awf dependencies\n");
  });

  it('does not collapse a single Setup Node.js block', () => {
    const input = block + "      - name: Install awf dependencies\n";
    expect(duplicateSetupNodeRegex.test(input)).toBe(false);
  });

  it('does not collapse consecutive Setup Node.js blocks that differ', () => {
    const differing = block.replace("node-version: '24'", "node-version: '20'");
    const input = block + differing + "      - name: Install awf dependencies\n";
    expect(duplicateSetupNodeRegex.test(input)).toBe(false);
  });
});

describe('setupCacheMemoryStepRegex', () => {
  const SETUP_STEP =
    '      - name: Setup cache-memory git repository\n' +
    '        env:\n' +
    '          GH_AW_CACHE_DIR: /tmp/gh-aw/cache-memory\n' +
    '          GH_AW_MIN_INTEGRITY: none\n' +
    '        run: bash "${RUNNER_TEMP}/gh-aw/actions/setup_cache_memory_git.sh"\n';

  it('should match setup-cache-memory step with standard indentation', () => {
    expect(setupCacheMemoryStepRegex.test(SETUP_STEP)).toBe(true);
  });

  it('should capture indentation', () => {
    const match = SETUP_STEP.match(setupCacheMemoryStepRegex);
    expect(match).not.toBeNull();
    expect(match![1]).toBe('      ');
  });

  it('should not match a step with a different name', () => {
    const input =
      '      - name: Run cache-memory git\n' +
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/setup_cache_memory_git.sh"\n';
    expect(setupCacheMemoryStepRegex.test(input)).toBe(false);
  });
});

describe('cacheMemoryCommitStepRegex', () => {
  const COMMIT_STEP =
    '      - name: Commit cache-memory changes\n' +
    '        if: always()\n' +
    '        env:\n' +
    '          GH_AW_CACHE_DIR: /tmp/gh-aw/cache-memory\n' +
    '        run: bash "${RUNNER_TEMP}/gh-aw/actions/commit_cache_memory_git.sh"\n';

  it('should match commit-cache-memory step', () => {
    expect(cacheMemoryCommitStepRegex.test(COMMIT_STEP)).toBe(true);
  });

  it('should capture indentation', () => {
    const match = COMMIT_STEP.match(cacheMemoryCommitStepRegex);
    expect(match).not.toBeNull();
    expect(match![1]).toBe('      ');
  });
});

describe('createCacheDirStepRegex', () => {
  it('should match create dir + Cache cache-memory step pair', () => {
    const input =
      '      - name: Create cache-memory directory\n' +
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/create_cache_memory_dir.sh"\n' +
      '      - name: Cache cache-memory file share data\n';
    expect(createCacheDirStepRegex.test(input)).toBe(true);
  });

  it('should match create dir + Restore cache-memory step pair (split cache)', () => {
    const input =
      '      - name: Create cache-memory directory\n' +
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/create_cache_memory_dir.sh"\n' +
      '      - name: Restore cache-memory file share data\n';
    expect(createCacheDirStepRegex.test(input)).toBe(true);
  });

  it('should capture all three groups', () => {
    const input =
      '      - name: Create cache-memory directory\n' +
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/create_cache_memory_dir.sh"\n' +
      '      - name: Cache cache-memory file share data\n';
    const match = input.match(createCacheDirStepRegex);
    expect(match).not.toBeNull();
    expect(match![1]).toBe('      '); // indent
    expect(match![2]).toContain('Create cache-memory directory');
    expect(match![3]).toContain('Cache cache-memory file share data');
  });
});

describe('cacheMemoryKeyLineRegex', () => {
  it('should match key with GH_AW_WORKFLOW_ID_SANITIZED', () => {
    const input =
      'key: memory-none-nopolicy-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-${{ github.run_id }}\n';
    cacheMemoryKeyLineRegex.lastIndex = 0;
    const result = input.replace(
      cacheMemoryKeyLineRegex,
      (_m, prefix) => `${prefix}\${{ env.CACHE_MEMORY_DATE }}-\${{ github.run_id }}`
    );
    expect(result).toContain('CACHE_MEMORY_DATE');
    expect(result).toContain('github.run_id');
  });

  it('should match key with hardcoded workflow id', () => {
    const input =
      'key: memory-none-nopolicy-issue-duplication-detector-${{ github.run_id }}\n';
    cacheMemoryKeyLineRegex.lastIndex = 0;
    const result = input.replace(
      cacheMemoryKeyLineRegex,
      (_m, prefix) => `${prefix}\${{ env.CACHE_MEMORY_DATE }}-\${{ github.run_id }}`
    );
    expect(result).toContain('CACHE_MEMORY_DATE');
    expect(result).toContain('github.run_id');
  });

  it('should not match a key already containing CACHE_MEMORY_DATE', () => {
    const input =
      'key: memory-none-nopolicy-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-${{ env.CACHE_MEMORY_DATE }}-${{ github.run_id }}\n';
    // The regex matches only ${{ github.run_id }} without CACHE_MEMORY_DATE prefix
    cacheMemoryKeyLineRegex.lastIndex = 0;
    const match = input.match(cacheMemoryKeyLineRegex);
    // The prefix captured should include CACHE_MEMORY_DATE already
    expect(match).toBeNull(); // no match since run_id is not directly after workflow_id-
  });
});

describe('cacheRestoreKeyPrefixRegex', () => {
  it('should match restore-keys prefix with GH_AW_WORKFLOW_ID_SANITIZED', () => {
    const input =
      '            memory-none-nopolicy-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-\n';
    cacheRestoreKeyPrefixRegex.lastIndex = 0;
    const result = input.replace(
      cacheRestoreKeyPrefixRegex,
      (_m, prefixWithWorkflowId, newline) =>
        `${prefixWithWorkflowId}\${{ env.CACHE_MEMORY_DATE }}-${newline}`
    );
    expect(result).toContain('CACHE_MEMORY_DATE');
    expect(result).toMatch(/GH_AW_WORKFLOW_ID_SANITIZED.*CACHE_MEMORY_DATE/);
  });

  it('should match restore-keys prefix with hardcoded workflow id', () => {
    const input = '            memory-none-nopolicy-issue-duplication-detector-\n';
    cacheRestoreKeyPrefixRegex.lastIndex = 0;
    const result = input.replace(
      cacheRestoreKeyPrefixRegex,
      (_m, prefixWithWorkflowId, newline) =>
        `${prefixWithWorkflowId}\${{ env.CACHE_MEMORY_DATE }}-${newline}`
    );
    expect(result).toContain('CACHE_MEMORY_DATE');
    expect(result).toContain('issue-duplication-detector');
  });

  it('should be idempotent — already-transformed restore-keys are not double-transformed', () => {
    // Simulate an already-transformed restore-keys line (contains CACHE_MEMORY_DATE)
    // Using the cacheDateRestoreKeySentinel guard ('env.CACHE_MEMORY_DATE }}')
    // means the transform is never applied a second time in practice.
    // This test verifies the sentinel check by ensuring the already-updated
    // line does NOT match the restore key prefix regex (because the sentinel
    // is present and the regex would match a different segment).
    const alreadyTransformed =
      '            memory-none-nopolicy-${{ env.GH_AW_WORKFLOW_ID_SANITIZED }}-${{ env.CACHE_MEMORY_DATE }}-\n';
    // The regex should NOT match the already-transformed line because the
    // workflow-ID part is followed by CACHE_MEMORY_DATE, not a newline.
    cacheRestoreKeyPrefixRegex.lastIndex = 0;
    expect(cacheRestoreKeyPrefixRegex.test(alreadyTransformed)).toBe(false);
    // Reset lastIndex since cacheRestoreKeyPrefixRegex has the 'g' flag
    cacheRestoreKeyPrefixRegex.lastIndex = 0;
  });
});

// ── Codex openai-proxy provider injection tests ──────────────────────────────

describe('codexConfigTomlHeredocRegex + CODEX_PROXY_ENV_KEY_REGEX', () => {
  it('injects openai-proxy provider without env_key', () => {
    const input =
      '          cat > "/tmp/gh-aw/mcp-config/config.toml" << GH_AW_CODEX_SHELL_POLICY_hash_EOF\n' +
      '          [shell_environment_policy]\n' +
      '          inherit = "core"\n';
    const match = input.match(codexConfigTomlHeredocRegex);
    expect(match).not.toBeNull();
    const indent = match![1];
    const modelProvidersBlock =
      `${indent}model_provider = "openai-proxy"\n` +
      `${indent}\n` +
      `${indent}[model_providers.openai-proxy]\n` +
      `${indent}name = "OpenAI AWF proxy"\n` +
      `${indent}base_url = "http://172.30.0.30:10000"\n` +
      `${indent}supports_websockets = false\n` +
      `${indent}\n`;
    const result = input.replace(codexConfigTomlHeredocRegex, `$1$2${modelProvidersBlock}$3`);
    expect(result).toContain('[model_providers.openai-proxy]');
    expect(result).not.toContain('env_key = "OPENAI_API_KEY"');
  });

  it('removes legacy env_key from openai-proxy provider blocks', () => {
    const input =
      '          [model_providers.openai-proxy]\n' +
      '          name = "OpenAI AWF proxy"\n' +
      '          base_url = "http://172.30.0.30:10000"\n' +
      '          env_key = "OPENAI_API_KEY"\n' +
      '          supports_websockets = false\n' +
      '          [shell_environment_policy]\n';
    const result = input.replace(CODEX_PROXY_ENV_KEY_REGEX, '$1');
    expect(result).not.toContain('env_key = "OPENAI_API_KEY"');
    expect(result).toContain('supports_websockets = false');
  });

  it('removes the v0.91.6 JSON env_key from only the openai-proxy provider', () => {
    const input =
      "          GH_AW_CODEX_CONFIG_JSON: '" +
      '{"model_providers":{"openai-proxy":{"base_url":"http://172.30.0.30:10000",' +
      '"env_key":"CODEX_API_KEY","supports_websockets":false},' +
      '"other":{"env_key":"OTHER_API_KEY"}}}' +
      "'\n";

    const result = applyCodexWorkflowPatches(input).content;

    expect(result).not.toContain('"env_key":"CODEX_API_KEY"');
    expect(result).toContain('"env_key":"OTHER_API_KEY"');
  });
});

// ── Session state directory injection tests ─────────────────────────────────

describe('sessionStateDirInjectionRegex', () => {
  beforeEach(() => {
    sessionStateDirInjectionRegex.lastIndex = 0;
  });

  it('should match --audit-dir without --session-state-dir', () => {
    const input =
      '          sudo -E awf --audit-dir /tmp/gh-aw/sandbox/firewall/audit --enable-host-access';
    expect(sessionStateDirInjectionRegex.test(input)).toBe(true);
  });

  it('should NOT match --audit-dir already followed by --session-state-dir (idempotent)', () => {
    sessionStateDirInjectionRegex.lastIndex = 0;
    const input =
      '          sudo -E awf --audit-dir /tmp/gh-aw/sandbox/firewall/audit' +
      ` --session-state-dir ${SESSION_STATE_DIR} --enable-host-access`;
    expect(sessionStateDirInjectionRegex.test(input)).toBe(false);
  });

  it('should inject --session-state-dir after --audit-dir', () => {
    sessionStateDirInjectionRegex.lastIndex = 0;
    const input =
      '          sudo -E awf --audit-dir /tmp/gh-aw/sandbox/firewall/audit --enable-host-access';
    const result = input.replace(
      sessionStateDirInjectionRegex,
      `--audit-dir /tmp/gh-aw/sandbox/firewall/audit --session-state-dir ${SESSION_STATE_DIR}`
    );
    expect(result).toContain(`--session-state-dir ${SESSION_STATE_DIR}`);
    expect(result).toContain('--enable-host-access');
  });

  it('should inject in all occurrences (global flag)', () => {
    sessionStateDirInjectionRegex.lastIndex = 0;
    const input =
      '          sudo -E awf --audit-dir /tmp/gh-aw/sandbox/firewall/audit --build-local\n' +
      '          sudo -E awf --audit-dir /tmp/gh-aw/sandbox/firewall/audit --build-local\n';
    const result = input.replace(
      sessionStateDirInjectionRegex,
      `--audit-dir /tmp/gh-aw/sandbox/firewall/audit --session-state-dir ${SESSION_STATE_DIR}`
    );
    const count = (result.match(/--session-state-dir/g) || []).length;
    expect(count).toBe(2);
  });
});

describe('sessionStateDirConfigInjectionRegex', () => {
  const awfConfigInvocation =
    '            awf --config "${RUNNER_TEMP}/gh-aw/awf-config.json" --container-workdir "${GITHUB_WORKSPACE}" --build-local';

  beforeEach(() => {
    sessionStateDirConfigInjectionRegex.lastIndex = 0;
  });

  it('should match the config-file based awf invocation', () => {
    expect(sessionStateDirConfigInjectionRegex.test(awfConfigInvocation)).toBe(true);
  });

  it('should NOT match when --session-state-dir is already injected (idempotent)', () => {
    const input = awfConfigInvocation.replace(
      'awf-config.json"',
      `awf-config.json" --session-state-dir ${SESSION_STATE_DIR}`
    );
    expect(sessionStateDirConfigInjectionRegex.test(input)).toBe(false);
  });

  it('should inject --session-state-dir without disturbing other flags', () => {
    const result = awfConfigInvocation.replace(
      sessionStateDirConfigInjectionRegex,
      (match) => `${match} --session-state-dir ${SESSION_STATE_DIR}`
    );
    expect(result).toContain(
      `awf --config "\${RUNNER_TEMP}/gh-aw/awf-config.json" --session-state-dir ${SESSION_STATE_DIR}`
    );
    expect(result).toContain('--container-workdir "${GITHUB_WORKSPACE}"');
    expect(result).toContain('--build-local');
  });

  it('should inject in all occurrences (global flag)', () => {
    const input = `${awfConfigInvocation}\n${awfConfigInvocation}\n`;
    const result = input.replace(
      sessionStateDirConfigInjectionRegex,
      (match) => `${match} --session-state-dir ${SESSION_STATE_DIR}`
    );
    expect((result.match(/--session-state-dir/g) || []).length).toBe(2);
  });
});

describe('legacyApiProxyLogsDirRegex', () => {
  beforeEach(() => {
    legacyApiProxyLogsDirRegex.lastIndex = 0;
  });

  it('should match legacy api-proxy log directory path', () => {
    const input = 'LOG_DIR="/tmp/gh-aw/sandbox/firewall/logs/api-proxy"';
    expect(legacyApiProxyLogsDirRegex.test(input)).toBe(true);
  });

  it('should replace legacy path with api-proxy-logs path', () => {
    const input = 'LOG_DIR="/tmp/gh-aw/sandbox/firewall/logs/api-proxy"';
    legacyApiProxyLogsDirRegex.lastIndex = 0;
    const result = input.replace(
      legacyApiProxyLogsDirRegex,
      '/tmp/gh-aw/sandbox/firewall/logs/api-proxy-logs'
    );
    expect(result).toContain('/tmp/gh-aw/sandbox/firewall/logs/api-proxy-logs');
  });

  it('should not match already-updated api-proxy-logs path', () => {
    const input = 'LOG_DIR="/tmp/gh-aw/sandbox/firewall/logs/api-proxy-logs"';
    expect(legacyApiProxyLogsDirRegex.test(input)).toBe(false);
  });
});

describe('copilotCliDaemonCopyStepRegex', () => {
  const ORIGINAL_STEP =
    '      - name: Copy Copilot CLI to daemon-visible path\n' +
    '        run: |\n' +
    '          mkdir -p "${RUNNER_TEMP}/gh-aw/bin"\n' +
    '          COPILOT_SRC="$(command -v copilot)"\n' +
    '          cp "$COPILOT_SRC" "${RUNNER_TEMP}/gh-aw/bin/copilot"\n' +
    '          chmod +x "${RUNNER_TEMP}/gh-aw/bin/copilot"\n';

  beforeEach(() => {
    copilotCliDaemonCopyStepRegex.lastIndex = 0;
  });

  it('should match the compiler-emitted arc-dind copy step', () => {
    expect(copilotCliDaemonCopyStepRegex.test(ORIGINAL_STEP)).toBe(true);
  });

  it('should capture indentation', () => {
    const match = copilotCliDaemonCopyStepRegex.exec(ORIGINAL_STEP);
    expect(match).not.toBeNull();
    expect(match![1]).toBe('      ');
  });

  it('should NOT match after replacement (sentinel check)', () => {
    const replaced = buildCopilotCliDaemonCopyStep('      ', 'claude');
    expect(replaced).toContain(copilotCliDaemonCopyStepSentinel);
    expect(copilotCliDaemonCopyStepRegex.test(replaced)).toBe(false);
  });
});

describe('buildCopilotCliDaemonCopyStep', () => {
  it('should skip the copy for non-copilot engines', () => {
    const result = buildCopilotCliDaemonCopyStep('      ', 'claude');
    expect(result).toContain(
      'echo "Skipping Copilot CLI binary copy for non-copilot engine: claude" >&2'
    );
    expect(result).not.toContain('command -v copilot');
  });

  it('should keep fail-fast copy behaviour for the copilot engine', () => {
    const result = buildCopilotCliDaemonCopyStep('      ', 'copilot');
    expect(result).toContain('COPILOT_SRC="$(command -v copilot 2>/dev/null || true)"');
    expect(result).toContain('exit 127');
    expect(result).toContain('cp "$COPILOT_SRC" "${RUNNER_TEMP}/gh-aw/bin/copilot"');
  });

  it('should use correct YAML indentation', () => {
    const result = buildCopilotCliDaemonCopyStep('      ', 'copilot');
    expect(result).toMatch(/^      - name: Copy Copilot CLI to daemon-visible path\n/);
    expect(result).toContain('        run: |\n');
  });

  describe('runtime behavior', () => {
    const { getDir } = useTempDir('copilot staging-', null);
    let tempDir: string;

    beforeEach(() => {
      tempDir = getDir();
    });

    function runCopy(sourceDir: string) {
      const [step] = yaml.load(buildCopilotCliDaemonCopyStep('', 'copilot')) as Array<{ run: string }>;
      return spawnSync('/bin/bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', step.run], {
        env: { RUNNER_TEMP: tempDir, PATH: `${sourceDir}:/usr/bin:/bin` },
        encoding: 'utf8',
        timeout: 5000,
      });
    }

    it.each([
      'identical path', 'hard link', 'source symlink', 'destination symlink',
      'missing destination', 'distinct destination',
    ])('stages successfully with a %s', kind => {
      const dest = path.join(tempDir, 'gh-aw/bin/copilot');
      const source = kind === 'identical path' ? dest : path.join(tempDir, 'bin/copilot');
      const contents = '#!/bin/bash\nexit 0\n';
      fs.mkdirSync(path.dirname(source), { recursive: true });
      fs.writeFileSync(source, contents, { mode: 0o755 });
      if (kind !== 'missing destination') {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
      }
      if (kind === 'hard link') fs.linkSync(source, dest);
      if (kind === 'source symlink') {
        fs.renameSync(source, dest);
        fs.symlinkSync(dest, source);
      }
      if (kind === 'destination symlink') fs.symlinkSync(source, dest);
      if (kind === 'distinct destination') fs.writeFileSync(dest, 'old binary', { mode: 0o644 });

      const result = runCopy(path.dirname(source));

      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(fs.readFileSync(dest, 'utf8')).toBe(contents);
      expect(fs.statSync(dest).mode & 0o111).toBe(0o111);
    });

    it.each(['missing', 'non-executable'])('fails fast for a %s Copilot CLI', kind => {
      const sourceDir = path.join(tempDir, 'bin');
      fs.mkdirSync(sourceDir);
      if (kind === 'non-executable') {
        fs.writeFileSync(path.join(sourceDir, 'copilot'), 'not executable', { mode: 0o644 });
      }

      const result = runCopy(sourceDir);

      expect(result.status).toBe(127);
      expect(result.stderr).toContain('GitHub Copilot CLI executable not found on PATH after installation');
      expect(fs.existsSync(path.join(tempDir, 'gh-aw/bin/copilot'))).toBe(false);
    });
  });
});

describe('copilotModelOverrideRegex', () => {  beforeEach(() => {
    copilotModelOverrideRegex.lastIndex = 0;
  });

  it('should replace empty fallback with workflow-level env.COPILOT_MODEL', () => {
    const input = "          COPILOT_MODEL: ${{ vars.GH_AW_MODEL_AGENT_COPILOT || '' }}\n";
    const result = input.replace(
      copilotModelOverrideRegex,
      '$1${{ env.COPILOT_MODEL }}'
    );
    expect(result).toBe(
      `          COPILOT_MODEL: \${{ env.COPILOT_MODEL }}\n`
    );
  });

  it('should replace hardcoded model fallback with workflow-level env.COPILOT_MODEL', () => {
    const input =
      "          COPILOT_MODEL: ${{ vars.GH_AW_MODEL_AGENT_COPILOT || 'claude-opus-4.8' }}\n";
    const result = input.replace(
      copilotModelOverrideRegex,
      '$1${{ env.COPILOT_MODEL }}'
    );
    expect(result).toBe(
      `          COPILOT_MODEL: \${{ env.COPILOT_MODEL }}\n`
    );
  });

  it('should replace fallback chain with vars.GH_AW_DEFAULT_MODEL_COPILOT link', () => {
    const input =
      "          COPILOT_MODEL: ${{ vars.GH_AW_MODEL_AGENT_COPILOT || vars.GH_AW_DEFAULT_MODEL_COPILOT || 'claude-sonnet-4.6' }}\n";
    const result = input.replace(
      copilotModelOverrideRegex,
      '$1${{ env.COPILOT_MODEL }}'
    );
    expect(result).toBe(
      `          COPILOT_MODEL: \${{ env.COPILOT_MODEL }}\n`
    );
  });

  it('should replace repo-level override fallback with workflow-level env.COPILOT_MODEL', () => {
    const input =
      "          COPILOT_MODEL: ${{ vars.GH_AW_MODEL_AGENT_COPILOT || env.COPILOT_MODEL }}\n";
    const result = input.replace(
      copilotModelOverrideRegex,
      '$1${{ env.COPILOT_MODEL }}'
    );
    expect(result).toBe(`          COPILOT_MODEL: \${{ env.COPILOT_MODEL }}\n`);
  });

  it('should be idempotent when already using workflow-level env.COPILOT_MODEL', () => {
    const input = "          COPILOT_MODEL: ${{ env.COPILOT_MODEL }}\n";
    const result = input.replace(
      copilotModelOverrideRegex,
      '$1${{ env.COPILOT_MODEL }}'
    );
    expect(result).toBe(input);
  });
});

// ── Issue duplication detector conclusion concurrency tests ───────────────────

describe('issueDuplicationConclusionConcurrencyRegex', () => {
  const ORIGINAL_CONCURRENCY =
    '    concurrency:\n' +
    '      group: "gh-aw-conclusion-issue-duplication-detector"\n' +
    '      cancel-in-progress: false\n';

  it('should match the compiler-generated shared conclusion concurrency group', () => {
    expect(issueDuplicationConclusionConcurrencyRegex.test(ORIGINAL_CONCURRENCY)).toBe(true);
  });

  it('should transform the group to include the issue number', () => {
    const result = ORIGINAL_CONCURRENCY.replace(
      issueDuplicationConclusionConcurrencyRegex,
      `$1-\${{ github.event.issue.number || github.run_id }}$2`
    );
    expect(result).toContain('${{ github.event.issue.number || github.run_id }}');
    expect(result).toContain('cancel-in-progress: false');
    expect(result).not.toContain(
      '"gh-aw-conclusion-issue-duplication-detector"\n'
    );
  });

  it('should NOT match already-per-issue group (idempotency via sentinel)', () => {
    const alreadyUpdated =
      '    concurrency:\n' +
      '      group: "gh-aw-conclusion-issue-duplication-detector-${{ github.event.issue.number || github.run_id }}"\n' +
      '      cancel-in-progress: false\n';
    // The sentinel string is present in the already-updated content, so the
    // postprocess script skips the transform. Additionally, the regex itself
    // does NOT match the updated form because the closing quote is no longer
    // immediately after "issue-duplication-detector" — both guards agree.
    expect(alreadyUpdated.includes(issueDuplicationConclusionConcurrencySentinel)).toBe(true);
    expect(issueDuplicationConclusionConcurrencyRegex.test(alreadyUpdated)).toBe(false);
  });

  it('should preserve cancel-in-progress: false in the output', () => {
    const result = ORIGINAL_CONCURRENCY.replace(
      issueDuplicationConclusionConcurrencyRegex,
      `$1-\${{ github.event.issue.number || github.run_id }}$2`
    );
    expect(result).toContain('cancel-in-progress: false');
  });

  it('should keep the workflow name prefix in the group', () => {
    const result = ORIGINAL_CONCURRENCY.replace(
      issueDuplicationConclusionConcurrencyRegex,
      `$1-\${{ github.event.issue.number || github.run_id }}$2`
    );
    expect(result).toContain('gh-aw-conclusion-issue-duplication-detector-');
  });
});
