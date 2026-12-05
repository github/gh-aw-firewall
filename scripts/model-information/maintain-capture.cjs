'use strict';

const fs = require('node:fs');
const path = require('node:path');
const approvedSources = require('./maintenance-sources.json');
const copilotPricing = require('./copilot-pricing.cjs');
const { root, hash, json } = require('./maintain-shared.cjs');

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
      for (const locator of locators) {
        cards.push(JSON.stringify({ source: capture.id, file, sha256, ...locator }));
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

module.exports = {
  captureSources, loadCaptures, indexCaptures, buildContext,
  importMetadata, inspectCatalogue, documentText, writeCapture,
};
