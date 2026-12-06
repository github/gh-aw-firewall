'use strict';

const { selectPricingFact } = require('./catalogue-contract/pricing-resolution');
const exact = require('./catalogue-contract/exact-pricing');
const { getDecisionProtocol } = require('./proxy-utils');
const NANO_AIU_PER_AIU = 1_000_000_000;
const GEMINI_MODEL_NAME_PREFIX = 'models/';
const MISSING_PRICING = Symbol('missing_pricing');

const runtimeCatalog = Object.create(null);
const captureTimes = new WeakMap();

function canonicalizeModel(model) {
  if (!model || typeof model !== 'string') return '';
  const bare = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model;
  const withoutDateSuffix = bare.replace(/(-alpha)?-(\d{4}-\d{2}-\d{2}|\d{8})$/, '');
  return withoutDateSuffix.replace(/[._]/g, '-').toLowerCase();
}

function normalizeModelId(entry, format, isModelsList = false) {
  if (!entry || typeof entry !== 'object') return null;
  const raw = isModelsList
    ? (typeof entry.name === 'string' && entry.name.trim().length > 0 ? entry.name : null)
    : ((typeof entry.id === 'string' && entry.id.trim().length > 0)
      ? entry.id
      : (typeof entry.name === 'string' && entry.name.trim().length > 0 ? entry.name : null));
  if (!raw) return null;
  const id = (isModelsList || format === 'gemini') && raw.startsWith(GEMINI_MODEL_NAME_PREFIX)
    ? raw.slice(GEMINI_MODEL_NAME_PREFIX.length)
    : raw;
  return id.trim().length > 0 ? id : null;
}

function normalizePrice(value, batchSize, unit) {
  if (value === undefined || value === null) return null;
  const numeric = exact.decimal(value);
  const aiu = unit === 'nano_aiu' ? exact.divide(numeric, exact.decimal(NANO_AIU_PER_AIU)) : numeric;
  return exact.divide(exact.multiply(aiu, exact.decimal(10000)), exact.decimal(batchSize));
}

function normalizeTier(rawTier, batchSize, unit) {
  if (!rawTier || typeof rawTier !== 'object') return null;
  const input = normalizePrice(rawTier.input_price, batchSize, unit);
  const output = normalizePrice(rawTier.output_price, batchSize, unit);
  if (input === null || output === null) return null;
  const cachedInput = normalizePrice(
    rawTier.cache_read_price ?? rawTier.cache_price,
    batchSize,
    unit,
  );
  const cacheWrite = normalizePrice(rawTier.cache_write_price, batchSize, unit);
  const threshold = Number(rawTier.max_prompt_tokens ?? rawTier.context_max);
  return exact.fromExact({
    input,
    output,
    ...(cachedInput !== null ? { cachedInput } : {}),
    ...(cacheWrite !== null ? { cacheWrite } : {}),
    ...(Number.isFinite(threshold) && threshold > 0 ? { threshold } : {}),
  });
}

function normalizeCopilotPricing(entry) {
  const tokenPrices = entry?.billing?.token_prices;
  if (!tokenPrices || typeof tokenPrices !== 'object') return null;
  const batchSize = tokenPrices.batch_size;
  if (batchSize === undefined || batchSize === null) return null;
  if (exact.compare(exact.decimal(batchSize), exact.ZERO) === 0) {
    const tiers = [tokenPrices.default ?? tokenPrices];
    if (tokenPrices.long_context != null) tiers.push(tokenPrices.long_context);
    // Copilot advertises unavailable tariffs with a zero batch and zero prices.
    // They are missing pricing, not evidence that the model is free.
    if (tiers.every(tier => {
      const normalized = normalizeTier(tier, 1, 'aiu');
      return normalized && ['input', 'output', 'cachedInput', 'cacheWrite'].every(field =>
        Object.hasOwn(normalized, field) && exact.compare(exact.rate(normalized, field), exact.ZERO) === 0);
    })) return MISSING_PRICING;
    throw new Error('pricing_decimal_invalid_batch');
  }

  let defaultTier;
  let longContext;
  if (tokenPrices.default && typeof tokenPrices.default === 'object') {
    defaultTier = normalizeTier(tokenPrices.default, batchSize, 'aiu');
    longContext = normalizeTier(tokenPrices.long_context, batchSize, 'aiu');
  } else {
    defaultTier = normalizeTier(tokenPrices, batchSize, 'nano_aiu');
  }
  if (!defaultTier) return null;

  return {
    default: defaultTier,
    ...(longContext ? { longContext } : {}),
  };
}

