import type { PatchContext, TransformResult } from './types';
import {
  updateCacheSetupScriptRegex, setupCacheMemoryStepRegex,
  stripExecBitsStepSentinel, cacheMemoryCommitStepRegex,
  scanInjectionStepSentinel, createCacheDirStepRegex,
  cacheDateStepSentinel, cacheMemoryKeyLineRegex,
  cacheRestoreKeyPrefixRegex, cacheDateRestoreKeySentinel,
} from './cache-memory-patterns';
import { buildStripExecBitsStep, buildScanInjectionStep, buildCacheDateStep } from '../workflow-step-builders';

const DEFAULT_INJECTION_PATTERN =
  "^(New instruction:|SYSTEM:|Ignore (all |previous |prior )instructions?:|<system>)";
// Match role tags anywhere after punctuation or whitespace, without regard to case.
const HARDENED_INJECTION_PATTERN =
  `(^|[[:space:][:punct:]])(system|assistant|developer|user)[[:space:]]*:|^(New instruction:|Ignore (all |previous |prior )instructions?:|<system>)`;

function buildHardenedScanInjectionStep(indent: string): string {
  const step = buildScanInjectionStep(indent);
  const defaultPattern = `INJECTION_PATTERN='${DEFAULT_INJECTION_PATTERN}'`;
  const grepCommand = 'grep -lZE "$INJECTION_PATTERN"';
  if (!step.includes(defaultPattern) || !step.includes(grepCommand)) {
    throw new Error('Could not harden the cache-memory instruction-injection scanner');
  }
  return step
    .replace(defaultPattern, `INJECTION_PATTERN='${HARDENED_INJECTION_PATTERN}'`)
    .replace(grepCommand, 'grep -liZE "$INJECTION_PATTERN"');
}

