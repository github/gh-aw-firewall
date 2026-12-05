'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { rawImport, git, hasGitObject } = require('./maintain-shared.cjs');
const {
  differences, runtimeResolutionFacts, backendScopedFallbackFacts, importedMedianFacts,
} = require('./maintain-facts.cjs');

const importedMedianInterpretation = 'Imported-only OpenRouter backend medians are conditional estimates in USD per million tokens, not tariffs. When selected for unpriced requests, they affect accounting and budgets; family donors, other pricing sources and configured defaults can change or supersede these estimates.';

function runtimeConsumerEffects(cwd, base) {
  const effects = [];
  const file = 'containers/api-proxy/model-information.retired.generated.json';
  if (hasGitObject(cwd, `${base}:${file}`) && fs.existsSync(path.join(cwd, file))) {
    const beforeBytes = Buffer.from(git(cwd, 'show', `${base}:${file}`));
    const afterBytes = fs.readFileSync(path.join(cwd, file));
    const changes = differences(JSON.parse(beforeBytes), JSON.parse(afterBytes));
    if (changes.length) effects.push({ file, changes });
  }
  return effects;
}

function importImpactEffects(cwd, base, project) {
  const file = rawImport;
  if (!hasGitObject(cwd, `${base}:${file}`) || !fs.existsSync(path.join(cwd, file))) return [];
  const beforeBytes = Buffer.from(git(cwd, 'show', `${base}:${file}`));
  const afterBytes = fs.readFileSync(path.join(cwd, file));
  const changes = project(beforeBytes, afterBytes);
  return changes.length ? [{ file, changes }] : [];
}

function historicalLookupEffects(cwd, base) {
  return importImpactEffects(cwd, base, (beforeBytes, afterBytes) => differences(
    { runtimeResolution: runtimeResolutionFacts(beforeBytes) },
    { runtimeResolution: runtimeResolutionFacts(afterBytes) },
  ));
}

function backendScopedFallbackConsumerEffects(cwd, base) {
  return importImpactEffects(cwd, base, backendScopedFallbackEffects);
}

function backendScopedFallbackEffects(beforeBytes, afterBytes) {
  return differences(
    { backendScopedFallback: backendScopedFallbackFacts(beforeBytes) },
    { backendScopedFallback: backendScopedFallbackFacts(afterBytes) },
  );
}

function importedMedianEffects(beforeBytes, afterBytes) {
  return differences(
    { importedOnlyBackendMedian: importedMedianFacts(beforeBytes) },
    { importedOnlyBackendMedian: importedMedianFacts(afterBytes) },
  );
}

module.exports = {
  runtimeConsumerEffects, importImpactEffects, historicalLookupEffects,
  backendScopedFallbackConsumerEffects, backendScopedFallbackEffects,
  importedMedianEffects, importedMedianInterpretation,
};