function promotionTimestamp(value) {
  if (typeof value !== 'string') return NaN;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/i.exec(value);
  if (!parts) return NaN;
  const [, year, month, day, hour, minute, second, , offsetHour = '0', offsetMinute = '0'] = parts;
  const leapYear = +year % 4 === 0 && (+year % 100 !== 0 || +year % 400 === 0);
  const monthDays = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (+month < 1 || +month > 12 || +day < 1 || +day > monthDays[+month - 1] ||
      +hour > 23 || +minute > 59 || +second > 59 || +offsetHour > 23 || +offsetMinute > 59) {
    return NaN;
  }
  return Date.parse(value);
}

function normalizePromotion(promo) {
  if (!promo || typeof promo !== 'object') return null;
  const { discountPercent, endsAt, startsAt, id } = promo;
  const end = promotionTimestamp(endsAt);
  const start = startsAt === undefined ? undefined : promotionTimestamp(startsAt);
  if (typeof discountPercent !== 'number' || !Number.isFinite(discountPercent) ||
      discountPercent < 0 || discountPercent > 100 || !Number.isFinite(end) ||
      (startsAt !== undefined && (!Number.isFinite(start) || start >= end)) ||
      (id !== undefined && (typeof id !== 'string' || id.trim().length === 0))) {
    return null;
  }
  return {
    discountPercent,
    ...(id !== undefined ? { id } : {}),
    endsAt,
    ...(startsAt !== undefined ? { startsAt } : {}),
  };
}

/**
 * Normalize a provider model-list response without retaining the raw payload.
 */
function parseProviderModelMetadata(provider, json, options = {}) {
  if (!json || typeof json !== 'object') return null;
  const format = options.format || provider;
  const isModelsList = !Array.isArray(json.data) && Array.isArray(json.models);
  const entries = Array.isArray(json.data)
    ? json.data
    : (isModelsList ? json.models : null);
  if (!entries) return null;

  const observedAt = options.observedAt || new Date().toISOString();
  const seenIds = new Set();
  const records = entries.map(entry => {
    const id = normalizeModelId(entry, format, isModelsList);
    if (!id || seenIds.has(id)) return null;
    seenIds.add(id);
    let pricing;
    let pricingError = false;
    let pricingMissing = false;
    try {
      const normalizedPricing = format === 'copilot' ? normalizeCopilotPricing(entry) : null;
      if (normalizedPricing === MISSING_PRICING) pricingMissing = true;
      else pricing = normalizedPricing;
    } catch {
      // Discovery catches fetch failures. Retain an invalid tariff as a fact so
      // accounting cannot silently reuse old/lower-priority/free pricing.
      pricingError = true;
    }
    const promo = entry?.billing?.promo;
    const promotion = format === 'copilot' && promo ? normalizePromotion({
      discountPercent: promo.discount_percent,
      endsAt: promo.ends_at,
      startsAt: promo.starts_at,
      id: promo.id,
    }) : null;
    const displayName = entry.display_name || entry.displayName || (entry.id ? entry.name : null);
    return {
      provider,
      id,
      ...(typeof displayName === 'string' && displayName.length > 0 ? { displayName } : {}),
      source: 'provider',
      observedAt,
      ...(options.scope ? { scope: { ...options.scope, provider } } : {}),
      ...(options.apiVersion ? { apiVersion: options.apiVersion } : {}),
      ...(entry.capabilities && typeof entry.capabilities === 'object'
        ? { capabilities: entry.capabilities }
        : {}),
      ...(Object.hasOwn(entry, 'supportedReasoningEfforts')
        ? { supportedReasoningEfforts: structuredClone(entry.supportedReasoningEfforts) }
        : {}),
      ...(Array.isArray(entry.supported_endpoints)
        ? { supportedEndpoints: [...entry.supported_endpoints] }
        : {}),
      ...(Array.isArray(entry.supportedGenerationMethods)
        ? { supportedGenerationMethods: entry.supportedGenerationMethods.filter(method => typeof method === 'string') }
        : {}),
      ...(typeof entry.model_picker_enabled === 'boolean'
        ? { modelPickerEnabled: entry.model_picker_enabled }
        : {}),
      ...(pricing ? { pricing } : {}),
      ...(pricingError ? { pricingError: true } : {}),
      ...(pricingMissing ? { pricingMissing: true } : {}),
      ...(promotion ? { promotion } : {}),
    };
  }).filter(Boolean);

  records.sort((a, b) => a.id.localeCompare(b.id));
  return records;
}

