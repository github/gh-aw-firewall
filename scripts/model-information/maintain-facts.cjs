'use strict';

const copilotPricing = require('./copilot-pricing.cjs');
const { hash } = require('./maintain-shared.cjs');

const metadataKeys = new Set(['retrievedAt', 'checkedAt', 'lastUpdated', 'revision', 'sha256']);

function facts(value, field) {
  if (field === 'price' && typeof value === 'string' && /^(0|[1-9]\d*)(\.\d+)?$/.test(value)) {
    return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
  }
  if (Array.isArray(value)) return value.map(item => facts(item));
  if (!value || typeof value !== 'object') return value;
  if (field === 'provenance') {
    return Object.fromEntries(['authority', 'confidence', 'freshness'].filter(key => value[key] !== undefined)
      .map(key => [key, value[key]]));
  }
  return Object.fromEntries(Object.keys(value).sort().filter(key => !metadataKeys.has(key))
    .map(key => [key, facts(value[key], key)]));
}

function differences(before, after, pointer = '') {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (Array.isArray(before) && Array.isArray(after) && /\/(data|models|entries)$/.test(pointer)) {
    const key = item => pointer.endsWith('/entries') ? item?.lookupId : item?.identity?.key || item?.id;
    if ([...before, ...after].every(item => typeof key(item) === 'string') &&
        new Set(before.map(key)).size === before.length && new Set(after.map(key)).size === after.length) {
      const left = new Map(before.map(item => [key(item), item]));
      const right = new Map(after.map(item => [key(item), item]));
      return [...new Set([...left.keys(), ...right.keys()])].sort().flatMap(id =>
        differences(left.get(id), right.get(id), `${pointer}/@id=${id.replace(/~/g, '~0').replace(/\//g, '~1')}`));
    }
  }
  if (before && after && typeof before === 'object' && typeof after === 'object') {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().flatMap(key =>
      differences(before[key], after[key], `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`));
  }
  return [{ pointer, before: before ?? null, after: after ?? null }];
}

