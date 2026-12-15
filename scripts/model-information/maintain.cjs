#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const copilotPricing = require('./copilot-pricing.cjs');
const codingTiers = require('./coding-tier-maintenance.cjs');
const nativeProtocols = require('./native-protocol-maintenance.cjs');
const nativeReasoning = require('./native-reasoning-maintenance.cjs');
const {
  root, reportFile, rawImport, metadataFile, snapshotFile,
  hash, json, read, git, hasGitObject, canonical, trustedRestoredPaths,
} = require('./maintain-shared.cjs');
const {
  captureSources, loadCaptures, indexCaptures, buildContext,
  importMetadata, inspectCatalogue, documentText, writeCapture,
} = require('./maintain-capture.cjs');
const {
  facts, differences, catalogueFacts, runtimeResolutionFacts,
  backendScopedFallbackFacts, importedMedianFacts,
} = require('./maintain-facts.cjs');
const {
  runtimeConsumerEffects, backendScopedFallbackEffects, importedMedianEffects, importedMedianInterpretation,
} = require('./maintain-effects.cjs');
const { buildReport, reviewReasons, projections, copilotPlan, allowed } = require('./maintain-report.cjs');

const maintenanceTitle = 'chore: refresh canonical model sources';

function refreshImport(cwd, directory) {
  const capture = loadCaptures(directory).find(item => item.id === 'openrouter-models');
  const bytes = fs.readFileSync(path.join(directory, 'openrouter-models.raw'));
  const { snapshot } = inspectCatalogue(bytes, capture);
  const current = read(path.join(cwd, snapshotFile));
  // Compare imported facts, not API ordering/descriptions, formatting or capture dates.
  if (json(facts(current.models)) === json(facts(snapshot.models)) &&
      json(catalogueFacts(fs.readFileSync(path.join(cwd, rawImport)))) === json(catalogueFacts(bytes)) &&
      json(runtimeResolutionFacts(fs.readFileSync(path.join(cwd, rawImport)))) ===
        json(runtimeResolutionFacts(bytes))) return false;
  fs.writeFileSync(path.join(cwd, rawImport), bytes);
  fs.writeFileSync(path.join(cwd, metadataFile), json(importMetadata(bytes, capture)));
  return true;
}

function proposeCopilotPricing(cwd, directory) {
  const captures = loadCaptures(directory);
  const plan = copilotPlan(cwd, directory, captures);
  const proposalPath = path.join(directory, 'proposal.json');
  const previous = fs.existsSync(proposalPath) ? read(proposalPath).changes : [];
  const changes = previous.filter(claim => !plan.updates.has(claim.file));
  for (const [file, document] of plan.updates) {
    const before = fs.readFileSync(path.join(cwd, file));
    const after = json(document);
    const prior = previous.find(claim => claim.file === file);
    if (prior && prior.afterSha256 !== hash(before)) {
      throw new Error(`${file}: existing proposal receipt does not match the current source`);
    }
    changes.push({
      file, generator: 'copilot-pricing-v1', beforeSha256: prior?.beforeSha256 || hash(before), afterSha256: hash(after),
      scope: 'GitHub Copilot / copilot-api published billing only; no CLI eligibility or native-provider inference',
      summary: file === copilotPricing.targetFile
        ? 'Reconcile only fulfilled Gemini Flash pricing correction; discard unverified staged successor'
        : 'Propose exact GA Copilot token tariffs from captured pricing rows and attached footnotes',
      evidence: [...(prior?.evidence || []).filter(item =>
        !plan.receipts.get(file).some(receipt => json(receipt) === json(item))), ...plan.receipts.get(file)],
      ...(prior ? { previousProposal: prior } : {}),
    });
    fs.writeFileSync(path.join(cwd, file), after);
  }
  if (plan.updates.size) writeCapture(directory, 'proposal.json', json({ changes }));
  writeCapture(directory, 'copilot-pricing-diagnostics.json', json({
    schemaVersion: 1, source: 'copilot-pricing', changedModels: plan.changedModels,
    diagnostics: plan.diagnostics,
  }));
  return { changedModels: plan.changedModels, diagnostics: plan.diagnostics };
}

function checkPendingTierFacts(cwd, base, reviewBase) {
  const mergeBase = git(cwd, 'merge-base', base, reviewBase).trim();
  if (![base, mergeBase].every(rev => hasGitObject(cwd, `${rev}:${codingTiers.file}`))) {
    throw new Error('The pending branch or its merge base predates the coding tier catalogue');
  }
  if (![base, mergeBase].every(rev => hasGitObject(cwd, `${rev}:${nativeProtocols.file}`))) {
    throw new Error('The pending branch or its merge base predates the native protocol catalogue');
  }
  const sourceAt = rev => JSON.parse(git(cwd, 'show', `${rev}:${codingTiers.file}`));
  const baseReport = hasGitObject(cwd, `${base}:${reportFile}`)
    ? JSON.parse(git(cwd, 'show', `${base}:${reportFile}`)) : {};
  codingTiers.pendingChanges(sourceAt(mergeBase), sourceAt(base), [], baseReport.pendingCodingTierFacts || []);
  const pendingNativeFiles = git(cwd, 'diff', '--name-only', mergeBase, base).trim().split('\n')
    .filter(file => canonical(file) && (
      file === nativeProtocols.file ||
      (hasGitObject(cwd, `${mergeBase}:${file}`) && Array.isArray(JSON.parse(git(cwd, 'show', `${mergeBase}:${file}`))?.models))
    )).sort();
  for (const file of pendingNativeFiles) {
    const beforeDoc = hasGitObject(cwd, `${mergeBase}:${file}`)
      ? JSON.parse(git(cwd, 'show', `${mergeBase}:${file}`)) : { models: [] };
    const afterDoc = hasGitObject(cwd, `${base}:${file}`)
      ? JSON.parse(git(cwd, 'show', `${base}:${file}`)) : { models: [] };
    nativeProtocols.pendingChanges(beforeDoc, afterDoc, [], baseReport.pendingNativeProtocolFacts || [], file);
  }
  if ([base, mergeBase].every(rev => hasGitObject(cwd, `${rev}:${nativeReasoning.file}`))) {
    const beforeMapping = JSON.parse(git(cwd, 'show', `${mergeBase}:${nativeReasoning.file}`));
    const afterMapping = JSON.parse(git(cwd, 'show', `${base}:${nativeReasoning.file}`));
    nativeReasoning.pendingChanges(beforeMapping, afterMapping, [], baseReport.pendingNativeReasoningFacts || []);
  }
}

