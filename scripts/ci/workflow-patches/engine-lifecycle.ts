import type { PatchContext, TransformResult } from './types';
import {
  copilotCliDaemonCopyStepRegex, copilotCliDaemonCopyStepSentinel,
  compiledEngineIdRegex, copilotModelOverrideRegex,
} from './engine-lifecycle-patterns';
import { buildCopilotCliDaemonCopyStep } from '../workflow-step-builders';

export function runCloudHypervisorSmokeChecks(
  content: string, { workflowFile }: PatchContext,
): TransformResult {
  if (workflowFile !== 'smoke-cloud-hypervisor.lock.yml' ||
      !content.includes('- name: Syntax-check Cloud Hypervisor smoke checks')) {
    return { content, messages: [] };
  }
  const source = /^[ \t]+run: ("bash -n <<'SMOKE_CHECKS'[^\n]*")$/m.exec(content);
  const stageStep: unknown = source && JSON.parse(source[1]);
  const checksBody = typeof stageStep === 'string'
    ? /^bash -n <<'SMOKE_CHECKS'\n([\s\S]+)\nSMOKE_CHECKS\n?$/.exec(stageStep)
    : null;
  if (!checksBody) throw new Error('Missing inline Cloud Hypervisor smoke checks');

  const marker = ' AWF_CLOUD_HYPERVISOR_SMOKE_CHECKS=1 /bin/bash -c ';
  // gh-aw normally runs post-steps after ingestion. Only host-rendered records
  // may reach either the artifact copy or the safe-output collector.
  const render = content.indexOf('\n        name: Render Cloud Hypervisor smoke outputs\n');
  const start = content.lastIndexOf('\n      - ', render);
  const end = content.indexOf('\n      - ', render);
  const copy = content.indexOf('\n      - name: Copy Safe Outputs\n');
  const ingest = content.indexOf('\n      - name: Ingest agent output\n');
  if (render < 0 || start < 0 || end < 0 || copy < 0 || ingest < copy) {
    throw new Error('Missing Cloud Hypervisor smoke output rendering or ingestion step');
  }
  if (render > copy) {
    content = content.slice(0, copy) + content.slice(start, end) +
      content.slice(copy, start) + content.slice(end);
  }
  if (content.includes(marker)) return { content, messages: [] };
  const launcher = /^([ \t]+)(-- \/bin\/bash -c '[^\n]*?)( "\$GH_AW_NODE_EXEC" "\$\{RUNNER_TEMP\}\/gh-aw\/actions\/copilot_harness\.cjs"[^\n]*)$/gm;
  if ([...content.matchAll(launcher)].length !== 1) {
    throw new Error('Expected one Cloud Hypervisor Copilot guest launcher for smoke checks');
  }
  const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
  // Keep the executable script in the compiled launcher, not a PR-writable staged file.
  const updated = content.replace(launcher, (_match, indent: string, prefix: string, command: string) => {
    const checks = `${marker}${quote(quote(checksBody[1])).slice(1, -1)} || exit $?;`;
    return indent + prefix + checks.split('\n').join(`\n${indent}`) + command;
  });
  return {
    content: updated,
    messages: updated === content ? [] : ['  Run smoke checks before Copilot inside the Cloud Hypervisor guest'],
  };
}

export function preserveCopilotReleaseCooldown(content: string): TransformResult {
  const updated = content.replace(
    /(install_copilot_cli\.sh"[^\n]*--cooldown-days )0\b/g,
    '$13',
  );
  return {
    content: updated,
    messages: updated === content
      ? []
      : ['  Preserved the reviewed Copilot CLI release cooldown'],
  };
}

export function retryCopilotInstall(content: string, { workflowFile }: PatchContext): TransformResult {
  const messages: string[] = [];
  if (
    workflowFile === 'copilot-token-optimizer.lock.yml' ||
    workflowFile === 'dependency-security-monitor.lock.yml'
  ) {
    const copilotInstallStep =
      /^([ \t]+)- name: Install GitHub Copilot CLI\n\1  run: (bash "\$\{RUNNER_TEMP\}\/gh-aw\/actions\/install_copilot_cli\.sh" [^\n]+)\n/m;
    if (copilotInstallStep.test(content)) {
      content = content.replace(
        copilotInstallStep,
        (_match, indent: string, command: string) =>
          `${indent}- name: Install GitHub Copilot CLI\n` +
          `${indent}  timeout-minutes: 7\n` +
          `${indent}  run: |\n` +
          `${indent}    for attempt in 1 2 3; do\n` +
          `${indent}      install_status=0\n` +
          `${indent}      timeout --kill-after=10s 90s ${command} || install_status=$?\n` +
          `${indent}      if [ "$install_status" -eq 0 ]; then\n` +
          `${indent}        exit 0\n` +
          `${indent}      fi\n` +
          `${indent}      # Retry curl download failures, never verification or installation errors.\n` +
          `${indent}      case "$install_status" in\n` +
          `${indent}        5|6|7|18|22|28|35|52|55|56) ;;\n` +
          `${indent}        *) exit "$install_status" ;;\n` +
          `${indent}      esac\n` +
          `${indent}      if [ "$attempt" -eq 3 ]; then\n` +
          `${indent}        exit "$install_status"\n` +
          `${indent}      fi\n` +
          `${indent}      echo "Copilot CLI download failed (exit $install_status); retrying after attempt $attempt" >&2\n` +
          `${indent}      sleep $((attempt * 30))\n` +
          `${indent}    done\n`,
      );
      messages.push(`  Added bounded Copilot CLI download retries for ${workflowFile}`);
    }
  }
  return { content, messages };
}

export function gateEngineLifecycle(content: string): TransformResult {
  const messages: string[] = [];
  // Codex ships a prebuilt binary; Claude needs its native-binary postinstall.
  content = content.replace(
    /^([ \t]*run: npm install )(?![^\n]*--ignore-scripts)([^\n]*@openai\/codex@[^\n]*)$/gm,
    '$1--ignore-scripts $2',
  );
  if (!content.includes(copilotCliDaemonCopyStepSentinel)) {
    copilotCliDaemonCopyStepRegex.lastIndex = 0;
    const copilotCliCopyMatches = content.match(copilotCliDaemonCopyStepRegex);
    if (copilotCliCopyMatches) {
      const engineId = content.match(compiledEngineIdRegex)?.[1] ?? 'copilot';
      content = content.replace(copilotCliDaemonCopyStepRegex, (_match, indent: string) =>
        buildCopilotCliDaemonCopyStep(indent, engineId)
      );
      messages.push(
        `  Gated ${copilotCliCopyMatches.length} 'Copy Copilot CLI to daemon-visible path' ` +
          `step(s) on compiled engine '${engineId}'`
      );
    }
  } else {
    content = content.replace(
      /^([ \t]+)cp "\$COPILOT_SRC" "\$\{RUNNER_TEMP\}\/gh-aw\/bin\/copilot"\n(?=\1chmod \+x "\$\{RUNNER_TEMP\}\/gh-aw\/bin\/copilot")/gm,
      '$1if [[ ! "$COPILOT_SRC" -ef "${RUNNER_TEMP}/gh-aw/bin/copilot" ]]; then\n' +
        '$1  cp "$COPILOT_SRC" "${RUNNER_TEMP}/gh-aw/bin/copilot"\n$1fi\n',
    );
    messages.push(`  'Copy Copilot CLI to daemon-visible path' step already engine-gated`);
  }
  return { content, messages };
}

export function configureCopilotToolsAndModel(content: string, { workflowPath }: PatchContext): TransformResult {
  const messages: string[] = [];
  // gh-aw emits the driver's full effort list but has no router effort frontmatter.
  if (/(?:^|[/\\])auth-doctor-updater\.lock\.yml$/.test(workflowPath)) {
    const efforts = String.raw`\"supportedEfforts\":[\"low\",\"medium\"],\"allowNoEffort\":false`;
    content = content.split('\n').map(line => {
      if (!line.includes("printf '%s\\n'") || !line.endsWith('/awf-config.json"') || line.includes(efforts)) {
        return line;
      }
      const updated = line.replace(/\\"supportedEfforts\\":\[[^\]]*\](?:,\\"allowNoEffort\\":(?:true|false))?/, efforts);
      if (updated === line) throw new Error('Missing Auth Doctor router effort list');
      messages.push('  Restricted Auth Doctor router efforts to low and medium');
      return updated;
    }).join('\n');
  }
  if (/(?:^|[/\\])(?:auth-doctor-updater|weekly-package-boundaries)\.lock\.yml$/.test(workflowPath) && content.includes('"GITHUB_TOOLSETS":')) {
    const manifestLine = content.split('\n').find(line => line.startsWith('# gh-aw-manifest: '));
    const manifest = manifestLine && JSON.parse(manifestLine.slice('# gh-aw-manifest: '.length));
    const tools: string[] | undefined = manifest?.mcp_servers?.find(
      (server: { name: string }) => server.name === 'github',
    )?.tools;
    if (!tools?.length || tools.some(tool => !/^[a-z_]+$/.test(tool))) {
      throw new Error('Missing explicit GitHub tool allowlist for restricted workflow');
    }
    const updated = content.replace(
      /^([ \t]+)"GITHUB_TOOLSETS": "[^"]*"(?:,\n\1"GITHUB_TOOLS": "[^"]*")?/gm,
      `$1"GITHUB_TOOLSETS": "",\n$1"GITHUB_TOOLS": "${tools.join(',')}"`,
    );
    if (updated === content && !content.includes(`"GITHUB_TOOLS": "${tools.join(',')}"`)) {
      throw new Error('Could not filter restricted workflow GitHub runtime tools');
    }
    if (updated !== content) messages.push('  Restricted workflow GitHub runtime catalog to allowed tools');
    content = updated;
  }
  const isCopilotSmoke = workflowPath.includes('smoke-copilot.lock.yml');
  if (isCopilotSmoke) {
    const excludedToolsFlag =
      '--excluded-tools=browser_close,browser_resize,browser_console_messages,' +
      'browser_handle_dialog,browser_evaluate,browser_file_upload,browser_fill_form,' +
      'browser_press_key,browser_type,browser_navigate,browser_navigate_back,' +
      'browser_network_requests,browser_run_code,browser_take_screenshot,' +
      'browser_snapshot,browser_click,browser_drag,browser_hover,' +
      'browser_select_option,browser_tabs,browser_wait_for';
    const existingExcludedRegex = / --excluded-tools=[^\s'"]*/g;
    const existingMatches = content.match(existingExcludedRegex);
    if (existingMatches) {
      content = content.replace(existingExcludedRegex, '');
      messages.push(`  Removed ${existingMatches.length} existing --excluded-tools flag(s)`);
    }
    const allowAllToolsCount = (content.match(/--allow-all-tools/g) || []).length;
    if (allowAllToolsCount > 0) {
      content = content.replace(
        /--allow-all-tools/g,
        `--allow-all-tools ${excludedToolsFlag}`
      );
      messages.push(`  Injected --excluded-tools (21 browser tools) in ${allowAllToolsCount} location(s)`);
    }
  }
  const isCopilotByokSmoke = /smoke-copilot-byok[^/]*\.lock\.yml$/.test(workflowPath);
  if (isCopilotByokSmoke) {
    const rewrittenContent = content.replace(
      copilotModelOverrideRegex,
      '$1${{ env.COPILOT_MODEL }}'
    );
    if (rewrittenContent !== content) {
      const rewrittenCount = (content.match(copilotModelOverrideRegex) || []).length;
      content = rewrittenContent;
      messages.push(
        `  Rewrote ${rewrittenCount} COPILOT_MODEL override(s) to env.COPILOT_MODEL for BYOK smoke`
      );
    }
  }
  return { content, messages };
}
