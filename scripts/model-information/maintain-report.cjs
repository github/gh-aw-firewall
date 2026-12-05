'use strict';

const fs = require('node:fs');
const path = require('node:path');
const copilotPricing = require('./copilot-pricing.cjs');
const codingTiers = require('./coding-tier-maintenance.cjs');
const nativeProtocols = require('./native-protocol-maintenance.cjs');
const nativeReasoning = require('./native-reasoning-maintenance.cjs');
const {
  reportFile, rawImport, metadataFile, snapshotFile,
  hash, json, read, git, hasGitObject, canonical, trustedRestoredPaths,
} = require('./maintain-shared.cjs');
const { loadCaptures, importMetadata, inspectCatalogue, documentText } = require('./maintain-capture.cjs');
const {
  facts, differences, catalogueFacts, runtimeResolutionFacts, copilotTariffFacts,
} = require('./maintain-facts.cjs');
const {
  runtimeConsumerEffects, importImpactEffects, historicalLookupEffects,
  backendScopedFallbackConsumerEffects, importedMedianEffects, importedMedianInterpretation,
} = require('./maintain-effects.cjs');

const projections = [
  snapshotFile, 'shared/model-information/catalog.generated.json',
  'shared/model-information/manifest.generated.json', 'shared/model-information/target.generated.json',
  'shared/model-information/baseline-to-target.generated.json',
  'shared/model-information/naming.generated.json',
  'shared/model-information/pricing-consumer.v1.generated.json',
  'src/model-information.naming.generated.json',
  'src/model-information.compat.generated.json',
  'containers/api-proxy/model-information.naming.generated.json',
  'containers/api-proxy/model-information.coding-tiers.generated.json',
  'containers/api-proxy/model-information.pricing.generated.json',
  'containers/api-proxy/model-information.fallback-pricing.generated.json',
  'containers/api-proxy/model-information.retired.generated.json',
  'containers/api-proxy/ai-credits-pricing-reference.json',
  'docs/model-api-mapping.json', 'containers/api-proxy/model-api-mapping.json',
];
const allowed = file => canonical(file) || projections.includes(file) || file === reportFile;

function reviewReasons(changes) {
  const reasons = new Set(['human-review-required']);
  for (const change of changes) {
    const text = change.pointer.replace(/\/@(?:id|lookup)=[^/]*(?=\/|$)/g, '').toLowerCase();
    if (/lifecycle|replacement|expiration|retir/.test(text)) reasons.add('lifecycle-retirement-replacement');
    if (/price|tariff|pricing|threshold|promotion|effective/.test(text)) reasons.add('pricing-including-decreases-and-expiry');
    if (/reasoning|effort|limit|context|maxcompletion/.test(text)) reasons.add('efforts-and-limits');
    if (/availability|scope|channel|deployment|protocol|feature|harness|routing|endpoint|parameter|canonical.?slug|modalit|runtime.?resolution|lookup/.test(text)) {
      reasons.add('compatibility-contraction-and-scope');
    }
    if (/confidence/.test(text)) reasons.add('confidence-including-downgrade');
    if (change.after === null) reasons.add('source-or-record-disappearance-not-proof-of-retirement');
  }
  return [...reasons].sort();
}

function modelIds(value) {
  return [...new Set([
    ...(value.models || []).map(model => model.identity.key),
    ...(value.data || []).map(model => model.id),
    ...(Array.isArray(value.availability) ? value.availability.map(id => `copilot/${id}`) : []),
    ...(value.routing || []).map(model => `${model.provider}/${model.id}`),
  ])].sort();
}

function copilotPlan(cwd, directory, captures, revision) {
  const documents = Object.fromEntries([...copilotPricing.sourceFiles, copilotPricing.targetFile].map(file => [
    file, revision
      ? JSON.parse(git(cwd, 'show', `${revision}:${file}`))
      : read(path.join(cwd, file)),
  ]));
  return copilotPricing.planCopilotPricing(
    documents, captures.find(item => item.id === 'copilot-pricing'),
    captures.find(item => item.id === 'copilot-models'),
    fs.readFileSync(path.join(directory, 'copilot-pricing.raw')),
    fs.readFileSync(path.join(directory, 'copilot-models.raw')), documentText,
  );
}