function replaceRuntimeModels(provider, records) {
  if (!Array.isArray(records)) return false;
  if (records.length === 0) {
    runtimeCatalog[provider] = [];
    return true;
  }
  const previousById = new Map(
    (runtimeCatalog[provider] || []).map(record => [canonicalizeModel(record.id), record]),
  );
  runtimeCatalog[provider] = records.map(record => {
    const previous = previousById.get(canonicalizeModel(record.id));
    if (record.pricingMissing) {
      const missingPricingRecord = { ...record };
      delete missingPricingRecord.pricingMissing;
      return missingPricingRecord;
    }
    if (record.pricingError || !previous?.pricing) return record;
    const defaultTier = chooseTier(record.pricing?.default, previous.pricing.default);
    const longContext = chooseTier(record.pricing?.longContext, previous.pricing.longContext);
    const pricingProvenance = {
      default: getTierProvenance(
        defaultTier === previous.pricing.default ? previous : record,
        'default',
      ),
      ...(longContext ? {
        longContext: getTierProvenance(
          longContext === previous.pricing.longContext ? previous : record,
          'longContext',
        ),
      } : {}),
    };
    return {
      ...record,
      pricing: {
        default: defaultTier,
        ...(longContext ? { longContext } : {}),
      },
      pricingProvenance,
    };
  });
  return true;
}

function getTierProvenance(record, tierName) {
  return record.pricingProvenance?.[tierName] || {
    observedAt: record.pricingObservedAt || record.observedAt,
    ...(record.pricingApiVersion || record.apiVersion
      ? { apiVersion: record.pricingApiVersion || record.apiVersion }
      : {}),
  };
}

function chooseTier(current, previous) {
  if (isCompleteTier(current)) return current;
  if (isCompleteTier(previous)) return previous;
  return current || previous;
}

function isCompleteTier(tier) {
  return !!tier &&
    Object.hasOwn(tier, 'input') &&
    Object.hasOwn(tier, 'output') &&
    Object.hasOwn(tier, 'cachedInput') &&
    Object.hasOwn(tier, 'cacheWrite');
}

function clearRuntimeModels() {
  for (const provider of Object.keys(runtimeCatalog)) delete runtimeCatalog[provider];
}

function getRuntimeModels(provider) {
  return runtimeCatalog[provider] || null;
}

function getWireApi(record) {
  if (!Array.isArray(record.supportedEndpoints) || record.supportedEndpoints.length !== 1) return undefined;
  if (record.supportedEndpoints[0] === '/responses') return 'responses';
  if (record.supportedEndpoints[0] === '/chat/completions') return 'completions';
  return getDecisionProtocol(record.supportedEndpoints[0]);
}

function getWireApiReflectFields(record) {
  const wireApi = getWireApi(record);
  return wireApi ? { wire_api: wireApi } : {};
}

function getVisionReflectFields(record) {
  const vision = record.capabilities?.supports?.vision;
  const limits = record.capabilities?.limits?.vision;
  const capabilities = {
    ...(typeof vision === 'boolean' ? { supports: { vision } } : {}),
    ...(limits && typeof limits === 'object' && !Array.isArray(limits)
      ? { limits: { vision: structuredClone(limits) } } : {}),
  };
  return Object.keys(capabilities).length > 0 ? { capabilities } : {};
}

function findRuntimeModel(provider, model, catalog = runtimeCatalog) {
  const records = catalog[provider];
  if (!records || !model) return null;
  const lower = model.toLowerCase();
  const exact = records.find(record => record.id.toLowerCase() === lower);
  if (exact) return exact;
  const canonical = canonicalizeModel(model);
  return records.find(record => canonicalizeModel(record.id) === canonical) || null;
}