function selectPullRequest(pulls) {
  if (pulls.length >= 1000) throw new Error('Incomplete PR coverage: selection reached the 1000-PR retrieval limit');
  const matches = pulls.filter(pr => pr.headRefName.startsWith('automation/model-source-maintenance-') &&
    !pr.isCrossRepository);
  if (matches.length > 1) throw new Error('Multiple maintenance PRs found; reconcile before updating');
  if (matches.some(pr => pr.title !== maintenanceTitle || pr.baseRefName !== 'main')) {
    throw new Error('Maintenance PR identity changed; preserve human edits and reconcile before updating');
  }
  return matches[0] || null;
}

function verifyCommittedTree(cwd) {
  const status = git(cwd, 'status', '--porcelain').trim().split('\n').filter(Boolean);
  if (!status.length) return;
  const reviewBase = process.env.TRUSTED_REVIEW_BASE;
  if (!reviewBase || !/^[0-9a-f]{40}$/.test(reviewBase)) {
    throw new Error('Final verification requires a clean committed tree');
  }
  const restored = trustedRestoredPaths(cwd, reviewBase, status.map(entry => entry.slice(3)));
  for (const entry of status) {
    const file = entry.slice(3);
    if (!restored.has(file)) {
      throw new Error('Final verification requires a clean committed tree');
    }
  }
}

async function main() {
  const [command, directory = '/tmp/gh-aw/model-maintenance', targetRoot = process.env.GITHUB_WORKSPACE || root] = process.argv.slice(2);
  if (command === 'capture') {
    const captures = await captureSources(directory);
    console.log(json(captures));
    if (captures.some(item => item.status !== 'ok')) throw new Error('Source retrieval failed; see captures.json for affected sources');
  } else if (command === 'index-captures') {
    indexCaptures(directory);
  } else if (command === 'build-context') {
    buildContext(directory, targetRoot);
  } else if (command === 'index-pending') {
    const gaps = codingTiers.coverage(targetRoot, directory, documentText);
    const cards = fs.readFileSync(0, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    console.log(json(codingTiers.pendingEvidence(directory, gaps, cards)));
  } else if (command === 'refresh-import') {
    console.log(refreshImport(targetRoot, directory) ? 'Import source changed; regenerate before review' : 'Import facts unchanged');
  } else if (command === 'refresh-copilot-pricing') {
    console.log(json(proposeCopilotPricing(targetRoot, directory)));
  } else if (command === 'report') {
    const report = buildReport(targetRoot, directory);
    if (report) fs.writeFileSync(path.join(targetRoot, reportFile), json(report));
    console.log(json({ codingTierGaps: report?.codingTierGaps ?? codingTiers.coverage(targetRoot, directory, documentText) }));
    console.log(report ? `Review required: ${reportFile}` : 'No material source changes');
  } else if (command === 'verify' || command === 'verify-committed') {
    const cwd = path.resolve(targetRoot);
    if (command === 'verify-committed') verifyCommittedTree(cwd);
    const report = buildReport(cwd, directory);
    if (report && json(read(path.join(cwd, reportFile))) !== json(report)) throw new Error('Missing or stale maintenance impact report');
    execFileSync(process.execPath, [
      path.join(root, 'scripts/model-information/compile.cjs'), '--maintenance-workspace', '--check',
    ], { cwd, stdio: 'inherit' });
  } else if (command === 'check-pending-tiers') {
    checkPendingTierFacts(root, directory, targetRoot);
  } else if (command === 'select-pr') {
    console.log(json(selectPullRequest(read(directory))));
  } else {
    throw new Error('Expected capture, index-captures, build-context, index-pending, refresh-import, refresh-copilot-pricing, report, verify, verify-committed, check-pending-tiers or select-pr');
  }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = {
  captureSources, loadCaptures, indexCaptures, buildContext, refreshImport, proposeCopilotPricing, buildReport, selectPullRequest, checkPendingTierFacts,
  refreshCopilotPricing: proposeCopilotPricing,
  facts, differences, reviewReasons, inspectCatalogue, documentText, hash, json, allowed, projections,
  catalogueFacts, runtimeResolutionFacts, runtimeConsumerEffects, verifyCommittedTree, maintenanceTitle,
  backendScopedFallbackFacts, backendScopedFallbackEffects, importedMedianFacts, importedMedianEffects,
  importedMedianInterpretation,
};
