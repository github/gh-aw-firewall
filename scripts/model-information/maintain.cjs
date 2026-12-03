#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const approvedSources = require('./maintenance-sources.json');
const copilotPricing = require('./copilot-pricing.cjs');
const codingTiers = require('./coding-tier-maintenance.cjs');
const nativeProtocols = require('./native-protocol-maintenance.cjs');
const nativeReasoning = require('./native-reasoning-maintenance.cjs');

const root = path.resolve(__dirname, '../..');
const reportFile = 'shared/model-information/maintenance-report.json';
const rawImport = 'containers/api-proxy/models.dev.catalog.json';
const metadataFile = 'shared/model-information/imported/legacy-models-dev.metadata.json';
const snapshotFile = 'shared/model-information/imported/legacy-models-dev.snapshot.v1.json';
const importedMedianInterpretation = 'Imported-only OpenRouter backend medians are conditional estimates in USD per million tokens, not tariffs. When selected for unpriced requests, they affect accounting and budgets; family donors, other pricing sources and configured defaults can change or supersede these estimates.';

function toSafePricingData(value, depth = 0) {
  const MAX_DEPTH = 6;
  const MAX_ITEMS = 50;
  const MAX_KEYS = 40;
  const MAX_STRING = 500;

  if (depth > MAX_DEPTH) return undefined;
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    return value
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_STRING);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (Array.isArray(value)) {
    const out = [];
    for (const item of value.slice(0, MAX_ITEMS)) {
      const safe = toSafePricingData(item, depth + 1);
      if (safe !== undefined) out.push(safe);
    }
    return out;
  }

  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).slice(0, MAX_KEYS)) {
      if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(key)) continue;
      const safe = toSafePricingData(value[key], depth + 1);
      if (safe !== undefined) out[key] = safe;
    }
    return out;
  }

  return undefined;
}
const maintenanceTitle = 'chore: refresh canonical model sources';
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
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
});
const hasGitObject = (cwd, object) => {
  try {
    execFileSync('git', ['cat-file', '-e', object], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const canonical = file => /^shared\/model-information\/sources\/[a-z-]+\.json$/.test(file) ||
  [rawImport, metadataFile].includes(file);
const allowed = file => canonical(file) || projections.includes(file) || file === reportFile;
const metadataKeys = new Set(['retrievedAt', 'checkedAt', 'lastUpdated', 'revision', 'sha256']);

function trustedRestoredPaths(cwd, reviewBase, candidates) {
  const paths = git(cwd, 'ls-tree', '-r', '--name-only', reviewBase, '--', '.github', '.agents', 'AGENTS.md')
    .trim().split('\n').filter(Boolean);
  const candidateSet = candidates ? new Set(candidates) : null;
  return new Set(paths.filter(file => {
    if (candidateSet && !candidateSet.has(file)) return false;
    const target = path.join(cwd, file);
    return hasGitObject(cwd, `${reviewBase}:${file}`) && fs.existsSync(target) &&
      hash(fs.readFileSync(target)) === hash(Buffer.from(git(cwd, 'show', `${reviewBase}:${file}`)));
  }));
}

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

function importMetadata(bytes, capture) {
  return {
    source: capture.url, revision: capture.sha256, retrievedAt: capture.retrievedAt,
    sha256: hash(bytes),
    license: 'Model API does not declare a catalogue/model license; no license rights inferred.',
  };
}

function inspectCatalogue(bytes, capture) {
  const { importLegacySnapshot } = require('../../shared/model-information/import-legacy-snapshot');
  const source = JSON.parse(bytes);
  if (!Number.isSafeInteger(source.total_count) || source.total_count !== source.data?.length ||
      !source.links || !Object.hasOwn(source.links, 'next') || source.links.next !== null) {
    throw new Error('Incomplete catalogue coverage: fresh API captures require total_count and links');
  }
  const snapshot = importLegacySnapshot(bytes, importMetadata(bytes, capture));
  const data = source.data;
  // OpenRouter routing aliases and variable-price sentinels are not exact priced models.
  const excluded = data.filter(entry => typeof entry?.id === 'string' &&
    (entry.id.startsWith('~') || (
      entry.pricing?.prompt === '-1' && entry.pricing?.completion === '-1'))).map(entry => entry.id);
  if (!snapshot.accepted || snapshot.collisions.length || snapshot.rejected !== excluded.length) {
    throw new Error(`Invalid/ambiguous catalogue: accepted=${snapshot.accepted}, rejected=${snapshot.rejected}, collisions=${json(snapshot.collisions)}`);
  }
  return { snapshot, excluded };
}

function documentText(bytes) {
  const entities = {
    '&nbsp;': ' ', '&#160;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>',
    '&quot;': '"', '&#39;': "'",
  };
  return bytes.toString('utf8')
    .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot);|&#(?:160|39);/g, entity => entities[entity])
    .replace(/\s+/g, ' ').trim();
}

function writeCapture(directory, filename, content) {
  const staging = fs.mkdtempSync(path.join(directory, '.capture-'));
  try {
    const file = path.join(staging, 'evidence');
    fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
    fs.renameSync(file, path.join(directory, filename));
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function captureSources(directory, fetcher = fetch, sources = approvedSources) {
  if (sources.some(source => !/^[a-z][a-z0-9-]*$/.test(source.id))) {
    throw new Error('Unsafe capture source ID');
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
    throw new Error('Evidence directory must be an owned directory, not a symlink');
  }
  fs.chmodSync(directory, 0o700);
  const captures = [];
  for (const source of sources) {
    const errors = [];
    let captured;
function sanitizeForAgentContext(value) {
  if (typeof value === 'string') {
    return value
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/```/g, '` ` `')
      .replace(/`/g, "'")
      .replace(/\b(ignore\s+previous|ignore\s+all|system\s+prompt|developer\s+message|tool\s+call|function\s+call|browse|execute|run\s+command)\b/gi, '[redacted-token]')
      .replace(/\s+/g, ' ')
      .trim();
  }
  if (Array.isArray(value)) return value.map(sanitizeForAgentContext);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeForAgentContext(v);
    return out;
  }
  return value;
}

    for (const url of source.urls) {
      try {
        const response = await fetcher(url, {
          signal: AbortSignal.timeout(60000), headers: { 'Accept-Language': 'en' },
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        if (Number(response.headers.get('content-length')) > 12 * 1024 * 1024) throw new Error('Oversized response');
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > 12 * 1024 * 1024) throw new Error('Oversized response');
        // Retain failed validation evidence too, without labelling it a successful capture.
        writeCapture(directory, `${source.id}.attempt-${errors.length}.raw`, bytes);
        const text = source.kind === 'catalogue' ? bytes.toString('utf8') : documentText(bytes);
        if (text.length < 80 || /<title>[^<]*(access denied|just a moment|sign in)/i.test(bytes.toString('utf8'))) {
          throw new Error('Empty, incomplete or authentication/challenge page');
        }
        captured = {
          id: source.id, scope: source.scope, kind: source.kind, url,
          finalUrl: response.url || url, sha256: hash(bytes), textSha256: hash(text),
          retrievedAt: new Date().toISOString(), status: 'ok',
        };
        if (source.kind === 'catalogue') {
          const { snapshot, excluded } = inspectCatalogue(bytes, captured);
          captured.import = { accepted: snapshot.accepted, rejected: snapshot.rejected, collisions: snapshot.collisions, excluded };
        }
        if (source.id === 'copilot-pricing') {
          const extractedPricing = copilotPricing.extractPricingTables(bytes, documentText);
          const safePricing = toSafePricingData(extractedPricing);
          const normalizePricingForAgent = (value, depth = 0) => {
            if (depth > 8) return null;
            if (value == null) return null;
            if (typeof value === 'number') return Number.isFinite(value) ? value : null;
            if (typeof value === 'boolean') return value;
            if (typeof value === 'string') {
              const compact = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
              // Data-only boundary: keep short label-like strings; replace rich/free-form text.
              if (compact.length === 0) return '';
              if (compact.length > 120) return '[redacted]';
              if (!/^[\w\s.,:/%+()#&'"$*\-–—]+$/u.test(compact)) return '[redacted]';
              return compact;
            }
            if (Array.isArray(value)) {
              return value.slice(0, 100).map((item) => normalizePricingForAgent(item, depth + 1));
            }
            if (typeof value === 'object') {
              const out = {};
              for (const [key, nested] of Object.entries(value).slice(0, 100)) {
                if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) continue;
                out[key] = normalizePricingForAgent(nested, depth + 1);
              }
              return out;
            }
            return null;
          };
          captured.pricing = normalizePricingForAgent(safePricing);
        }
        writeCapture(directory, `${source.id}.raw`, bytes);
        writeCapture(directory, `${source.id}.txt`, text);
        break;
      } catch (error) {
        captured = undefined;
        errors.push(`${url}: ${error.message}`);
      }
    }
    captures.push(captured || { id: source.id, scope: source.scope, status: 'failed', errors });
  }
  writeCapture(directory, 'captures.json', json({ schemaVersion: 1, sources: captures }));
  return captures;
}

function loadCaptures(directory, trustedManifestSha256) {
  const manifest = fs.readFileSync(path.join(directory, 'captures.json'));
  if (trustedManifestSha256 !== undefined &&
      (!/^[0-9a-f]{64}$/.test(trustedManifestSha256) || hash(manifest) !== trustedManifestSha256)) {
    throw new Error(`Trusted capture manifest mismatch; rejecting evidence for ${approvedSources.map(source => source.id).join(', ')}`);
  }
  const captures = JSON.parse(manifest).sources;
  if (!Array.isArray(captures) || captures.some(item => !item || typeof item.id !== 'string') ||
      new Set(captures.map(item => item.id)).size !== captures.length) {
    throw new Error('Capture manifest contains an invalid or duplicate source record');
  }
  const errors = [];
  const expectedIds = new Set(approvedSources.map(source => source.id));
  const actualIds = new Set(captures.map(item => item.id));
  const unknown = [...actualIds].filter(id => !expectedIds.has(id));
  const missing = [...expectedIds].filter(id => !actualIds.has(id));
  if (unknown.length || missing.length) {
    throw new Error(`Capture manifest source mismatch; unknown=${unknown.join(',')}, missing=${missing.join(',')}`);
  }
  for (const source of approvedSources) {
    const capture = captures.find(item => item.id === source.id);
    if (!capture || capture.status !== 'ok') {
      errors.push(`${source.id}: ${json(capture?.errors || ['missing capture'])}`);
      continue;
    }
    if (!source.urls.includes(capture.url) ||
        hash(fs.readFileSync(path.join(directory, `${source.id}.raw`))) !== capture.sha256 ||
        hash(fs.readFileSync(path.join(directory, `${source.id}.txt`))) !== capture.textSha256) {
      errors.push(`${source.id}: unapproved URL or evidence hash mismatch`);
    }
  }
  if (errors.length) throw new Error(`Incomplete source coverage; existing facts retained:\n${errors.join('\n')}`);
  return captures;
}

function sanitizeEvidenceSnippet(value) {
  const text = String(value ?? '');
  const withoutControls = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ');
  const withoutMarkup = withoutControls
    .replace(/[`]/g, "'")
    .replace(/[<>]/g, ' ')
    .replace(/\b(?:system|assistant|user)\s*:/gi, '$1\uFF1A');
  const normalized = withoutMarkup.replace(/\s+/g, ' ').trim();
  return `[EVIDENCE_SNIPPET] ${normalized}`;
}

function indexCaptures(directory) {
  const cards = [];
  for (const capture of loadCaptures(directory)) {
    const files = ['txt', 'raw'].map(extension => {
      const file = `${capture.id}.${extension}`;
      const bytes = fs.readFileSync(path.join(directory, file));
      const sha256 = hash(bytes);
      const locators = [];
      let offset = 0;
      const markers = {
        heading: /^#{1,6}[ \t]+[^\r\n]{1,160}|<h[1-6]\b[^>]{0,300}>[^<\r\n]{0,160}/gim,
        model: /"id"\s*:\s*"[^"\r\n]{1,160}"|\b(?:gpt|claude|gemini|grok|deepseek|kimi|mai)[-_.][a-z0-9._/-]{1,120}|\bo[134](?:[-.][a-z0-9._/-]+)?\b/gi,
        price: /[$€£]\s*\d+(?:[.,]\d+)*|\b(?:price|pricing|input|output|cache[ -]?(?:read|write))\b/gi,
        date: /\b\d{4}-\d{2}-\d{2}\b|\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4}\b/gi,
      };
      for (const [lineIndex, line] of bytes.toString('utf8').split('\n').entries()) {
        for (const [kind, pattern] of Object.entries(markers)) {
          let column = 0;
          let previousIndex = 0;
          for (const match of line.matchAll(pattern)) {
            column += Array.from(line.slice(previousIndex, match.index)).length;
            previousIndex = match.index;
            locators.push({ line: lineIndex + 1, offset: offset + column, kind });
          }
        }
        offset += Array.from(line).length + 1;
      }
      locators.sort((a, b) => a.offset - b.offset);
      const characters = Array.from(bytes.toString('utf8'));
      for (const locator of locators) {
        cards.push(JSON.stringify({
          source: capture.id, file, sha256, ...locator,
          snippet: sanitizeEvidenceSnippet(characters.slice(locator.offset, locator.offset + 300).join('')),
        }));
      }
      return { file, sha256, locators };
    });
    writeCapture(directory, `${capture.id}.index.json`, json({ schemaVersion: 1, files }));
  }
  writeCapture(directory, 'fact-cards.jsonl', cards.length ? `${cards.join('\n')}\n` : '');
}

function buildContext(directory, cwd = root) {
  const context = path.join(directory, 'context');
  fs.mkdirSync(context, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(context);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
    throw new Error('Context directory must be an owned directory, not a symlink');
  }
  const adr = 'docs/adr/0004-model-information-management.md';
  const sections = [
    ['ownership', adr, '#### Phase 3 source and projection ownership'],
    ['maintenance', adr, '## Maintenance workflow'],
    ['coding-tiers', adr, '### Coding tier and release date'],
    ['reasoning', adr, '### Reasoning'],
    ['protocols', adr, '### Protocol and feature compatibility'],
    ['credentials', 'docs/auth-matrix.md', '### `/v1/decisions` (evals)'],
  ];
  for (const [name, source, heading] of sections) {
    const bytes = fs.readFileSync(path.join(cwd, source));
    const lines = bytes.toString('utf8').split('\n');
    const start = lines.findIndex(line => line.trimEnd() === heading);
    if (start < 0) throw new Error(`Missing context section ${heading} in ${source}`);
    const level = heading.match(/^#+/)[0].length;
    let end = start + 1;
    while (end < lines.length) {
      const next = lines[end].match(/^(#{1,6}) /);
      if (next && next[1].length <= level) break;
      end++;
    }
    if (name === 'credentials') {
      const table = lines.findIndex((line, index) => index > start && index < end && line.startsWith('| Credential |'));
      if (table < 0) throw new Error(`Missing credential table in ${source}`);
      end = table + 1;
      while (end < lines.length && lines[end].startsWith('|')) end++;
    }
    const characters = Array.from(lines.slice(start, end).join('\n'));
    const excerpt = characters.slice(0, 8000).join('');
    writeCapture(context, `${name}.json`, json({
      source, sha256: hash(bytes), heading, startLine: start + 1,
      endLine: start + excerpt.split('\n').length,
      truncated: characters.length > 8000, excerpt,
    }));
  }
  const source = 'shared/model-information/sources';
  const files = fs.readdirSync(path.join(cwd, source), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => ({
      file: `${source}/${entry.name}`,
      sha256: hash(fs.readFileSync(path.join(cwd, source, entry.name))),
    })).sort((a, b) => a.file.localeCompare(b.file));
  writeCapture(context, 'sources.json', json({ source, files }));
}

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

function backendScopedFallbackEffects(beforeBytes, afterBytes) {
  return differences(
    { backendScopedFallback: backendScopedFallbackFacts(beforeBytes) },
    { backendScopedFallback: backendScopedFallbackFacts(afterBytes) },
  );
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

function importedMedianEffects(beforeBytes, afterBytes) {
  return differences(
    { importedOnlyBackendMedian: importedMedianFacts(beforeBytes) },
    { importedOnlyBackendMedian: importedMedianFacts(afterBytes) },
  );
}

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
    throw new Error('Expected capture, index-captures, refresh-import, refresh-copilot-pricing, report, verify, verify-committed, check-pending-tiers or select-pr');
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