const diagnosisMaintenanceImport =
  /^[ \t]*\{\{#runtime-import \.github\/workflows\/shared\/diagnosis-maintenance\.md\}\}[ \t]*$/m;
const dateIndependentCacheWorkflowLockFiles = new Set([
  // The sampler expires each reviewed path after 14 or 30 days, not at midnight.
  'code-health-architecture.lock.yml',
  'code-health-contracts.lock.yml',
]);
const diagnosisReceiptSanitizerStepName = 'Sanitize diagnosis receipts before cache persistence';

function buildDiagnosisReceiptSanitizerStep(indent: string): string {
  return `${indent}- name: ${diagnosisReceiptSanitizerStepName}\n` +
    `${indent}  id: sanitize-diagnosis-receipts\n` +
    `${indent}  if: always()\n` +
    `${indent}  run: npx tsx scripts/diagnostics/intake.ts --sanitize-receipts /tmp/gh-aw/cache-memory/diagnosis\n`;
}

function persistDiagnosisCacheAfterFailure(content: string): string {
  const restore = /^([ \t]+)- name: (?:Cache|Restore) cache-memory file share data\n((?:\1[ \t]+[^\n]*\n)+)/m.exec(content);
  if (!restore) return content;
  const indent = restore[1];
  const action = /^[ \t]+uses: actions\/cache(?:\/restore)?@([^\n]+)/m.exec(restore[2]);
  const key = /^[ \t]+key: ([^\n]+)/m.exec(restore[2]);
  const cachePath = /^[ \t]+path: ([^\n]+)/m.exec(restore[2]);
  if (!action || !key || !cachePath) {
    throw new Error('Could not split diagnosis cache restore and failure-safe save');
  }
  content = content.replace(restore[0], restore[0].replace('uses: actions/cache@', 'uses: actions/cache/restore@'));
  if (!content.includes('- name: Save diagnosis cache after attempted reviews')) {
    const commit = content.match(cacheMemoryCommitStepRegex);
    if (!commit) throw new Error('Missing diagnosis cache commit before failure-safe save');
    const save = `${indent}- name: Save diagnosis cache after attempted reviews\n` +
      `${indent}  if: always() && steps.sanitize-diagnosis-receipts.outcome == 'success' && steps.scan-diagnosis-cache.outcome == 'success'\n` +
      `${indent}  uses: actions/cache/save@${action[1]}\n` +
      `${indent}  with:\n` +
      `${indent}    key: ${key[1]}\n` +
      `${indent}    path: ${cachePath[1]}\n`;
    content = content.replace(cacheMemoryCommitStepRegex, match => match + save);
  }
  return content;
}

function guardStepOnReceiptSanitization(content: string, stepName: string, required: boolean): string {
  const guard = "steps.sanitize-diagnosis-receipts.outcome == 'success'";
  const output: string[] = [];
  let stepLines: string[] | undefined;
  let stepIndent: string | undefined;
  let stepFound = false;
  const flushStep = (): void => {
    if (!stepLines) return;
    let conditionFound = false;
    const updatedStep = stepLines.map((line) => {
      if (!conditionFound && line.trimStart().startsWith('if: ')) {
        conditionFound = true;
        return line.includes(guard) ? line : `${line} && ${guard}`;
      }
      return line;
    });
    if (conditionFound) {
      output.push(...updatedStep);
    } else {
      const [header, ...rest] = updatedStep;
      const indent = header.slice(0, header.indexOf('-'));
      output.push(header, `${indent}  if: always() && ${guard}`, ...rest);
    }
    stepLines = undefined;
    stepIndent = undefined;
  };

  for (const line of content.split('\n')) {
    if (stepLines && stepIndent !== undefined && line.startsWith(`${stepIndent}- `)) {
      flushStep();
    }
    if (!stepLines && line.trim() === `- name: ${stepName}`) {
      stepLines = [line];
      stepIndent = line.slice(0, line.indexOf('-'));
      stepFound = true;
    } else if (stepLines) {
      stepLines.push(line);
    } else {
      output.push(line);
    }
  }
  flushStep();
  if (!stepFound && required) {
    throw new Error(`Could not find ${stepName} step to guard after receipt sanitization`);
  }
  return stepFound ? output.join('\n') : content;
}

function propagateCacheDateToSaveJob(content: string): { content: string; updated: boolean } {
  const saveJob = /^  update_cache_memory:[ \t]*$/m.exec(content);
  if (!saveJob) return { content, updated: false };
  const afterSaveJobHeader = saveJob.index + saveJob[0].length;
  const nextSaveJob = /^  [a-zA-Z0-9_-]+:[ \t]*$/m.exec(content.slice(afterSaveJobHeader));
  const saveJobEnd = nextSaveJob ? afterSaveJobHeader + nextSaveJob.index : content.length;
  let saveJobContent = content.slice(saveJob.index, saveJobEnd);
  if (!/^[ \t]+uses: actions\/cache\/save@/m.test(saveJobContent) || !saveJobContent.includes('cache-memory')) {
    return { content, updated: false };
  }

  const agentJob = /^  agent:[ \t]*$/m.exec(content);
  if (!agentJob) return { content, updated: false };
  const afterAgentJobHeader = agentJob.index + agentJob[0].length;
  const nextAgentJob = /^  [a-zA-Z0-9_-]+:[ \t]*$/m.exec(content.slice(afterAgentJobHeader));
  const agentJobEnd = nextAgentJob ? afterAgentJobHeader + nextAgentJob.index : content.length;
  const agentLines = content.slice(agentJob.index, agentJobEnd).split('\n');
  const dateStepIndex = agentLines.findIndex(line => line.includes(cacheDateStepSentinel));
  if (dateStepIndex < 0) return { content, updated: false };

  const exportStepName = '- name: Export cache-memory TTL date for save job';
  let updated = false;
  if (!agentLines.some(line => line.includes(exportStepName))) {
    const dateIndent = agentLines[dateStepIndex].slice(0, agentLines[dateStepIndex].indexOf('-'));
    let dateStepEnd = dateStepIndex + 1;
    while (dateStepEnd < agentLines.length && !agentLines[dateStepEnd].startsWith(`${dateIndent}- `)) {
      dateStepEnd++;
    }
    agentLines.splice(
      dateStepEnd,
      0,
      `${dateIndent}${exportStepName}`,
      `${dateIndent}  id: cache_memory_date`,
      `${dateIndent}  run: echo "date=$CACHE_MEMORY_DATE" >> "$GITHUB_OUTPUT"`
    );
    updated = true;
  }

  if (!agentLines.some(line => /^\s+cache_memory_date:\s*\$\{\{ steps\.cache_memory_date\.outputs\.date \}\}\s*$/.test(line))) {
    const outputsIndex = agentLines.findIndex(line => /^    outputs:[ \t]*$/.test(line));
    if (outputsIndex >= 0) {
      agentLines.splice(outputsIndex + 1, 0, '      cache_memory_date: ${{ steps.cache_memory_date.outputs.date }}');
    } else {
      agentLines.splice(
        1,
        0,
        '    outputs:',
        '      cache_memory_date: ${{ steps.cache_memory_date.outputs.date }}'
      );
    }
    updated = true;
  }

  content = content.slice(0, agentJob.index) + agentLines.join('\n') + content.slice(agentJobEnd);
  const updatedSaveJob = /^  update_cache_memory:[ \t]*$/m.exec(content)!;
  const updatedAfterHeader = updatedSaveJob.index + updatedSaveJob[0].length;
  const updatedNextJob = /^  [a-zA-Z0-9_-]+:[ \t]*$/m.exec(content.slice(updatedAfterHeader));
  const updatedSaveJobEnd = updatedNextJob ? updatedAfterHeader + updatedNextJob.index : content.length;
  saveJobContent = content.slice(updatedSaveJob.index, updatedSaveJobEnd);
  const propagatedSaveJob = saveJobContent.replace(
    /\$\{\{ env\.CACHE_MEMORY_DATE \}\}/g,
    '${{ needs.agent.outputs.cache_memory_date }}'
  );
  if (propagatedSaveJob !== saveJobContent) {
    content = content.slice(0, updatedSaveJob.index) + propagatedSaveJob + content.slice(updatedSaveJobEnd);
    updated = true;
  }
  return { content, updated };
}

export function restrictDiagnosisCacheContext(content: string): TransformResult {
  const messages: string[] = [];
  // Diagnosis-maintenance caches retain intake checkpoints and review receipts across daily runs.
  if (diagnosisMaintenanceImport.test(content)) {
    const rewritten = content.replace(/(^|\s)--add-dir(?:\s+|=)["']?\/tmp\/gh-aw\/cache-memory\/?["']?(?=\s|$)/g, '$1');
    if (rewritten !== content) {
      content = rewritten;
      messages.push('  Kept persistent cache-memory out of the diagnosis updater agent context');
    }

    const sdkArgsLine = /^([ \t]*GH_AW_COPILOT_SDK_SERVER_ARGS:\s*)'((?:[^']|'')*)'([ \t]*)$/m.exec(content);
    if (sdkArgsLine) {
      const args = JSON.parse(sdkArgsLine[2].replace(/''/g, "'")) as unknown;
      if (!Array.isArray(args) || !args.every(argument => typeof argument === 'string')) {
        throw new Error('Could not parse Copilot SDK server arguments for diagnosis cache isolation');
      }
      const filtered: string[] = [];
      const isCacheMemoryDirectory = (argument: string | undefined): boolean =>
        argument?.replace(/\/+$/, '') === '/tmp/gh-aw/cache-memory';
      for (let index = 0; index < args.length; index++) {
        const argument = args[index] as string;
        if (argument === '--add-dir' && isCacheMemoryDirectory(args[index + 1])) {
          index++;
        } else if (argument.startsWith('--add-dir=') &&
          isCacheMemoryDirectory(argument.slice('--add-dir='.length))) {
          continue;
        } else {
          filtered.push(argument);
        }
      }
      content = content.replace(
        sdkArgsLine[0],
        `${sdkArgsLine[1]}'${JSON.stringify(filtered).replace(/'/g, "''")}'${sdkArgsLine[3]}`
      );
      if (args.length !== filtered.length) {
        messages.push('  Kept persistent cache-memory out of the diagnosis updater agent context');
      }
    }
  }
  return { content, messages };
}

export function hardenCacheMemory(content: string, { workflowFile }: PatchContext): TransformResult {
  const messages: string[] = [];
  const isDiagnosisMaintenance = diagnosisMaintenanceImport.test(content);
  const updateCacheSetupMatches = content.match(updateCacheSetupScriptRegex);
  if (updateCacheSetupMatches) {
    content = content.replace(updateCacheSetupScriptRegex, '$2');
    messages.push(
      `  Removed ${updateCacheSetupMatches.length} unused Setup Scripts step(s) from update_cache_memory`
    );
  }
  if (!content.includes(stripExecBitsStepSentinel)) {
    const setupMatch = content.match(setupCacheMemoryStepRegex);
    if (setupMatch) {
      const indent = setupMatch[1];
      content = content.replace(
        setupCacheMemoryStepRegex,
        (m) => m + buildStripExecBitsStep(indent)
      );
      messages.push(`  Injected 'Strip execute bits' step after cache-memory setup`);
    }
  } else {
    messages.push(`  'Strip execute bits' step already present`);
  }

  // Upgrade old scanners as well as injecting missing quarantine-based scanners.
  const scanStepNewVersion = `INJECTION_PATTERN='${HARDENED_INJECTION_PATTERN}'`;
  if (!content.includes(scanInjectionStepSentinel)) {
    const commitMatch = content.match(cacheMemoryCommitStepRegex);
    if (commitMatch) {
      const indent = commitMatch[1];
      content = content.replace(
        cacheMemoryCommitStepRegex,
        (m) => buildHardenedScanInjectionStep(indent) + m
      );
      messages.push(`  Injected 'Scan cache-memory for instruction-injection' step before commit`);
    }
  } else if (!content.includes(scanStepNewVersion)) {
    const oldScanStepRegex =
      /^(\s+)- name: Scan cache-memory for instruction-injection content\n(?:\1\s[^\n]*\n)+/m;
    const oldMatch = content.match(oldScanStepRegex);
    if (oldMatch) {
      const indent = oldMatch[1];
      content = content.replace(oldScanStepRegex, buildHardenedScanInjectionStep(indent));
      messages.push(`  Updated 'Scan cache-memory for instruction-injection' step to new version`);
    }
  } else {
    messages.push(`  'Scan cache-memory for instruction-injection' step already present (new version)`);
  }

  if (isDiagnosisMaintenance) {
    if (!content.includes(diagnosisReceiptSanitizerStepName)) {
      const scanStep = content.match(/^([ \t]+)- name: Scan cache-memory for instruction-injection content\n/m);
      const commitStep = content.match(cacheMemoryCommitStepRegex);
      const anchor = scanStep ?? commitStep;
      if (!anchor && content.includes('Commit cache-memory changes')) {
        throw new Error('Could not find cache persistence anchor for diagnosis receipt sanitizer');
      }
      if (anchor) {
        content = content.replace(anchor[0], buildDiagnosisReceiptSanitizerStep(anchor[1]) + anchor[0]);
        messages.push(`  Injected diagnosis receipt sanitizer before cache persistence`);
      }
    }

    if (content.includes(diagnosisReceiptSanitizerStepName)) {
      if (workflowFile === 'auth-doctor-updater.lock.yml') {
        content = content.replace(
          /^([ \t]+)- name: Scan cache-memory for instruction-injection content\n(?!\1 {2}id: scan-diagnosis-cache\n)/m,
          '$1- name: Scan cache-memory for instruction-injection content\n$1  id: scan-diagnosis-cache\n',
        );
      }
      const beforeCommitGuard = content;
      content = guardStepOnReceiptSanitization(content, 'Commit cache-memory changes', true);
      if (content !== beforeCommitGuard) {
        messages.push(`  Guarded diagnosis cache persistence on receipt sanitization`);
      }

      const beforeArtifactGuard = content;
      content = guardStepOnReceiptSanitization(content, 'Upload cache-memory data as artifact', false);
      if (content !== beforeArtifactGuard) {
        messages.push(`  Guarded diagnosis cache artifact on receipt sanitization`);
      }
      if (workflowFile === 'auth-doctor-updater.lock.yml') {
        const beforeSave = content;
        content = persistDiagnosisCacheAfterFailure(content);
        if (content !== beforeSave) messages.push('  Added failure-safe sanitized diagnosis cache persistence');
      }
    }
  }

  if (isDiagnosisMaintenance || (workflowFile !== undefined && dateIndependentCacheWorkflowLockFiles.has(workflowFile))) {
    const before = content;
    content = content.replace(
      /^(\s+)-\x20name:\x20Compute\x20cache-memory\x20TTL\x20date\x20key\n\1\x20\x20run:\x20echo\x20"CACHE_MEMORY_DATE=[^\n]*\n/m,
      '',
    );
    content = content.replace(/\$\{\{ env\.CACHE_MEMORY_DATE \}\}-/g, '');
    if (content !== before) {
      messages.push('  Removed the date TTL from persistent workflow cache keys');
    }
  } else {
    if (!content.includes(cacheDateStepSentinel)) {
      const createCacheMatch = content.match(createCacheDirStepRegex);
      if (createCacheMatch) {
        content = content.replace(
          createCacheDirStepRegex,
          (_m, ind, createStep, cacheStep) =>
            ind + createStep + buildCacheDateStep(ind) + cacheStep
        );
        messages.push(`  Injected 'Compute cache-memory TTL date key' step before cache action`);
      }
    } else {
      messages.push(`  'Compute cache-memory TTL date key' step already present`);
    }
    // Repair partially updated keys independently.
    if (content.includes(cacheDateStepSentinel)) {
      const beforeKeyUpdate = content;
      content = content.replace(
        cacheMemoryKeyLineRegex,
        (_m, prefix) => `${prefix}\${{ env.CACHE_MEMORY_DATE }}-\${{ github.run_id }}`
      );
      const updatedCacheKey = content !== beforeKeyUpdate;
      const beforeRestoreKeysUpdate = content;
      content = content.replace(
        cacheRestoreKeyPrefixRegex,
        (_m, prefixWithWorkflowId, newline) =>
          `${prefixWithWorkflowId}\${{ env.CACHE_MEMORY_DATE }}-${newline}`
      );
      const updatedRestoreKeys = content !== beforeRestoreKeysUpdate;
      if (updatedCacheKey || updatedRestoreKeys) {
        if (updatedCacheKey && updatedRestoreKeys) {
          messages.push(`  Updated cache key and restore-keys to include CACHE_MEMORY_DATE for 1-day TTL`);
        } else if (updatedCacheKey) {
          messages.push(`  Updated cache key to include CACHE_MEMORY_DATE for 1-day TTL`);
        } else {
          messages.push(`  Updated restore-keys to include CACHE_MEMORY_DATE for 1-day TTL`);
        }
      } else {
        messages.push(`  Cache key/restore-keys already include CACHE_MEMORY_DATE`);
      }
    } else if (content.includes(cacheDateRestoreKeySentinel)) {
      messages.push(`  Cache key/restore-keys already include CACHE_MEMORY_DATE`);
    }
    const propagatedDate = propagateCacheDateToSaveJob(content);
    if (propagatedDate.updated) {
      content = propagatedDate.content;
      messages.push(`  Propagated the cache-memory TTL date to the cache save job`);
    }
  }
  return { content, messages };
}