function buildReport(cwd, directory, trustedManifestSha256, trustedRevisions = {}) {
  const captures = loadCaptures(directory, trustedManifestSha256);
  const baseFile = path.join(directory, 'base-revision');
  const base = trustedRevisions.baseRevision || process.env.TRUSTED_MAINTENANCE_BASE ||
    (fs.existsSync(baseFile) ? fs.readFileSync(baseFile, 'utf8').trim() : 'HEAD');
  if (base !== 'HEAD' && !/^[0-9a-f]{40}$/.test(base)) throw new Error('Invalid maintenance base revision');
  const reviewBaseFile = path.join(directory, 'review-base-revision');
  const reviewBase = trustedRevisions.reviewBaseRevision || process.env.TRUSTED_REVIEW_BASE ||
    (fs.existsSync(reviewBaseFile) ? fs.readFileSync(reviewBaseFile, 'utf8').trim() : base);
  if (reviewBase !== 'HEAD' && !/^[0-9a-f]{40}$/.test(reviewBase)) throw new Error('Invalid maintenance review base');
  const mergeBase = base === 'HEAD' || reviewBase === 'HEAD'
    ? base : git(cwd, 'merge-base', base, reviewBase).trim();
  const committedChanges = new Set(git(cwd, 'diff', '--name-only', base, 'HEAD').trim().split('\n').filter(Boolean));
  const changed = [...new Set([
    ...git(cwd, 'diff', '--name-only', base).trim().split('\n'),
    ...committedChanges,
    ...git(cwd, 'ls-files', '--others', '--exclude-standard').trim().split('\n'),
  ])].filter(Boolean).sort();
  const restored = trustedRestoredPaths(cwd, reviewBase, changed);
  const matchesTrustedCommit = file => hasGitObject(cwd, `HEAD:${file}`) &&
    hash(Buffer.from(git(cwd, 'show', `HEAD:${file}`))) ===
      hash(Buffer.from(git(cwd, 'show', `${reviewBase}:${file}`)));
  const ignoredRestored = new Set([...restored].filter(file =>
    !committedChanges.has(file) || matchesTrustedCommit(file)));
  for (const file of changed) {
    if (ignoredRestored.has(file)) continue;
    if (!allowed(file)) throw new Error(`Out-of-scope change: ${file}`);
  }
  const claimsPath = path.join(directory, 'proposal.json');
  const claims = fs.existsSync(claimsPath) ? read(claimsPath).changes : [];
  let verifiedCopilotPlan;
  let tierEdits = [];
  let nativeReasoningEdits = [];
  const nativeProtocolEditsByFile = new Map();
  const changes = [];
  for (const file of changed.filter(file => canonical(file) && !ignoredRestored.has(file))) {
    // Canonical inputs must already exist: adding a new source format needs a separate review.
    const beforeBytes = Buffer.from(git(cwd, 'show', `${base}:${file}`));
    const afterBytes = fs.readFileSync(path.join(cwd, file));
    const before = JSON.parse(beforeBytes);
    const after = JSON.parse(afterBytes);
    if (file === rawImport &&
        json(catalogueFacts(beforeBytes)) === json(catalogueFacts(afterBytes)) &&
        json(runtimeResolutionFacts(beforeBytes)) === json(runtimeResolutionFacts(afterBytes))) {
      throw new Error('Import contains no material model facts; capture/formatting/description-only churn is forbidden');
    }
    if (file !== metadataFile && json(facts(before)) === json(facts(after))) {
      throw new Error(`${file}: metadata/timestamp-only churn is not a source update`);
    }
    if ([rawImport, metadataFile].includes(file)) {
      const capture = captures.find(item => item.id === 'openrouter-models');
      const raw = fs.readFileSync(path.join(cwd, rawImport));
      if (hash(raw) !== capture.sha256 ||
          json(read(path.join(cwd, metadataFile))) !== json(importMetadata(raw, capture))) {
        throw new Error('Import bytes/metadata must match the captured API response exactly');
      }
      inspectCatalogue(raw, capture);
      if (!changed.includes(rawImport) || !changed.includes(metadataFile)) throw new Error('Import requires raw bytes and metadata together');
    } else {
      const claim = claims.find(item => item.file === file);
      if (!claim || claim.beforeSha256 !== hash(beforeBytes) || claim.afterSha256 !== hash(afterBytes) ||
          !claim.summary || !claim.scope || !Array.isArray(claim.evidence) || !claim.evidence.length) {
        throw new Error(`${file}: missing source-aware proposal with exact before/after hashes, scope and summary`);
      }
      const copilotTariffsChanged = copilotPricing.sourceFiles.includes(file) &&
        json(facts(copilotTariffFacts(before))) !== json(facts(copilotTariffFacts(after)));
      const flashReconciled = file === copilotPricing.targetFile &&
        before.tariffs?.['gemini-3.8-flash'] && !after.tariffs?.['gemini-3.8-flash'];
      if ((copilotTariffsChanged || flashReconciled) && claim.generator !== 'copilot-pricing-v1') {
        throw new Error(`${file}: Copilot tariff changes require deterministic captured-price receipts`);
      }
      for (const evidence of claim.evidence) {
        const capture = captures.find(item => item.id === evidence.source);
        if (!capture || typeof evidence.quote !== 'string' || evidence.quote.trim().length < 20 ||
            !fs.readFileSync(path.join(directory, `${capture.id}.txt`), 'utf8').includes(evidence.quote)) {
          throw new Error(`${file}: unsupported evidence quote from ${evidence.source}`);
        }
      }
      if (file === codingTiers.file) {
        tierEdits = codingTiers.verifyChanges(before, after, claim.evidence, captures);
      }
      if (file === nativeReasoning.file) {
        nativeReasoningEdits = nativeReasoning.verifyChanges(before, after, claim.evidence, captures);
      }
      if (file === nativeProtocols.file || Array.isArray(before?.models) || Array.isArray(after?.models)) {
        const edits = nativeProtocols.verifyChanges(before, after, claim.evidence, captures, file);
        if (edits.length) nativeProtocolEditsByFile.set(file, edits);
      }
      if (claim.generator === 'copilot-pricing-v1') {
        verifiedCopilotPlan ||= copilotPlan(cwd, directory, captures, base);
        const expected = verifiedCopilotPlan.updates.get(file);
        const expectedEvidence = verifiedCopilotPlan.receipts.get(file) || [];
        const pricingMatches = expected && (copilotPricing.sourceFiles.includes(file)
          ? json(facts(copilotTariffFacts(expected))) === json(facts(copilotTariffFacts(after)))
          : file === copilotPricing.targetFile &&
            json(facts(expected.tariffs?.['gemini-3.8-flash'])) ===
              json(facts(after.tariffs?.['gemini-3.8-flash'])));
        if (!expected || !pricingMatches ||
            expectedEvidence.some(receipt => !claim.evidence.some(item => json(item) === json(receipt)))) {
          throw new Error(`${file}: Copilot proposal does not match independently reconstructed captured facts`);
        }
      }
    }
    const delta = file === rawImport
      ? [
        ...differences({ data: catalogueFacts(beforeBytes) }, { data: catalogueFacts(afterBytes) }),
        ...differences(
          { runtimeResolution: runtimeResolutionFacts(beforeBytes) },
          { runtimeResolution: runtimeResolutionFacts(afterBytes) },
        ),
      ]
      : differences(before, after);
    const beforeIds = modelIds(before);
    const afterIds = modelIds(after);
    const removedModels = beforeIds.filter(id => !afterIds.includes(id));
    const reviewRequired = reviewReasons(delta);
    if (removedModels.length) reviewRequired.push('source-or-record-disappearance-not-proof-of-retirement');
    changes.push({ file, changes: delta, reviewRequired: [...new Set(reviewRequired)].sort(),
      addedModels: afterIds.filter(id => !beforeIds.includes(id)), removedModels,
      previousProvenance: before.provenance || (file === metadataFile ? before : null),
      proposal: claims.find(item => item.file === file) || { scope: 'OpenRouter observation only; no native-provider deployability or billing inference' } });
  }
  if (!changes.length) {
    if (changed.some(file => !ignoredRestored.has(file))) {
      throw new Error('Generated/report changes without a canonical source change');
    }
    return null;
  }
  const pendingSourceChanges = mergeBase === base ? undefined :
    git(cwd, 'diff', '--name-only', mergeBase).trim().split('\n')
      .filter(file => canonical(file) && !ignoredRestored.has(file)).sort().map(file => {
        const beforeExists = hasGitObject(cwd, `${mergeBase}:${file}`);
        const beforeBytes = beforeExists ? Buffer.from(git(cwd, 'show', `${mergeBase}:${file}`)) : null;
        const afterExists = fs.existsSync(path.join(cwd, file));
        const afterBytes = afterExists ? fs.readFileSync(path.join(cwd, file)) : null;
        return {
          file,
          changes: file === rawImport
            ? differences(
              beforeBytes ? { data: catalogueFacts(beforeBytes) } : null,
              afterBytes ? { data: catalogueFacts(afterBytes) } : null,
            ).concat(beforeBytes && afterBytes ? differences(
              { runtimeResolution: runtimeResolutionFacts(beforeBytes) },
              { runtimeResolution: runtimeResolutionFacts(afterBytes) },
            ) : [])
            : differences(beforeBytes ? JSON.parse(beforeBytes) : null,
              afterBytes ? JSON.parse(afterBytes) : null),
        };
      });
  let pendingCodingTierFacts = [];
  if (tierEdits.length || pendingSourceChanges?.some(change => change.file === codingTiers.file)) {
    const original = JSON.parse(git(cwd, 'show', `${mergeBase}:${codingTiers.file}`));
    const previous = mergeBase !== base && hasGitObject(cwd, `${base}:${reportFile}`)
      ? JSON.parse(git(cwd, 'show', `${base}:${reportFile}`)).pendingCodingTierFacts || [] : [];
    pendingCodingTierFacts = codingTiers.pendingChanges(original, read(path.join(cwd, codingTiers.file)), tierEdits, previous);
  }
  const pendingNativeFiles = new Set([
    ...nativeProtocolEditsByFile.keys(),
    ...(pendingSourceChanges || []).map(change => change.file).filter(file =>
      file === nativeProtocols.file ||
      (hasGitObject(cwd, `${mergeBase}:${file}`) && Array.isArray(JSON.parse(git(cwd, 'show', `${mergeBase}:${file}`))?.models))),
  ]);
  const pendingNativeProtocolFacts = [];
  if (pendingNativeFiles.size) {
    const previousNative = mergeBase !== base && hasGitObject(cwd, `${base}:${reportFile}`)
      ? JSON.parse(git(cwd, 'show', `${base}:${reportFile}`)).pendingNativeProtocolFacts || [] : [];
    for (const file of [...pendingNativeFiles].sort()) {
      const original = hasGitObject(cwd, `${mergeBase}:${file}`)
        ? JSON.parse(git(cwd, 'show', `${mergeBase}:${file}`)) : { models: [] };
      const current = fs.existsSync(path.join(cwd, file)) ? read(path.join(cwd, file)) : { models: [] };
      pendingNativeProtocolFacts.push(
        ...nativeProtocols.pendingChanges(original, current, nativeProtocolEditsByFile.get(file) || [], previousNative, file),
      );
    }
  }
  let pendingNativeReasoningFacts = [];
  if (nativeReasoningEdits.length || pendingSourceChanges?.some(change => change.file === nativeReasoning.file)) {
    const original = JSON.parse(git(cwd, 'show', `${mergeBase}:${nativeReasoning.file}`));
    const previous = mergeBase !== base && hasGitObject(cwd, `${base}:${reportFile}`)
      ? JSON.parse(git(cwd, 'show', `${base}:${reportFile}`)).pendingNativeReasoningFacts || [] : [];
    pendingNativeReasoningFacts = nativeReasoning.pendingChanges(
      original, read(path.join(cwd, nativeReasoning.file)), nativeReasoningEdits, previous,
    );
  }
  return {
    schemaVersion: 1, status: 'proposed-awaiting-human-review', baseRevision: git(cwd, 'rev-parse', base).trim(),
    reviewBaseRevision: git(cwd, 'rev-parse', reviewBase).trim(),
    ...(pendingSourceChanges ? { pendingSourceChangesBaseRevision: mergeBase } : {}),
    ...(pendingSourceChanges ? { pendingSourceChanges } : {}),
    codingTierGaps: codingTiers.coverage(cwd, directory, documentText),
    ...(pendingCodingTierFacts.length ? { pendingCodingTierFacts } : {}),
    ...(pendingNativeProtocolFacts.length ? { pendingNativeProtocolFacts } : {}),
    ...(pendingNativeReasoningFacts.length ? { pendingNativeReasoningFacts } : {}),
    runtimeConsumerEffects: runtimeConsumerEffects(cwd, base),
    backendScopedFallbackEffects: backendScopedFallbackConsumerEffects(cwd, base),
    importedMedianEstimateEffects: importImpactEffects(cwd, base, importedMedianEffects),
    historicalLookupEffects: historicalLookupEffects(cwd, base),
    impactInterpretation: {
      backendScopedFallbackEffects: 'Imported OpenRouter rates affect budgets only when this fallback is selected, below valid provider, central-feed and operator pricing.',
      importedMedianEstimateEffects: importedMedianInterpretation,
      historicalLookupEffects: 'Order-sensitive bare-slug lookup observations are reported separately and are not budget-active tariff changes.',
    },
    pathFormat: 'JSON Pointer fields; data/models arrays use @id=<escaped exact ID> selectors, not positional indices. Raw import diffs cover governed observations only; exact bytes are pinned separately.',
    roundingTolerance: 'Zero unless a separately reviewed provider-specific tolerance is documented; no guessed tolerance.',
    sources: captures, changes,
    ...(verifiedCopilotPlan ? { sourceDiagnostics: verifiedCopilotPlan.diagnostics } : {}),
    generatedFiles: projections,
    reviewRequired: ['All model-fact changes require human review; no auto-merge or publication.'],
  };
}

module.exports = { buildReport, reviewReasons, projections, modelIds, copilotPlan, allowed };