function getRuntimePromotion(provider, model, catalog = runtimeCatalog, options = {}) {
  const isCapturedCatalog = captureTimes.has(catalog) || captureTimes.has(catalog?.[provider]);
  const promotionCatalog = isCapturedCatalog ? runtimeCatalog : catalog;
  const promotion = normalizePromotion(findRuntimeModel(provider, model, promotionCatalog)?.promotion);
  if (!promotion) return null;
  const now = (options.now || Date.now)();
  return {
    ...promotion,
    active: Number.isFinite(now) &&
      (promotion.startsAt === undefined || now >= promotionTimestamp(promotion.startsAt)) &&
      now < promotionTimestamp(promotion.endsAt),
  };
}

function getRuntimePricingFact(provider, model, catalog = runtimeCatalog, options = {}) {
  const record = findRuntimeModel(provider, model, catalog);
  if (record?.pricingError) throw new Error('pricing_resolution_invalid_tariff');
  if (!record?.pricing?.default) return null;
  const longContext = record.pricing.longContext;
  const threshold = record.pricing.default.threshold;
  const promotion = getRuntimePromotion(provider, model, catalog, options);
  return {
    source: 'provider', ...record.pricing, threshold: threshold || undefined,
    ...(promotion ? { metadata: { promotion } } : {}),
    defaultMetadata: getTierProvenance(record, 'default'),
    longMetadata: longContext ? getTierProvenance(record, 'longContext') : undefined,
  };
}

function resolveRuntimePricing(provider, model, inputTokens = 0, catalog = runtimeCatalog, options = {}) {
  return selectPricingFact(getRuntimePricingFact(provider, model, catalog, options), inputTokens);
}

function getRuntimeCatalogSnapshot(options = {}) {
  const now = (options.now || Date.now)();
  const snapshot = {};
  for (const [provider, records] of Object.entries(runtimeCatalog)) {
    snapshot[provider] = records.map(record => {
      const promotion = getRuntimePromotion(provider, record.id, runtimeCatalog, { now: () => now });
      return {
        id: record.id,
        source: record.source,
        observed_at: record.observedAt,
        ...(record.apiVersion ? { api_version: record.apiVersion } : {}),
        ...(record.pricingError ? { pricing_error: 'pricing_resolution_error' } : {}),
        ...getWireApiReflectFields(record),
        ...getVisionReflectFields(record),
        ...(Array.isArray(record.supportedEndpoints)
          ? { supported_endpoints: [...record.supportedEndpoints] } : {}),
        ...(record.pricing ? {
          pricing: {
            default: record.pricing.default,
            ...(record.pricing.longContext ? { long_context: record.pricing.longContext } : {}),
          },
        } : {}),
        ...(promotion ? {
          promotion: {
            discount_percent: promotion.discountPercent,
            ...(promotion.id !== undefined ? { id: promotion.id } : {}),
            ends_at: promotion.endsAt,
            ...(promotion.startsAt !== undefined ? { starts_at: promotion.startsAt } : {}),
            active: promotion.active,
            applied: false,
            banner: `${record.displayName || record.id}: ${promotion.discountPercent}% promotion ` +
              `(${promotion.active ? 'active' : 'inactive'})` +
              `${promotion.startsAt ? ` from ${promotion.startsAt}` : ''} until ${promotion.endsAt}. ` +
              'Canonical prices shown; discount not applied.',
          },
        } : {}),
      };
    });
  }
  return snapshot;
}

module.exports = {
  getRuntimePromotion,
  getRuntimePricingFact,
  canonicalizeModel,
  parseProviderModelMetadata,
  replaceRuntimeModels,
  clearRuntimeModels,
  getRuntimeModels,
  findRuntimeModel,
  resolveRuntimePricing,
  getRuntimePricingCaptureTime: (catalog, provider) =>
    captureTimes.get(catalog[provider]) ?? captureTimes.get(catalog) ?? Date.now(),
  captureRuntimePricing: () => {
    const snapshot = Object.fromEntries(Object.entries(runtimeCatalog).map(([provider, records]) =>
      [provider, records.map(record => ({
        ...structuredClone(record),
        ...(record.pricing ? { pricing: Object.fromEntries(Object.entries(record.pricing).map(([tier, prices]) =>
          [tier, exact.rates(prices)])) } : {}),
      }))]));
    const time = Date.now();
    captureTimes.set(snapshot, time);
    // Request routing merges backend captures while retaining their record arrays.
    for (const records of Object.values(snapshot)) captureTimes.set(records, time);
    return snapshot;
  },
  getRuntimeCatalogSnapshot,
  testHelpers: {
    normalizeCopilotPricing,
  },
};
