import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const { captureSources, loadCaptures, inspectCatalogue, hash, json } = require('./maintain.cjs');
const { sourceFiles: copilotFiles } = require('./copilot-pricing.cjs');
const tiers = require('./coding-tier-maintenance.cjs');

export const root = path.resolve(__dirname, '../..');
export const fixtureDirectory = path.join(__dirname, 'fixtures');
export const realPricing = fs.readFileSync(path.join(fixtureDirectory, 'copilot-pricing-2026-11-06.html'));
export const realModels = fs.readFileSync(path.join(fixtureDirectory, 'copilot-models-2026-11-06.html'));
export const rawFile = 'containers/api-proxy/models.dev.catalog.json';
export const metadataFile = 'shared/model-information/imported/legacy-models-dev.metadata.json';
export const snapshotFile = 'shared/model-information/imported/legacy-models-dev.snapshot.v1.json';
export const targetFile = 'shared/model-information/sources/target.json';
export const fixtureEvidence = [{ url: 'https://github.blog/changelog/', quote: 'Previously reviewed fixture evidence for the product line.' }];
export const undatedKimi = { lookupId: 'kimi-k3', codingTier: 'standard', vendor: 'moonshot-ai', evidence: fixtureEvidence };
export const quote = 'Exact model fixture supports low and high effort with a context limit of 128000 tokens.';
export const priced = (id = 'openai/fixture', prompt = '0.000001') => ({
  id, pricing: { prompt, completion: '0.000002' },
});
export const catalog = (entries: unknown[] = [priced()]) =>
  Buffer.from(JSON.stringify({ data: entries, total_count: entries.length, links: { next: null } }));
export const write = (cwd: string, file: string, bytes: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), bytes);
};
export const copyLegacyPricing = (cwd: string) => {
  const proxy = path.join(cwd, 'containers/api-proxy');
  fs.mkdirSync(proxy, { recursive: true });
  fs.copyFileSync(path.join(root, 'containers/api-proxy/ai-credits-pricing.js'),
    path.join(proxy, 'ai-credits-pricing.js'));
};
export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
export const fakeFetch = (bytes = catalog(), pricing = realPricing) => async (url: string) => new Response(
  url.includes('openrouter.ai') ? bytes : url.includes('models-and-pricing') ? pricing
    : url.includes('/supported-models') ? realModels : `<html><body>${quote}</body></html>`,
  { status: 200 },
);

export const createMaintenanceFixture = () => {
  let cwd: string;
  let evidence: string;
  let trustedEnvironment: Record<string, string | undefined>;
  beforeEach(async () => {
    trustedEnvironment = Object.fromEntries(
      ['TRUSTED_MAINTENANCE_BASE', 'TRUSTED_REVIEW_BASE', 'TRUSTED_VALIDATION_FILES']
        .map(key => [key, process.env[key]]),
    );
    for (const key of Object.keys(trustedEnvironment)) delete process.env[key];
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-model-maintenance-'));
    evidence = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-model-evidence-'));
    await captureSources(evidence, fakeFetch());
    const capture = loadCaptures(evidence).find((item: { id: string }) => item.id === 'openrouter-models');
    const snapshot = inspectCatalogue(catalog(), capture).snapshot;
    const metadata = Object.fromEntries(
      ['source', 'revision', 'retrievedAt', 'sha256', 'license'].map(key => [key, snapshot[key]]),
    );
    write(cwd, rawFile, catalog());
    write(cwd, metadataFile, json(metadata));
    write(cwd, snapshotFile, json(snapshot));
    write(cwd, targetFile, json({ provenance: { confidence: 'verified', at: '2026-10-01T00:00:00Z' }, routing: [{ id: 'fixture', efforts: ['low'], context: 64000 }] }));
    for (const file of copilotFiles) write(cwd, file, json({ models: [] }));
    write(cwd, 'shared/model-information/sources/mapping.json', json({
      mapping: { providers: { openai: { models: [] }, anthropic: { models: [] } } },
    }));
    write(cwd, 'shared/model-information/sources/native-protocols.json', json({
      schemaVersion: 1,
      provenance: { authority: 'maintained', source: 'offline fixture', revision: 'fixture', at: '2026-11-10T00:00:00Z', confidence: 'verified' },
      models: [],
    }));
    write(cwd, tiers.file, json({ schemaVersion: 1, provenance: { authority: 'maintained', source: 'offline fixture',
      at: '2026-11-10T00:00:00Z', confidence: 'verified' }, entries: [
      ['gemini-3-8-flash', 'google'],
      ['gemini-4-argon', 'google'],
      ['gpt-6-1-sol', 'openai'],
      ['gpt-6-1-terra', 'openai'],
      ['mai-code-1-1-flash', 'microsoft'],
    ].map(([lookupId, vendor]) => ({ lookupId, codingTier: 'lightweight', releaseDate: '2026-11-01', vendor, evidence: fixtureEvidence })) }));
    git(cwd, 'init', '--quiet');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'fixture');
    fs.writeFileSync(path.join(evidence, 'base-revision'), git(cwd, 'rev-parse', 'HEAD'));
    fs.writeFileSync(path.join(evidence, 'review-base-revision'), git(cwd, 'rev-parse', 'HEAD'));
  });
  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(evidence, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    for (const [key, value] of Object.entries(trustedEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const commitBaseline = () => {
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'tier fixtures');
    for (const name of ['base-revision', 'review-base-revision']) {
      fs.writeFileSync(path.join(evidence, name), git(cwd, 'rev-parse', 'HEAD'));
    }
  };

  return {
    get cwd() { return cwd; },
    get evidence() { return evidence; },
    commitBaseline,
  };
};

export const propose = (cwd: string, evidence: string) => {
  const before = Buffer.from(git(cwd, 'show', `HEAD:${targetFile}`));
  const after = fs.readFileSync(path.join(cwd, targetFile));
  fs.writeFileSync(path.join(evidence, 'proposal.json'), json({ changes: [{
    file: targetFile, beforeSha256: hash(before), afterSha256: hash(after),
    scope: 'OpenAI native fixture model only', summary: 'Documented effort/context drift',
    evidence: [{ source: 'openai-models', quote }],
  }] }));
};