function catalogueFacts(bytes) {
  const normalizePrices = value => {
    if (typeof value === 'string' && /^(0|[1-9]\d*)(\.\d+)?$/.test(value)) return facts(value, 'price');
    if (Array.isArray(value)) return value.map(normalizePrices);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort()
      .map(key => [key, normalizePrices(value[key])]));
    return value;
  };
  return JSON.parse(bytes).data.filter(entry => !entry.id.startsWith('~') &&
    !(entry.pricing?.prompt === '-1' && entry.pricing?.completion === '-1')).map(entry => ({
    id: entry.id, pricing: normalizePrices(entry.pricing),
    canonicalSlug: entry.canonical_slug ?? null,
    context: entry.context_length ?? null,
    providerContext: entry.top_provider?.context_length ?? null,
    maxCompletion: entry.top_provider?.max_completion_tokens ?? null,
    parameters: [...(entry.supported_parameters || [])].sort(),
    inputModalities: [...(entry.architecture?.input_modalities || [])].sort(),
    outputModalities: [...(entry.architecture?.output_modalities || [])].sort(),
    expiration: entry.expiration_date ?? null,
  })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function runtimeResolutionFacts(bytes) {
  const data = JSON.parse(bytes).data;
  const canonicalize = model => {
    if (typeof model !== 'string') return '';
    const bare = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model;
    const withoutDateSuffix = bare.replace(/(-alpha)?-(\d{4}-\d{2}-\d{2}|\d{8})$/, '');
    return withoutDateSuffix.replace(/[._]/g, '-');
  };
  const normalizePricing = pricing => {
    const input = Number(pricing?.prompt) * 1_000_000;
    const output = Number(pricing?.completion) * 1_000_000;
    if (!Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0) return null;
    const cachedInput = pricing.input_cache_read === undefined
      ? input * 0.1 : Number(pricing.input_cache_read) * 1_000_000;
    const cacheWrite = pricing.input_cache_write === undefined ? null : Number(pricing.input_cache_write) * 1_000_000;
    if (!Number.isFinite(cachedInput) || cachedInput < 0 ||
        (cacheWrite !== null && (!Number.isFinite(cacheWrite) || cacheWrite < 0))) return null;
    return {
      input, cachedInput, cacheWrite, output,
    };
  };
  const exactResolution = new Map();
  const aliasResolution = new Map();
  for (const entry of data) {
    const pricing = normalizePricing(entry.pricing);
    const exactKey = canonicalize(entry.id);
    if (exactKey && !exactResolution.has(exactKey)) {
      exactResolution.set(exactKey, {
        exists: true,
        pricing: pricing ? { modelId: entry.id, alias: entry.id, ...pricing } : null,
      });
    }

    const aliasKey = canonicalize(entry.canonical_slug);
    if (aliasKey) {
      if (!aliasResolution.has(aliasKey)) {
        aliasResolution.set(aliasKey, { exists: true, pricing: null });
      }
      const current = aliasResolution.get(aliasKey);
      if (pricing && !current.pricing) {
        current.pricing = { modelId: entry.id, alias: entry.canonical_slug, ...pricing };
      }
    }
  }
  const resolution = new Map([...aliasResolution, ...exactResolution]);
  return Object.fromEntries([...resolution.entries()].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0).map(([key, value]) =>
    [`@lookup=${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, value]));
}

function backendScopedFallbackFacts(bytes) {
  const { importLegacySnapshot } = require('../../shared/model-information/import-legacy-snapshot');
  const digest = hash(bytes);
  const snapshot = importLegacySnapshot(bytes, {
    source: 'https://openrouter.ai/api/v1/models', revision: digest,
    retrievedAt: '1970-01-01T00:00:00.000Z', sha256: digest,
    license: 'Maintenance report projection; no license rights inferred.',
  });
  const divideByTen = value => {
    const [integer, fraction = ''] = value.split('.');
    const digits = `${integer}${fraction}`;
    const scale = fraction.length + 1;
    const padded = digits.padStart(scale + 1, '0');
    const whole = padded.slice(0, -scale);
    const decimal = padded.slice(-scale).replace(/0+$/, '');
    return decimal ? `${whole}.${decimal}` : whole;
  };
  return Object.fromEntries(snapshot.models.filter(model => model.importedPricing).map(model => {
    const imported = model.importedPricing;
    const pricing = Object.fromEntries(Object.entries(imported.components).map(([field, item]) =>
      [field, item.price]));
    const estimatedComponents = [];
    if (!Object.hasOwn(pricing, 'cachedInput')) {
      pricing.cachedInput = divideByTen(pricing.input);
      estimatedComponents.push('cachedInput');
    }
    if (!Object.hasOwn(pricing, 'cacheWrite')) pricing.cacheWrite = null;
    return [`openrouter/${model.identity.provider}/${model.identity.rawId}`, {
      exists: true,
      pricing: { modelId: `${model.identity.provider}/${model.identity.rawId}`, ...pricing },
      ...(estimatedComponents.length ? { estimatedComponents } : {}),
    }];
  }));
}

function importedMedianFacts(bytes) {
  const exact = require('../../shared/model-information/exact-pricing');
  const { medianPricingFact } = require('../../shared/model-information/pricing-resolution');
  const donors = Object.values(backendScopedFallbackFacts(bytes)).map(({ pricing }) => {
    const { modelId, ...rates } = pricing;
    return { result: { source: 'models.dev', pricing: exact.rates(rates) } };
  });
  const fact = medianPricingFact(donors);
  if (!fact) return null;
  const decimal = value => {
    if (value === null) return null;
    let remainder = value.n % value.d;
    let fraction = '';
    while (remainder) {
      remainder *= 10n;
      fraction += remainder / value.d;
      remainder %= value.d;
    }
    return `${value.n / value.d}${fraction ? `.${fraction}` : ''}`;
  };
  return {
    pricing: Object.fromEntries(Object.keys(fact.default).map(field =>
      [field, decimal(exact.rate(fact.default, field))])),
    donorCount: fact.metadata.estimate.donorCount,
    componentDonors: fact.metadata.estimate.componentDonors,
  };
}

function copilotTariffFacts(document) {
  return Object.fromEntries((document.models || []).flatMap(model => {
    const tariffs = (model.tariffs || []).filter(copilotPricing.copilotTariff)
      .sort((left, right) => [left.tier, left.effectiveFrom || '', left.effectiveUntil || '',
        left.promptTokensAbove || 0].join(':').localeCompare(
        [right.tier, right.effectiveFrom || '', right.effectiveUntil || '',
          right.promptTokensAbove || 0].join(':')));
    return tariffs.length ? [[model.identity.rawId, tariffs]] : [];
  }));
}

module.exports = {
  facts, differences, catalogueFacts, runtimeResolutionFacts,
  backendScopedFallbackFacts, importedMedianFacts, copilotTariffFacts,
};
