import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const {
  captureSources, loadCaptures, refreshImport, proposeCopilotPricing, buildReport, selectPullRequest, checkPendingTierFacts,
  reviewReasons, differences, inspectCatalogue, documentText, hash, json, facts,
  catalogueFacts, runtimeResolutionFacts, backendScopedFallbackFacts, backendScopedFallbackEffects,
  importedMedianFacts, importedMedianEffects,
  verifyCommittedTree,
  projections,
} = require('./maintain.cjs');
const sources = require('./maintenance-sources.json');
const { verifyProposal, writeTierSummary } = require('./verify-proposal.cjs');
const { sourceFiles: copilotFiles, extractPricingTables } = require('./copilot-pricing.cjs');
const root = path.resolve(__dirname, '../..');
const fixtureDirectory = path.join(__dirname, 'fixtures');
const realPricing = fs.readFileSync(path.join(fixtureDirectory, 'copilot-pricing-2026-11-06.html'));
const realModels = fs.readFileSync(path.join(fixtureDirectory, 'copilot-models-2026-11-06.html'));
const negativePricing = JSON.parse(fs.readFileSync(path.join(fixtureDirectory, 'copilot-pricing-negative.v1.json'), 'utf8'));
const rawFile = 'containers/api-proxy/models.dev.catalog.json';
const metadataFile = 'shared/model-information/imported/legacy-models-dev.metadata.json';
const snapshotFile = 'shared/model-information/imported/legacy-models-dev.snapshot.v1.json';
const targetFile = 'shared/model-information/sources/target.json';
const tiers = require('./coding-tier-maintenance.cjs');
const fixtureEvidence = [{ url: 'https://github.blog/changelog/', quote: 'Previously reviewed fixture evidence for the product line.' }];
const undatedKimi = { lookupId: 'kimi-k3', codingTier: 'standard', evidence: fixtureEvidence };
const quote = 'Exact model fixture supports low and high effort with a context limit of 128000 tokens.';
const priced = (id = 'openai/fixture', prompt = '0.000001') => ({
  id, pricing: { prompt, completion: '0.000002' },
});
const catalog = (entries: unknown[] = [priced()]) =>
  Buffer.from(JSON.stringify({ data: entries, total_count: entries.length, links: { next: null } }));
const write = (cwd: string, file: string, bytes: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), bytes);
};
const copyLegacyPricing = (cwd: string) => {
  const proxy = path.join(cwd, 'containers/api-proxy');
  fs.mkdirSync(proxy, { recursive: true });
  fs.copyFileSync(path.join(root, 'containers/api-proxy/ai-credits-pricing.js'),
    path.join(proxy, 'ai-credits-pricing.js'));
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const fakeFetch = (bytes = catalog(), pricing = realPricing) => async (url: string) => new Response(
  url.includes('openrouter.ai') ? bytes : url.includes('models-and-pricing') ? pricing
    : url.includes('/supported-models') ? realModels : `<html><body>${quote}</body></html>`,
  { status: 200 },
);

describe('offline scheduled source maintenance', () => {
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
      'gemini-3-8-flash', 'gemini-4-argon', 'gpt-6-1-sol', 'gpt-6-1-terra', 'mai-code-1-1-flash',
    ].map(lookupId => ({ lookupId, codingTier: 'lightweight', releaseDate: '2026-11-01', evidence: fixtureEvidence })) }));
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

  const propose = (cwd: string, evidence: string) => {
    const before = Buffer.from(git(cwd, 'show', `HEAD:${targetFile}`));
    const after = fs.readFileSync(path.join(cwd, targetFile));
    fs.writeFileSync(path.join(evidence, 'proposal.json'), json({ changes: [{
      file: targetFile, beforeSha256: hash(before), afterSha256: hash(after),
      scope: 'OpenAI native fixture model only', summary: 'Documented effort/context drift',
      evidence: [{ source: 'openai-models', quote }],
    }] }));
  };

  const commitBaseline = () => {
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'tier fixtures');
    for (const name of ['base-revision', 'review-base-revision']) {
      fs.writeFileSync(path.join(evidence, name), git(cwd, 'rev-parse', 'HEAD'));
    }
  };

  it('discovers exact native protocol records and supported Copilot IDs outside the seed, not mapping-only patterns or Decisions-only choices', () => {
    write(cwd, 'shared/model-information/sources/mapping.json', json({ mapping: { providers: {
      openai: { models: [
        { patterns: ['fixture-*'], routingPatterns: ['fixture-1.0'], endpoints: ['responses'] },
        { patterns: ['fixture-decisions'], endpoints: ['decisions'] },
      ] }, anthropic: { models: [] },
    } } }));
    write(cwd, 'shared/model-information/sources/native-protocols.json', json({ models: [
      {
        identity: { key: 'openai/fixture-exact', provider: 'openai', rawId: 'fixture-exact', lookupId: 'fixture-exact' },
        modelType: 'completion',
        lifecycle: { status: 'active' },
        provenance: { authority: 'maintained' },
        protocols: [{ protocol: 'responses', support: { state: 'supported' } }],
      },
    ] }));
    write(cwd, copilotFiles[0], json({ models: [{ identity: { provider: 'copilot', lookupId: 'new-copilot' }, modelType: 'completion',
      lifecycle: { status: 'active' }, availability: [{ scope: { provider: 'copilot', channel: 'copilot-cli' },
        fact: { state: 'supported' } }] }] }));
    expect(tiers.coverage(cwd, evidence, documentText)).toEqual([
      { lookupId: 'fixture-exact', missing: ['codingTier', 'releaseDate'] },
      { lookupId: 'new-copilot', missing: ['codingTier', 'releaseDate'] },
    ]);
  });

  it('validates provider-scoped quoted evidence for native-protocols.json and rejects cross-provider or wildcard facts', async () => {
    const nativeProtocols = require('./native-protocol-maintenance.cjs');
    const openaiUrl = sources.find((item: { id: string }) => item.id === 'openai-models').urls[0];
    const anthropicUrl = sources.find((item: { id: string }) => item.id === 'anthropic-models').urls[0];
    const openaiReasoningUrl = sources.find((item: { id: string }) => item.id === 'openai-reasoning').urls[0];
    const openaiQuote = 'Model ID gpt-6.2-sol supports the OpenAI Responses API and Chat Completions API endpoints.';
    const openaiToolQuote = 'Model ID gpt-6.2-sol supports tool calling on the OpenAI Responses API.';
    const openaiChatUnsupportedQuote = 'Model ID gpt-6.2-sol does not support tool calling on Chat Completions; use Responses.';
    const siblingToolQuote = 'Model ID gpt-6.2-astra supports tool calling on the OpenAI Responses API.';
    const openaiLunaQuote = 'Model ID gpt-6-luna supports Responses and function calling on the OpenAI API.';
    const anthropicQuote = 'Claude API ID claude-sonnet-5-5 is served on the Anthropic Messages API with tool use support.';
    const copilotQuote = 'GitHub Copilot lists gpt-6.2-sol on its supported models reference page for Copilot clients.';
    await captureSources(evidence, async (address: string) => {
      if (address === openaiUrl) return new Response(`<html><body>${openaiQuote} ${openaiToolQuote} ${siblingToolQuote} ${openaiLunaQuote}</body></html>`);
      if (address === openaiReasoningUrl) return new Response(`<html><body>${openaiChatUnsupportedQuote}</body></html>`);
      if (address === anthropicUrl) return new Response(`<html><body>${anthropicQuote}</body></html>`);
      if (address.includes('/supported-models')) return new Response(`${realModels.toString('utf8')}\n<p>${copilotQuote}</p>`);
      return fakeFetch()(address);
    });
    const baseDoc = {
      schemaVersion: 1,
      provenance: { authority: 'maintained', source: openaiUrl, revision: 'base', at: '2026-11-10T00:00:00Z', confidence: 'verified' },
      models: [],
    };
    write(cwd, nativeProtocols.file, json(baseDoc));
    commitBaseline();

    const before = fs.readFileSync(path.join(cwd, nativeProtocols.file));
    const captures = loadCaptures(evidence);
    const openaiCapture = captures.find((item: { id: string }) => item.id === 'openai-models');
    const openaiReasoningCapture = captures.find((item: { id: string }) => item.id === 'openai-reasoning');
    const anthropicCapture = captures.find((item: { id: string }) => item.id === 'anthropic-models');
    const prov = (sourceUrl: string, revision: string) => ({
      authority: 'maintained', source: sourceUrl, revision, at: '2026-11-27T00:00:00Z', confidence: 'verified',
    });
    const afterDoc = {
      ...baseDoc,
      models: [
        {
          schemaVersion: 1,
          identity: { key: 'openai/gpt-6.2-sol', provider: 'openai', rawId: 'gpt-6.2-sol', lookupId: 'gpt-6-2-sol' },
          lifecycle: { status: 'active' },
          modelType: 'completion',
          provenance: prov(openaiUrl, openaiCapture.sha256),
          protocols: [{
            protocol: 'responses',
            support: { state: 'supported', provenance: prov(openaiUrl, openaiCapture.sha256) },
            features: { tool_calls: { state: 'supported', provenance: prov(openaiUrl, openaiCapture.sha256) } },
          }],
        },
        {
          schemaVersion: 1,
          identity: { key: 'anthropic/claude-sonnet-5-5', provider: 'anthropic', rawId: 'claude-sonnet-5-5', lookupId: 'claude-sonnet-5-5' },
          lifecycle: { status: 'active' },
          modelType: 'completion',
          provenance: prov(anthropicUrl, anthropicCapture.sha256),
          protocols: [{
            protocol: 'messages',
            support: { state: 'supported', provenance: prov(anthropicUrl, anthropicCapture.sha256) },
            features: { tool_calls: { state: 'supported', provenance: prov(anthropicUrl, anthropicCapture.sha256) } },
          }],
        },
      ],
    };
    const validEvidence = [
      { source: 'openai-models', url: openaiUrl, model: 'openai/gpt-6.2-sol', protocol: 'responses', after: 'supported', quote: openaiQuote },
      { source: 'openai-models', url: openaiUrl, model: 'openai/gpt-6.2-sol', protocol: 'responses', feature: 'tool_calls', after: 'supported', quote: openaiToolQuote },
      { source: 'anthropic-models', url: anthropicUrl, model: 'anthropic/claude-sonnet-5-5', protocol: 'messages', after: 'supported', quote: anthropicQuote },
      { source: 'anthropic-models', url: anthropicUrl, model: 'anthropic/claude-sonnet-5-5', protocol: 'messages', feature: 'tool_calls', after: 'supported', quote: anthropicQuote },
    ];
    const install = (doc: unknown, receiptEvidence: unknown[], baseBytes = before) => {
      const nextBytes = json(doc);
      write(cwd, nativeProtocols.file, nextBytes);
      write(evidence, 'proposal.json', json({
        changes: [{
          file: nativeProtocols.file,
          scope: 'OpenAI and Anthropic native exact protocol facts',
          summary: 'Update verified native protocol facts',
          beforeSha256: hash(baseBytes),
          afterSha256: hash(nextBytes),
          evidence: receiptEvidence,
        }],
      }));
    };

    // Reject a new supported agent protocol missing features.tool_calls.
    const missingToolCallsDoc: any = structuredClone(afterDoc);
    delete missingToolCallsDoc.models[0].protocols[0].features;
    install(missingToolCallsDoc, [validEvidence[0], validEvidence[2], validEvidence[3]]);
    expect(() => buildReport(cwd, evidence)).toThrow('requires a features.tool_calls fact');

    // Reject a missing feature: 'tool_calls' receipt even when protocol support is cited.
    install(afterDoc, [validEvidence[0], validEvidence[2], validEvidence[3]]);
    expect(() => buildReport(cwd, evidence)).toThrow('missing provider-qualified tool_calls evidence for responses');

    // Reject a tool_calls quote that names a sibling model instead of the exact model ID.
    install(afterDoc, [
      validEvidence[0],
      { ...validEvidence[1], quote: siblingToolQuote },
      validEvidence[2],
      validEvidence[3],
    ]);
    expect(() => buildReport(cwd, evidence)).toThrow('captured tool_calls evidence quote must name gpt-6.2-sol');

    // Reject a protocol-only quote that does not mention tool or function calling support.
    install(afterDoc, [
      validEvidence[0],
      { ...validEvidence[1], quote: openaiQuote },
      validEvidence[2],
      validEvidence[3],
    ]);
    expect(() => buildReport(cwd, evidence)).toThrow('captured tool_calls evidence quote must state tool or function calling support');

    // Reject Copilot citation for an OpenAI native protocol fact.
    install(afterDoc, [
      { source: 'copilot-models', url: sources.find((item: { id: string }) => item.id === 'copilot-models').urls[0], model: 'openai/gpt-6.2-sol', protocol: 'responses', after: 'supported', quote: copilotQuote },
      validEvidence[1],
      validEvidence[2],
      validEvidence[3],
    ]);
    expect(() => buildReport(cwd, evidence)).toThrow('not an approved openai protocol evidence source');

    // Reject Decisions-only source for an OpenAI agent endpoint change.
    const decisionsSdkUrl = sources.find((item: { id: string }) => item.id === 'openai-decisions-sdk').urls[0];
    install(afterDoc, [
      { source: 'openai-decisions-sdk', url: decisionsSdkUrl, model: 'openai/gpt-6.2-sol', protocol: 'responses', after: 'supported', quote },
      validEvidence[1],
      validEvidence[2],
      validEvidence[3],
    ]);
    expect(() => buildReport(cwd, evidence)).toThrow('not an approved openai protocol evidence source');

    // Reject cross-provider Anthropic citation for an OpenAI model.
    install(afterDoc, [
      { source: 'anthropic-models', url: anthropicUrl, model: 'openai/gpt-6.2-sol', protocol: 'responses', after: 'supported', quote: anthropicQuote },
      validEvidence[1],
      validEvidence[2],
      validEvidence[3],
    ]);
    expect(() => buildReport(cwd, evidence)).toThrow('not an approved openai protocol evidence source');

    // Reject receipt missing required captured URL or stored provenance mismatch.
    install(afterDoc, [
      { source: 'openai-models', model: 'openai/gpt-6.2-sol', protocol: 'responses', after: 'supported', quote: openaiQuote },
      validEvidence[1],
      validEvidence[2],
      validEvidence[3],
    ]);
    expect(() => buildReport(cwd, evidence)).toThrow('native protocol receipt URL must match captured');

    const staleProvDoc = structuredClone(afterDoc);
    staleProvDoc.models[0].protocols[0].support.provenance.revision = 'stale-revision';
    install(staleProvDoc, validEvidence);
    expect(() => buildReport(cwd, evidence)).toThrow('stored provenance for responses must match captured source URL and revision');

    // Reject wildcard model ID in native-protocols.json.
    const wildcardDoc = {
      ...baseDoc,
      models: [{
        schemaVersion: 1,
        identity: { key: 'openai/gpt-6*', provider: 'openai', rawId: 'gpt-6*', lookupId: 'gpt-6*' },
        lifecycle: { status: 'active' },
        modelType: 'completion',
        provenance: prov(openaiUrl, openaiCapture.sha256),
        protocols: [{
          protocol: 'responses',
          support: { state: 'supported', provenance: prov(openaiUrl, openaiCapture.sha256) },
          features: { tool_calls: { state: 'supported', provenance: prov(openaiUrl, openaiCapture.sha256) } },
        }],
      }],
    };
    install(wildcardDoc, [
      { source: 'openai-models', url: openaiUrl, model: 'openai/gpt-6*', protocol: 'responses', after: 'supported', quote: openaiQuote },
    ]);
    expect(() => buildReport(cwd, evidence)).toThrow('expected exact provider-qualified model ID');

    // Accept provider-approved quoted evidence for both OpenAI and Anthropic (including openai-reasoning for tool_calls).
    const withChatUnsupported: any = structuredClone(afterDoc);
    withChatUnsupported.models[0].protocols.push({
      protocol: 'chat_completions',
      support: { state: 'supported', provenance: prov(openaiUrl, openaiCapture.sha256) },
      features: { tool_calls: { state: 'unsupported', provenance: prov(openaiReasoningUrl, openaiReasoningCapture.sha256) } },
    });
    install(withChatUnsupported, [
      ...validEvidence,
      { source: 'openai-models', url: openaiUrl, model: 'openai/gpt-6.2-sol', protocol: 'chat_completions', after: 'supported', quote: openaiQuote },
      { source: 'openai-reasoning', url: openaiReasoningUrl, model: 'openai/gpt-6.2-sol', protocol: 'chat_completions', feature: 'tool_calls', after: 'unsupported', quote: openaiChatUnsupportedQuote },
    ]);
    const report = buildReport(cwd, evidence);
    expect(report.changes).toHaveLength(1);
    expect(report.changes[0].file).toBe(nativeProtocols.file);
    expect(report.pendingNativeProtocolFacts.find((item: any) => item.protocol === 'chat_completions')).toMatchObject({
      model: 'openai/gpt-6.2-sol',
      protocol: 'chat_completions',
      after: 'supported',
      toolCallsAfter: 'unsupported',
      toolCallsEvidence: [{ source: 'openai-reasoning', url: openaiReasoningUrl, quote: openaiChatUnsupportedQuote, sha256: openaiReasoningCapture.sha256 }],
    });

    // Reject same-state provenance tampering bundled alongside another valid protocol edit.
    write(cwd, nativeProtocols.file, json(afterDoc));
    commitBaseline();
    const tamperedBefore = fs.readFileSync(path.join(cwd, nativeProtocols.file));
    const tamperedAfter = structuredClone(afterDoc);
    tamperedAfter.models[1].protocols[0].support.provenance = prov(
      sources.find((item: { id: string }) => item.id === 'copilot-models').urls[0],
      'tampered-rev',
    );
    tamperedAfter.models[0].protocols.push({
      protocol: 'chat_completions',
      support: { state: 'supported', provenance: prov(openaiUrl, openaiCapture.sha256) },
      features: { tool_calls: { state: 'unsupported', provenance: prov(openaiReasoningUrl, openaiReasoningCapture.sha256) } },
    });
    install(tamperedAfter, [
      { source: 'openai-models', url: openaiUrl, model: 'openai/gpt-6.2-sol', protocol: 'chat_completions', after: 'supported', quote: openaiQuote },
      { source: 'openai-reasoning', url: openaiReasoningUrl, model: 'openai/gpt-6.2-sol', protocol: 'chat_completions', feature: 'tool_calls', after: 'unsupported', quote: openaiChatUnsupportedQuote },
    ], tamperedBefore);
    expect(() => buildReport(cwd, evidence)).toThrow('missing provider-qualified evidence for messages');

    // Reject same-state protocol feature edits citing another provider or carrying foreign feature provenance.
    const featureAfter: any = structuredClone(afterDoc);
    featureAfter.models[1].protocols[0].features = {
      tool_calls: { state: 'conditional', condition: 'beta header required', provenance: prov(anthropicUrl, anthropicCapture.sha256) },
    };
    install(featureAfter, [{
      source: 'openai-models', url: openaiUrl, model: 'anthropic/claude-sonnet-5-5',
      protocol: 'messages', feature: 'tool_calls', after: 'conditional', quote: openaiQuote,
    }], tamperedBefore);
    expect(() => buildReport(cwd, evidence)).toThrow('not an approved anthropic protocol evidence source');

    // Reject feature carrying Copilot provenance even when parent support.provenance matches Anthropic capture.
    const foreignFeature: any = structuredClone(afterDoc);
    foreignFeature.models[1].protocols[0].features = {
      tool_calls: {
        state: 'conditional',
        condition: 'beta header required',
        provenance: prov(sources.find((item: { id: string }) => item.id === 'copilot-models').urls[0], 'foreign-rev'),
      },
    };
    install(foreignFeature, [{
      source: 'anthropic-models', url: anthropicUrl, model: 'anthropic/claude-sonnet-5-5',
      protocol: 'messages', feature: 'tool_calls', after: 'conditional', quote: anthropicQuote,
    }], tamperedBefore);
    expect(() => buildReport(cwd, evidence)).toThrow('stored provenance for messages feature tool_calls must match captured source URL and revision');

    // Accept a feature-only edit with matching Anthropic feature provenance even when unchanged support keeps an older revision.
    const olderSupportDoc: any = structuredClone(afterDoc);
    olderSupportDoc.models[1].protocols[0].support.provenance.revision = 'prior-reviewed-rev';
    write(cwd, nativeProtocols.file, json(olderSupportDoc));
    commitBaseline();
    const olderBefore = fs.readFileSync(path.join(cwd, nativeProtocols.file));
    const validFeatureOnly: any = structuredClone(olderSupportDoc);
    validFeatureOnly.models[1].protocols[0].features = {
      tool_calls: { state: 'conditional', condition: 'strict tool schema mode', provenance: prov(anthropicUrl, anthropicCapture.sha256) },
    };
    install(validFeatureOnly, [{
      source: 'anthropic-models', url: anthropicUrl, model: 'anthropic/claude-sonnet-5-5',
      protocol: 'messages', feature: 'tool_calls', after: 'conditional', quote: anthropicQuote,
    }], olderBefore);
    expect(buildReport(cwd, evidence).changes[0].file).toBe(nativeProtocols.file);

    // Carry verified pending native protocol receipts forward across a subsequent unrelated refresh on the same PR.
    write(cwd, nativeProtocols.file, json(baseDoc));
    commitBaseline();
    const pendingReviewBase = git(cwd, 'rev-parse', 'HEAD').trim();
    const pendingBefore = fs.readFileSync(path.join(cwd, nativeProtocols.file));
    install(afterDoc, validEvidence, pendingBefore);
    const firstPendingReport = buildReport(cwd, evidence);
    expect(firstPendingReport.pendingNativeProtocolFacts).toHaveLength(2);
    write(cwd, 'shared/model-information/maintenance-report.json', json(firstPendingReport));
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'pending native protocol edit');
    write(evidence, 'base-revision', git(cwd, 'rev-parse', 'HEAD'));
    const targetBefore = Buffer.from(git(cwd, 'show', `HEAD:${targetFile}`));
    const targetData = JSON.parse(fs.readFileSync(path.join(cwd, targetFile), 'utf8'));
    targetData.routing[0].context = 256000;
    const targetAfter = json(targetData);
    write(cwd, targetFile, targetAfter);
    write(evidence, 'proposal.json', json({ changes: [{
      file: targetFile, beforeSha256: hash(targetBefore), afterSha256: hash(targetAfter),
      scope: 'OpenAI native fixture model only', summary: 'Documented context drift',
      evidence: [{ source: 'openai-models', quote: openaiQuote }],
    }] }));
    const secondPendingReport = buildReport(cwd, evidence);
    expect(secondPendingReport.pendingNativeProtocolFacts).toEqual(firstPendingReport.pendingNativeProtocolFacts);
    expect(() => checkPendingTierFacts(cwd, 'HEAD', pendingReviewBase)).not.toThrow();

    // Update tool_calls on the same pending protocol with a distinct capture and verify receipts stay separated and enforced.
    const anthropicFeatureQuote = 'Claude API ID claude-sonnet-5-5 supports conditional tool_calls on the Anthropic Messages API.';
    await captureSources(evidence, async (address: string) => {
      if (address === openaiUrl) return new Response(`<html><body>${openaiQuote} ${openaiToolQuote} ${openaiLunaQuote}</body></html>`);
      if (address === openaiReasoningUrl) return new Response(`<html><body>${openaiChatUnsupportedQuote}</body></html>`);
      if (address === anthropicUrl) return new Response(`<html><body>${anthropicFeatureQuote}</body></html>`);
      if (address.includes('/supported-models')) return new Response(`${realModels.toString('utf8')}\n<p>${copilotQuote}</p>`);
      return fakeFetch()(address);
    });
    const refreshedAnthropicCapture = loadCaptures(evidence).find((item: { id: string }) => item.id === 'anthropic-models');
    write(cwd, targetFile, targetBefore);
    const sameProtoBefore = fs.readFileSync(path.join(cwd, nativeProtocols.file));
    const sameProtoAfter: any = structuredClone(afterDoc);
    sameProtoAfter.models[1].protocols[0].features = {
      tool_calls: { state: 'conditional', condition: 'strict tool schema mode', provenance: prov(anthropicUrl, refreshedAnthropicCapture.sha256) },
    };
    install(sameProtoAfter, [{
      source: 'anthropic-models', url: anthropicUrl, model: 'anthropic/claude-sonnet-5-5',
      protocol: 'messages', feature: 'tool_calls', after: 'conditional', quote: anthropicFeatureQuote,
    }], sameProtoBefore);
    const combinedReport = buildReport(cwd, evidence);
    const sonnetPending = combinedReport.pendingNativeProtocolFacts.find(
      (item: { model: string }) => item.model === 'anthropic/claude-sonnet-5-5',
    );
    expect(sonnetPending.evidence).toHaveLength(1);
    expect(sonnetPending.toolCallsAfter).toBe('conditional');
    expect(sonnetPending.toolCallsCondition).toBe('strict tool schema mode');
    expect(sonnetPending.toolCallsEvidence).toEqual([
      { source: 'anthropic-models', url: anthropicUrl, quote: anthropicFeatureQuote, sha256: refreshedAnthropicCapture.sha256 },
    ]);

    // Preserve carried feature receipts when a later refresh changes the protocol's support state.
    write(cwd, 'shared/model-information/maintenance-report.json', json(combinedReport));
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'update sonnet feature');
    write(evidence, 'base-revision', git(cwd, 'rev-parse', 'HEAD'));
    const anthropicConditionalQuote = 'Claude API ID claude-sonnet-5-5 requires an account entitlement for conditional Messages access.';
    await captureSources(evidence, async (address: string) => {
      if (address === openaiUrl) return new Response(`<html><body>${openaiQuote} ${openaiToolQuote} ${openaiLunaQuote}</body></html>`);
      if (address === openaiReasoningUrl) return new Response(`<html><body>${openaiChatUnsupportedQuote}</body></html>`);
      if (address === anthropicUrl) return new Response(`<html><body>${anthropicConditionalQuote}</body></html>`);
      if (address.includes('/supported-models')) return new Response(`${realModels.toString('utf8')}\n<p>${copilotQuote}</p>`);
      return fakeFetch()(address);
    });
    const conditionalCapture = loadCaptures(evidence).find((item: { id: string }) => item.id === 'anthropic-models');
    const stateBefore = fs.readFileSync(path.join(cwd, nativeProtocols.file));
    const stateAfter: any = structuredClone(sameProtoAfter);
    stateAfter.models[1].protocols[0].support = {
      state: 'conditional',
      condition: 'requires account entitlement',
      provenance: prov(anthropicUrl, conditionalCapture.sha256),
    };
    install(stateAfter, [{
      source: 'anthropic-models', url: anthropicUrl, model: 'anthropic/claude-sonnet-5-5',
      protocol: 'messages', after: 'conditional', quote: anthropicConditionalQuote,
    }], stateBefore);
    const stateChangeReport = buildReport(cwd, evidence);
    const conditionalPending = stateChangeReport.pendingNativeProtocolFacts.find(
      (item: { model: string }) => item.model === 'anthropic/claude-sonnet-5-5',
    );
    expect(conditionalPending.after).toBe('conditional');
    expect(conditionalPending.evidence.some((item: { sha256: string }) => item.sha256 === conditionalCapture.sha256)).toBe(true);
    expect(conditionalPending.toolCallsEvidence.some((item: { sha256: string }) => item.sha256 === refreshedAnthropicCapture.sha256)).toBe(true);

    // Reject tampering with tool_calls condition without a matching receipt.
    write(cwd, 'shared/model-information/maintenance-report.json', json(stateChangeReport));
    const tamperedCondDoc: any = structuredClone(stateAfter);
    tamperedCondDoc.models[1].protocols[0].features.tool_calls.condition = 'unreviewed condition edit';
    write(cwd, nativeProtocols.file, json(tamperedCondDoc));
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'tamper tool_calls condition');
    expect(() => checkPendingTierFacts(cwd, 'HEAD', pendingReviewBase)).toThrow('missing evidence for pending messages tool_calls');

    write(cwd, 'shared/model-information/maintenance-report.json', json({ changes: [] }));
    git(cwd, 'add', 'shared/model-information/maintenance-report.json');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'drop native receipts');
    expect(() => checkPendingTierFacts(cwd, 'HEAD', pendingReviewBase)).toThrow('missing evidence for pending');

    // Also enforce provider-scoped verification on native agent protocol edits in decisions.json.
    const latestOpenaiCapture = loadCaptures(evidence).find((item: { id: string }) => item.id === 'openai-models');
    const decisionsFile = 'shared/model-information/sources/decisions.json';
    const decisionsBase = {
      schemaVersion: 1,
      provenance: prov(openaiUrl, latestOpenaiCapture.sha256),
      models: [{
        schemaVersion: 1,
        identity: { key: 'openai/gpt-6-luna', provider: 'openai', rawId: 'gpt-6-luna', lookupId: 'gpt-6-luna' },
        lifecycle: { status: 'active' },
        modelType: 'other',
        provenance: prov(openaiUrl, latestOpenaiCapture.sha256),
        protocols: [{ protocol: 'decisions', support: { state: 'supported', provenance: prov(openaiUrl, latestOpenaiCapture.sha256) } }],
      }],
    };
    write(cwd, nativeProtocols.file, json(baseDoc));
    write(cwd, decisionsFile, json(decisionsBase));
    commitBaseline();
    const decisionsBefore = fs.readFileSync(path.join(cwd, decisionsFile));
    const decisionsAfter: any = structuredClone(decisionsBase);
    decisionsAfter.models[0].protocols.unshift({
      protocol: 'responses',
      support: { state: 'supported', provenance: prov(openaiUrl, latestOpenaiCapture.sha256) },
      features: { tool_calls: { state: 'supported', provenance: prov(openaiUrl, latestOpenaiCapture.sha256) } },
    });
    const decisionsNextBytes = json(decisionsAfter);
    write(cwd, decisionsFile, decisionsNextBytes);
    write(evidence, 'proposal.json', json({
      changes: [{
        file: decisionsFile,
        scope: 'OpenAI gpt-6-luna agent protocol',
        summary: 'Add responses protocol on gpt-6-luna',
        beforeSha256: hash(decisionsBefore),
        afterSha256: hash(decisionsNextBytes),
        evidence: [{ source: 'copilot-models', quote: copilotQuote }],
      }],
    }));
    expect(() => buildReport(cwd, evidence)).toThrow('missing provider-qualified evidence for responses');
    write(evidence, 'proposal.json', json({
      changes: [{
        file: decisionsFile,
        scope: 'OpenAI gpt-6-luna agent protocol and decisions',
        summary: 'Add responses protocol on gpt-6-luna alongside decisions receipt',
        beforeSha256: hash(decisionsBefore),
        afterSha256: hash(decisionsNextBytes),
        evidence: [
          {
            source: 'openai-models', url: openaiUrl, model: 'openai/gpt-6-luna',
            protocol: 'responses', after: 'supported', quote: openaiLunaQuote,
          },
          {
            source: 'openai-models', url: openaiUrl, model: 'openai/gpt-6-luna',
            protocol: 'responses', feature: 'tool_calls', after: 'supported', quote: openaiLunaQuote,
          },
          {
            source: 'openai-decisions-sdk', model: 'openai/gpt-6-luna',
            protocol: 'decisions', after: 'supported', quote,
          },
        ],
      }],
    }));
    expect(buildReport(cwd, evidence).changes[0].file).toBe(decisionsFile);
  });

  it('validates OpenAI-scoped quoted evidence for native OpenAI reasoning facts in mapping.json and carries pending receipts', async () => {
    const nativeReasoning = require('./native-reasoning-maintenance.cjs');
    const openaiReasoningUrl = sources.find((item: { id: string }) => item.id === 'openai-reasoning').urls[0];
    const openaiModelsUrl = sources.find((item: { id: string }) => item.id === 'openai-models').urls[0];
    const copilotUrl = sources.find((item: { id: string }) => item.id === 'copilot-models').urls[0];
    const reasoningQuote = 'Use gpt-6.3-sol. It supports low, medium, high, and xhigh reasoning effort on the OpenAI API.';
    const siblingQuote = 'Model gpt-6.3-astra supports low, medium, high, xhigh, and max reasoning effort on the OpenAI API.';
    const separatorSwapQuote = 'Model gpt-6-3-sol supports low, medium, high, and xhigh reasoning effort on the OpenAI API.';
    const displayPrefixQuote = 'GPT-6.3-Sol Pro supports low, medium, high, and xhigh reasoning effort on the OpenAI API.';
    const versionContinuationQuote = 'Model gpt-6.3-sol.1 supports low, medium, high, and xhigh reasoning effort on the OpenAI API.';
    const effortOnlyQuote = 'Official OpenAI model page: model gpt-6.3-lite supports low and medium reasoning effort on the OpenAI API.';
    const copilotQuote = 'GitHub Copilot supports gpt-6.3-sol with medium reasoning effort in Copilot CLI.';
    await captureSources(evidence, async (url: string) => new Response(
      url.includes('openrouter.ai') ? catalog()
        : url.includes('models-and-pricing') ? realPricing
          : url.includes('/supported-models') ? `${realModels.toString('utf8')}<p>${copilotQuote}</p>`
            : url.includes('/guides/reasoning')
              ? `<html><body>${reasoningQuote} ${siblingQuote} ${separatorSwapQuote} ${displayPrefixQuote} ${versionContinuationQuote}</body></html>`
              : url.includes('/docs/models') ? `<html><body>${effortOnlyQuote}</body></html>`
                : `<html><body>${quote}</body></html>`,
      { status: 200 },
    ));
    const captures = loadCaptures(evidence);
    const reasoningCapture = captures.find((item: { id: string }) => item.id === 'openai-reasoning');
    const modelsCapture = captures.find((item: { id: string }) => item.id === 'openai-models');

    const baseMapping = {
      schemaVersion: 1,
      provenance: { authority: 'maintained', source: 'offline fixture', revision: 'fixture', at: '2026-11-28T00:00:00Z', confidence: 'verified' },
      mapping: {
        lastUpdated: '2026-11-28T00:00:00Z',
        providers: {
          openai: {
            endpoints: { responses: { path: '/v1/responses' } },
            models: [] as Array<Record<string, unknown>>,
          },
          anthropic: { endpoints: { messages: { path: '/v1/messages' } }, models: [] },
        },
      },
    };
    git(cwd, 'config', 'core.autocrlf', 'false');
    write(cwd, nativeReasoning.file, json(baseMapping));
    commitBaseline();
    const beforeBytes = fs.readFileSync(path.join(cwd, nativeReasoning.file));

    const proposeMapping = (doc: unknown, evidenceItems: unknown[]) => {
      const nextBytes = json(doc);
      write(cwd, nativeReasoning.file, nextBytes);
      write(evidence, 'proposal.json', json({
        changes: [{
          file: nativeReasoning.file,
          scope: 'OpenAI native reasoning-effort facts only',
          summary: 'Add exact-ID OpenAI reasoning metadata',
          beforeSha256: hash(beforeBytes),
          afterSha256: hash(nextBytes),
          evidence: evidenceItems,
        }],
      }));
    };

    const validRouting = { reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], contextWindowTokens: 1050000 };
    const effortOnlyRouting = { reasoningEfforts: ['low', 'medium'] };
    const validDoc = structuredClone(baseMapping);
    validDoc.mapping.providers.openai.models.push(
      {
        family: 'gpt-6.3-sol',
        patterns: ['gpt-6.3-sol*'],
        routingPatterns: ['gpt-6.3-sol'],
        endpoints: ['responses'],
        routing: validRouting,
        routingEvidence: {
          at: '2026-11-28T00:00:00Z',
          scope: { provider: 'openai', channel: 'native-api' },
          sources: [openaiReasoningUrl],
          modelIds: ['gpt-6.3-sol'],
        },
      },
      {
        family: 'gpt-6.3-lite',
        patterns: ['gpt-6.3-lite*'],
        routingPatterns: ['gpt-6.3-lite'],
        endpoints: ['responses'],
        routing: effortOnlyRouting,
        routingEvidence: {
          at: '2026-11-28T00:00:00Z',
          scope: { provider: 'openai', channel: 'native-api' },
          sources: [openaiModelsUrl],
          modelIds: ['gpt-6.3-lite'],
        },
      },
    );

    // Reject sibling-model, separator-swapped, display-prefix, and continuation quotes attached to gpt-6.3-sol.
    for (const badQuote of [siblingQuote, separatorSwapQuote, displayPrefixQuote, versionContinuationQuote]) {
      proposeMapping(validDoc, [
        { source: 'openai-reasoning', url: openaiReasoningUrl, model: 'openai/gpt-6.3-sol', field: 'reasoning', after: validRouting, quote: badQuote },
        { source: 'openai-models', url: openaiModelsUrl, model: 'openai/gpt-6.3-lite', field: 'reasoning', after: effortOnlyRouting, quote: effortOnlyQuote },
      ]);
      expect(() => buildReport(cwd, evidence)).toThrow('captured evidence quote must name gpt-6.3-sol');
    }

    // Reject Copilot citation for native OpenAI reasoning facts.
    proposeMapping(validDoc, [
      { source: 'copilot-models', url: copilotUrl, model: 'openai/gpt-6.3-sol', field: 'reasoning', after: validRouting, quote: copilotQuote },
      { source: 'openai-models', url: openaiModelsUrl, model: 'openai/gpt-6.3-lite', field: 'reasoning', after: effortOnlyRouting, quote: effortOnlyQuote },
    ]);
    expect(() => buildReport(cwd, evidence)).toThrow('not an approved OpenAI reasoning evidence source');

    // Reject wildcard routingPatterns on native OpenAI.
    const wildcardDoc = structuredClone(validDoc);
    wildcardDoc.mapping.providers.openai.models[0].routingPatterns = ['gpt-6.3-sol*'];
    proposeMapping(wildcardDoc, [
      { source: 'openai-reasoning', url: openaiReasoningUrl, model: 'openai/gpt-6.3-sol', field: 'reasoning', after: validRouting, quote: reasoningQuote },
    ]);
    expect(() => buildReport(cwd, evidence)).toThrow('OpenAI routingPatterns must contain exact model IDs');

    // Reject missing routingEvidence.
    const noEvidenceDoc = structuredClone(validDoc);
    delete (noEvidenceDoc.mapping.providers.openai.models[0] as any).routingEvidence;
    proposeMapping(noEvidenceDoc, [
      { source: 'openai-reasoning', url: openaiReasoningUrl, model: 'openai/gpt-6.3-sol', field: 'reasoning', after: validRouting, quote: reasoningQuote },
      { source: 'openai-models', url: openaiModelsUrl, model: 'openai/gpt-6.3-lite', field: 'reasoning', after: effortOnlyRouting, quote: effortOnlyQuote },
    ]);
    expect(() => buildReport(cwd, evidence)).toThrow('requires native-api routingEvidence');

    // Accept valid OpenAI-scoped receipts for both full and effort-only entries.
    proposeMapping(validDoc, [
      { source: 'openai-reasoning', url: openaiReasoningUrl, model: 'openai/gpt-6.3-sol', field: 'reasoning', after: validRouting, quote: reasoningQuote },
      { source: 'openai-models', url: openaiModelsUrl, model: 'openai/gpt-6.3-lite', field: 'reasoning', after: effortOnlyRouting, quote: effortOnlyQuote },
    ]);
    const report = buildReport(cwd, evidence);
    expect(report.pendingNativeReasoningFacts).toEqual([
      {
        model: 'openai/gpt-6.3-lite',
        provider: 'openai',
        rawId: 'gpt-6.3-lite',
        before: null,
        after: effortOnlyRouting,
        routingEvidence: validDoc.mapping.providers.openai.models[1].routingEvidence,
        evidence: [{ source: 'openai-models', url: openaiModelsUrl, quote: effortOnlyQuote, sha256: modelsCapture.sha256 }],
      },
      {
        model: 'openai/gpt-6.3-sol',
        provider: 'openai',
        rawId: 'gpt-6.3-sol',
        before: null,
        after: validRouting,
        routingEvidence: validDoc.mapping.providers.openai.models[0].routingEvidence,
        evidence: [{ source: 'openai-reasoning', url: openaiReasoningUrl, quote: reasoningQuote, sha256: reasoningCapture.sha256 }],
      },
    ]);

    // Verify verifyProposal accepts the sealed proposal bundle end-to-end.
    const pendingReviewBase = git(cwd, 'rev-parse', 'HEAD').trim();
    const captureSha = hash(fs.readFileSync(path.join(evidence, 'captures.json')));
    write(cwd, 'shared/model-information/maintenance-report.json', json(report));
    git(cwd, 'add', nativeReasoning.file, 'shared/model-information/maintenance-report.json');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'pending openai reasoning');
    const pendingHead = git(cwd, 'rev-parse', 'HEAD').trim();
    const artifact = path.join(evidence, 'reasoning-artifact');
    fs.mkdirSync(artifact, { recursive: true });
    git(cwd, 'bundle', 'create', path.join(artifact, 'aw-reasoning.bundle'), `${pendingReviewBase}..HEAD`);
    write(artifact, 'agent_output.json', json({ items: [{ type: 'create_pull_request' }] }));
    git(cwd, 'reset', '--hard', pendingReviewBase);
    expect(verifyProposal(cwd, artifact, evidence, {
      baseRevision: pendingReviewBase,
      reviewBaseRevision: pendingReviewBase,
      captureSha256: captureSha,
      selectedNumber: 0,
    })).toMatchObject({ head: pendingHead, changed: true });

    // Carry pendingNativeReasoningFacts across a subsequent unrelated commit and reject if receipts are dropped or evidence is altered.
    git(cwd, 'reset', '--hard', pendingHead);
    expect(() => checkPendingTierFacts(cwd, pendingHead, pendingReviewBase)).not.toThrow();
    const mutatedEvidenceDoc = structuredClone(validDoc);
    (mutatedEvidenceDoc.mapping.providers.openai.models[0].routingEvidence as Record<string, unknown>).conditions = 'Unreviewed citation mutation';
    write(cwd, nativeReasoning.file, json(mutatedEvidenceDoc));
    git(cwd, 'add', nativeReasoning.file);
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'mutate pending routingEvidence');
    expect(() => checkPendingTierFacts(cwd, 'HEAD', pendingReviewBase)).toThrow('missing evidence for pending native OpenAI reasoning change');
    git(cwd, 'reset', '--hard', pendingHead);
    write(cwd, 'shared/model-information/maintenance-report.json', json({ changes: [] }));
    git(cwd, 'add', 'shared/model-information/maintenance-report.json');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'drop reasoning receipts');
    expect(() => checkPendingTierFacts(cwd, 'HEAD', pendingReviewBase)).toThrow('missing evidence for pending native OpenAI reasoning change');

    // Reject citation-only removal/tampering of routingEvidence even when routing values are unchanged.
    git(cwd, 'reset', '--hard', pendingHead);
    for (const name of ['base-revision', 'review-base-revision']) {
      fs.writeFileSync(path.join(evidence, name), pendingHead);
    }
    const seededBefore = fs.readFileSync(path.join(cwd, nativeReasoning.file));
    const strippedCitation = structuredClone(validDoc);
    delete (strippedCitation.mapping.providers.openai.models[0] as any).routingEvidence;
    const strippedBytes = json(strippedCitation);
    write(cwd, nativeReasoning.file, strippedBytes);
    write(evidence, 'proposal.json', json({
      changes: [{
        file: nativeReasoning.file,
        scope: 'Citation edit only',
        summary: 'Remove routingEvidence without changing routing',
        beforeSha256: hash(seededBefore),
        afterSha256: hash(strippedBytes),
        evidence: [{ source: 'openai-reasoning', quote: reasoningQuote }],
      }],
    }));
    expect(() => buildReport(cwd, evidence)).toThrow('missing OpenAI-scoped reasoning evidence');
  });

  it('validates Gemini-scoped quoted evidence for native Gemini protocols, tool_calls features, and thinking facts', async () => {
    const nativeProtocols = require('./native-protocol-maintenance.cjs');
    const nativeReasoning = require('./native-reasoning-maintenance.cjs');
    const geminiModelsUrl = sources.find((item: { id: string }) => item.id === 'gemini-models').urls[0];
    const geminiThinkingUrl = sources.find((item: { id: string }) => item.id === 'gemini-thinking').urls[0];
    const openaiUrl = sources.find((item: { id: string }) => item.id === 'openai-models').urls[0];
    const modelsQuote = 'Model code gemini-4-krypton supports generateContent and Function calling on the native Gemini API.';
    const wrongModelQuote = 'Model code gemini-4-other supports generateContent and Function calling on the native Gemini API.';
    const thinkingQuote = 'gemini-4-krypton supports thinkingLevel low, medium, high (default), and xhigh; minimal is unsupported.';
    await captureSources(evidence, async (address: string) => {
      if (address === geminiModelsUrl) return new Response(`<html><body>${modelsQuote} ${wrongModelQuote}</body></html>`);
      if (address === geminiThinkingUrl) return new Response(`<html><body>${thinkingQuote}</body></html>`);
      if (address === openaiUrl) return new Response(`<html><body>${modelsQuote} ${thinkingQuote}</body></html>`);
      return fakeFetch()(address);
    });
    const baseProtoDoc = {
      schemaVersion: 1,
      provenance: { authority: 'maintained', source: geminiModelsUrl, revision: 'base', at: '2026-11-10T00:00:00Z', confidence: 'verified' },
      models: [],
    };
    const baseMapDoc = {
      schemaVersion: 1,
      provenance: { authority: 'maintained', source: geminiThinkingUrl, revision: 'base', at: '2026-11-10T00:00:00Z', confidence: 'verified' },
      mapping: {
        lastUpdated: '2026-11-10T00:00:00Z',
        providers: {
          openai: { endpoints: { responses: { path: '/v1/responses' } }, models: [] },
          anthropic: { endpoints: { messages: { path: '/v1/messages' } }, models: [] },
          gemini: { endpoints: { generate_content: { path: '/v1beta/models/{model}:generateContent' } }, models: [] },
        },
      },
    };
    write(cwd, nativeProtocols.file, json(baseProtoDoc));
    write(cwd, nativeReasoning.file, json(baseMapDoc));
    commitBaseline();

    const captures = loadCaptures(evidence);
    const modelsCapture = captures.find((item: { id: string }) => item.id === 'gemini-models');
    const thinkingCapture = captures.find((item: { id: string }) => item.id === 'gemini-thinking');
    const prov = (url: string, revision: string) => ({
      authority: 'maintained', source: url, revision, at: '2026-11-30T21:00:00Z', confidence: 'verified',
    });

    const beforeProto = fs.readFileSync(path.join(cwd, nativeProtocols.file));
    const afterProtoDoc = {
      ...baseProtoDoc,
      models: [{
        schemaVersion: 1,
        identity: { key: 'gemini/gemini-4-krypton', provider: 'gemini', rawId: 'gemini-4-krypton', lookupId: 'gemini-4-krypton' },
        lifecycle: { status: 'active' },
        modelType: 'completion',
        provenance: prov(geminiModelsUrl, modelsCapture.sha256),
        protocols: [{
          protocol: 'generate_content',
          support: { state: 'supported', provenance: prov(geminiModelsUrl, modelsCapture.sha256) },
          features: {
            tool_calls: { state: 'supported', provenance: prov(geminiModelsUrl, modelsCapture.sha256) },
          },
        }],
      }],
    };
    const beforeMap = fs.readFileSync(path.join(cwd, nativeReasoning.file));
    const validRouting = {
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      reasoningMode: 'optional',
      defaultEffort: 'high',
      contextWindowTokens: 1048576,
    };
    const afterMapDoc = structuredClone(baseMapDoc);
    afterMapDoc.mapping.providers.gemini.models.push({
      family: 'gemini-4-krypton',
      patterns: ['gemini-4-krypton'],
      routingPatterns: ['gemini-4-krypton'],
      endpoints: ['generate_content'],
      routing: validRouting,
      routingEvidence: {
        at: '2026-11-30T21:00:00Z',
        scope: { provider: 'gemini', channel: 'native-api' },
        sources: [geminiThinkingUrl],
        modelIds: ['gemini-4-krypton'],
        conditions: 'Native Gemini API generateContent thinkingLevel support.',
      },
      notes: 'Exact-ID Gemini test entry.',
    } as never);

    write(cwd, nativeProtocols.file, json(afterProtoDoc));
    write(cwd, nativeReasoning.file, json(afterMapDoc));

    // Reject cross-provider OpenAI citation for Gemini reasoning and protocol facts.
    const validMapChange = {
      file: nativeReasoning.file,
      scope: 'Native Gemini thinking',
      summary: 'Add gemini-4-krypton thinking',
      beforeSha256: hash(beforeMap),
      afterSha256: hash(json(afterMapDoc)),
      evidence: [{
        source: 'gemini-thinking', url: geminiThinkingUrl, quote: thinkingQuote,
        model: 'gemini/gemini-4-krypton', field: 'reasoning', after: validRouting,
      }],
    };
    const crossProviderProtoChange = {
      file: nativeProtocols.file,
      scope: 'Native Gemini protocol',
      summary: 'Add gemini-4-krypton generate_content',
      beforeSha256: hash(beforeProto),
      afterSha256: hash(json(afterProtoDoc)),
      evidence: [{
        source: 'openai-models', url: openaiUrl, quote: modelsQuote,
        model: 'gemini/gemini-4-krypton', protocol: 'generate_content', after: 'supported',
      }],
    };
    write(evidence, 'proposal.json', json({
      changes: [
        crossProviderProtoChange,
        {
          ...validMapChange,
          evidence: [{
            source: 'openai-models', url: openaiUrl, quote: thinkingQuote,
            model: 'gemini/gemini-4-krypton', field: 'reasoning', after: validRouting,
          }],
        },
      ],
    }));
    expect(() => buildReport(cwd, evidence)).toThrow('not an approved Gemini reasoning evidence source');

    write(evidence, 'proposal.json', json({
      changes: [crossProviderProtoChange, validMapChange],
    }));
    expect(() => buildReport(cwd, evidence)).toThrow('not an approved gemini protocol evidence source');

    // Reject same-provider Gemini protocol evidence that names only another model ID.
    write(evidence, 'proposal.json', json({
      changes: [
        {
          file: nativeProtocols.file,
          scope: 'Native Gemini protocol',
          summary: 'Wrong model citation',
          beforeSha256: hash(beforeProto),
          afterSha256: hash(json(afterProtoDoc)),
          evidence: [{
            source: 'gemini-models', url: geminiModelsUrl, quote: wrongModelQuote,
            model: 'gemini/gemini-4-krypton', protocol: 'generate_content', after: 'supported',
          }],
        },
        validMapChange,
      ],
    }));
    expect(() => buildReport(cwd, evidence)).toThrow('captured evidence quote must name gemini-4-krypton');

    // Accept valid Gemini-scoped quoted evidence for both files and verify codingTierGaps discovers it.
    write(evidence, 'proposal.json', json({
      changes: [
        {
          file: nativeProtocols.file,
          scope: 'Native Gemini protocol',
          summary: 'Add gemini-4-krypton generate_content and tool_calls',
          beforeSha256: hash(beforeProto),
          afterSha256: hash(json(afterProtoDoc)),
          evidence: [
            {
              source: 'gemini-models', url: geminiModelsUrl, quote: modelsQuote,
              model: 'gemini/gemini-4-krypton', protocol: 'generate_content', after: 'supported',
            },
            {
              source: 'gemini-models', url: geminiModelsUrl, quote: modelsQuote,
              model: 'gemini/gemini-4-krypton', protocol: 'generate_content', feature: 'tool_calls', after: 'supported',
            },
          ],
        },
        validMapChange,
      ],
    }));
    const report = buildReport(cwd, evidence);
    expect(report.pendingNativeProtocolFacts).toEqual([
      expect.objectContaining({
        model: 'gemini/gemini-4-krypton',
        provider: 'gemini',
        protocol: 'generate_content',
        after: 'supported',
      }),
    ]);
    expect(report.pendingNativeReasoningFacts).toEqual([
      expect.objectContaining({
        model: 'gemini/gemini-4-krypton',
        provider: 'gemini',
        after: validRouting,
      }),
    ]);
    expect(report.codingTierGaps).toContainEqual({
      lookupId: 'gemini-4-krypton',
      missing: ['codingTier', 'releaseDate'],
    });
    expect(thinkingCapture.sha256).toMatch(/^[0-9a-f]{64}$/);

    // Verify pendingChanges also rejects a same-provider Gemini quote naming only another model.
    expect(() => nativeProtocols.pendingChanges(
      baseProtoDoc,
      afterProtoDoc,
      [],
      [{
        model: 'gemini/gemini-4-krypton',
        provider: 'gemini',
        rawId: 'gemini-4-krypton',
        protocol: 'generate_content',
        before: null,
        after: 'supported',
        evidence: [{
          source: 'gemini-models',
          url: geminiModelsUrl,
          quote: wrongModelQuote,
          sha256: modelsCapture.sha256,
        }],
      }],
    )).toThrow('missing evidence for pending generate_content');
  });

  it('drops retired Copilot gaps, retains native survivors and discovers exact supported protocol records', () => {
    const seeded = JSON.parse(fs.readFileSync(path.join(cwd, tiers.file), 'utf8'));
    seeded.entries.push(undatedKimi, { ...undatedKimi, lookupId: 'native-survivor' });
    seeded.entries.push({ ...undatedKimi, lookupId: 'native-retired' });
    delete seeded.entries.find((item: { lookupId: string }) => item.lookupId === 'gpt-6-1-sol').releaseDate;
    write(cwd, tiers.file, json(seeded));
    const record = (provider: string, lookupId: string, status: string, protocol: string, state = 'supported') => ({
      identity: { provider, lookupId }, modelType: 'completion', lifecycle: { status }, provenance: { authority: 'maintained' },
      protocols: [{ protocol, support: { state } }],
    });
    write(cwd, 'shared/model-information/sources/decisions.json', json({ models: [
      record('openai', 'exact-native', 'active', 'responses'),
      record('openai', 'only-decisions', 'active', 'decisions'),
      record('openai', 'native-retired', 'retired', 'responses'),
      record('openai', 'gpt-6-1-sol', 'retired', 'responses'),
      record('openai', 'unconfirmed', 'active', 'responses', 'unknown'),
      record('openai', 'native-*', 'active', 'responses'),
      { ...record('openai', 'imported', 'active', 'responses'), provenance: { authority: 'imported' } },
      record('copilot', 'kimi-k3', 'retired', 'chat_completions'),
      record('copilot', 'native-survivor', 'removed', 'chat_completions'),
      record('anthropic', 'native-survivor', 'active', 'messages'),
    ] }));
    expect(tiers.coverage(cwd, evidence, documentText)).toEqual([
      { lookupId: 'exact-native', missing: ['codingTier', 'releaseDate'] },
      { lookupId: 'gpt-6-1-sol', missing: ['releaseDate'] },
      { lookupId: 'native-survivor', missing: ['releaseDate'] },
    ]);
  });

  it('does not promote a pricing-only, picker-hidden or CLI-unsupported model from the Copilot table', () => {
    const ids = ['gpt-6-1-sol', 'gpt-6-1-terra', 'gemini-4-argon'];
    const source = JSON.parse(fs.readFileSync(path.join(cwd, tiers.file), 'utf8'));
    source.entries = source.entries.filter((item: { lookupId: string }) => item.lookupId !== ids[0]);
    for (const item of source.entries) if (ids.includes(item.lookupId)) delete item.releaseDate;
    write(cwd, tiers.file, json(source));
    const scope = { provider: 'copilot', channel: 'copilot-cli' };
    write(cwd, copilotFiles[0], json({ models: ids.map((lookupId, i) => ({
      identity: { provider: 'copilot', lookupId }, modelType: 'completion', lifecycle: { status: 'active' },
      availability: i === 0 ? [] : [{ scope, fact: { state: i === 1 ? 'supported' : 'unsupported' },
        ...(i === 1 ? { picker: { state: 'unsupported' } } : {}) }],
    })) }));
    expect(tiers.coverage(cwd, evidence, documentText)).toEqual([]);
  });

  it('validates a field-specific receipt and preserves old citations when filling only an unknown date', async () => {
    const current = JSON.parse(fs.readFileSync(path.join(cwd, tiers.file), 'utf8'));
    current.entries.push(undatedKimi);
    current.entries.sort((a: { lookupId: string }, b: { lookupId: string }) => a.lookupId.localeCompare(b.lookupId));
    write(cwd, tiers.file, json(current));
    commitBaseline();
    const source = 'copilot-changelog';
    const url = sources.find((item: { id: string }) => item.id === source).urls[0];
    const passage = 'Offline fixture: the first official announcement of Kimi K3 was published on November 1, 2026.';
    await captureSources(evidence, async (address: string) => address === url
      ? new Response(`<html><body>${passage}</body></html>`) : fakeFetch()(address));
    const before = fs.readFileSync(path.join(cwd, tiers.file));
    const after = JSON.parse(before.toString());
    const entry = after.entries.find((item: { lookupId: string }) => item.lookupId === 'kimi-k3');
    const citation = { url, quote: passage };
    entry.releaseDate = '2026-11-01';
    entry.evidence.push(citation);
    const receipt = { ...citation, source, lookupId: 'kimi-k3', field: 'releaseDate', after: entry.releaseDate };
    const install = (r: typeof receipt) => {
      write(cwd, tiers.file, json(after));
      write(evidence, 'proposal.json', json({ changes: [{ file: tiers.file, scope: 'kimi-k3',
        summary: 'Add first announcement date', beforeSha256: hash(before), afterSha256: hash(json(after)), evidence: [r] }] }));
    };
    install({ ...receipt, field: 'codingTier' });
    expect(() => buildReport(cwd, evidence)).toThrow('bind a changed model field');
    install({ ...receipt, url: 'https://example.invalid/unfetched' });
    expect(() => buildReport(cwd, evidence)).toThrow('without a field receipt');
    install(receipt);
    const report = buildReport(cwd, evidence);
    expect(report.pendingCodingTierFacts).toEqual([{ lookupId: 'kimi-k3', field: 'releaseDate', before: null,
      after: '2026-11-01', evidence: [{ ...citation, source, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }] }]);
    expect(report.codingTierGaps).toEqual([]);
    // An open maintenance branch can predate both the validator and its approved sources.
    expect(fs.existsSync(path.join(cwd, 'scripts/model-information/maintain.cjs'))).toBe(false);
    execFileSync(process.execPath, [path.join(__dirname, 'maintain.cjs'), 'report', evidence],
      { cwd, env: { ...process.env, GITHUB_WORKSPACE: cwd }, stdio: 'pipe' });
    expect(JSON.parse(fs.readFileSync(path.join(cwd, 'shared/model-information/maintenance-report.json'), 'utf8'))).toEqual(report);
    entry.evidence = [citation];
    install(receipt);
    expect(() => buildReport(cwd, evidence)).toThrow('preserve previously reviewed');
  });

  it('captures a reviewed announcement page itself as release-date evidence rather than trusting a link to it', async () => {
    const source = sources.find((item: { kind: string }) => item.kind === 'announcement');
    const passage = 'Fixture announcement on March 17, 2026: today we are introducing GPT-5.4 mini and nano.';
    await captureSources(evidence, async (url: string) => source.urls.includes(url)
      ? new Response(`<html><body>${passage}</body></html>`) : fakeFetch()(url));
    const capture = loadCaptures(evidence).find((item: { id: string }) => item.id === source.id);
    const receipt = { lookupId: 'gpt-5-4-mini', field: 'releaseDate', after: '2026-03-17',
      source: source.id, url: capture.url, quote: passage };
    const next = { entries: [{ lookupId: receipt.lookupId, releaseDate: receipt.after,
      evidence: [{ url: capture.url, quote: passage }] }] };
    expect(tiers.verifyChanges({ entries: [] }, next, [receipt], [capture])[0]).toMatchObject({
      after: '2026-03-17', evidence: [{ url: source.urls[0], sha256: capture.sha256 }],
    });
    expect(tiers.verifyChanges.bind(null, { entries: [] }, next, [receipt], [])).toThrow('captured citation');
  });

  it('preserves an outstanding tier review and its original receipt across unrelated PR updates', () => {
    const current = JSON.parse(fs.readFileSync(path.join(cwd, tiers.file), 'utf8'));
    const entry = current.entries[0];
    const prior = entry.codingTier;
    const source = 'copilot-model-comparison';
    const url = sources.find((item: { id: string }) => item.id === source).urls[0];
    const before = fs.readFileSync(path.join(cwd, tiers.file));
    entry.codingTier = 'standard';
    expect(prior).not.toBe(entry.codingTier);
    entry.evidence.push({ url, quote });
    write(cwd, tiers.file, json(current));
    write(evidence, 'proposal.json', json({ changes: [{ file: tiers.file, scope: entry.lookupId,
      summary: 'Official line repositioning', beforeSha256: hash(before), afterSha256: hash(json(current)),
      evidence: [{ url, quote, source, lookupId: entry.lookupId, field: 'codingTier', after: 'standard' }] }] }));
    const report = buildReport(cwd, evidence);
    expect(report.pendingCodingTierFacts[0]).toMatchObject({ before: prior, after: 'standard',
      reviewRequired: 'coding-tier-reclassification' });
    write(cwd, 'shared/model-information/maintenance-report.json', json(report));
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'tier edit');
    write(evidence, 'base-revision', git(cwd, 'rev-parse', 'HEAD'));
    const data = JSON.parse(fs.readFileSync(path.join(cwd, targetFile), 'utf8'));
    data.routing[0].context = 128000;
    write(cwd, targetFile, json(data));
    propose(cwd, evidence);
    expect(buildReport(cwd, evidence).pendingCodingTierFacts).toEqual(report.pendingCodingTierFacts);
    const reviewBase = git(cwd, 'rev-parse', 'HEAD^').trim();
    expect(() => checkPendingTierFacts(cwd, 'HEAD', reviewBase)).not.toThrow();
    write(cwd, 'shared/model-information/maintenance-report.json', json({ changes: [] }));
    git(cwd, 'add', 'shared/model-information/maintenance-report.json');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'legacy report');
    expect(() => checkPendingTierFacts(cwd, 'HEAD', reviewBase)).toThrow('missing evidence for pending codingTier');
    git(cwd, 'rm', '-q', 'shared/model-information/sources/native-protocols.json');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'pre-native-protocols branch');
    expect(() => checkPendingTierFacts(cwd, 'HEAD', reviewBase)).toThrow('predates the native protocol catalogue');
  });

  it('rejects malformed or detached carried receipts and lost merge-base citations for unchanged facts', () => {
    const source = 'copilot-changelog';
    const url = sources.find((item: { id: string }) => item.id === source).urls[0];
    const citation = { url, quote: 'An official announcement dated November 1 for the offline fixture.' };
    const previous = { lookupId: 'kimi-k3', field: 'releaseDate', before: null, after: '2026-11-01',
      evidence: [{ ...citation, source, sha256: 'a'.repeat(64) }] };
    const base = { entries: [undatedKimi] };
    const entry = { ...undatedKimi, releaseDate: previous.after, evidence: [...fixtureEvidence, citation] };
    const selected = { entries: [entry] };
    expect(tiers.pendingChanges(base, selected, [], [previous])).toEqual([previous]);
    for (const evidence of [[{}], [{ ...previous.evidence[0], sha256: 'invalid' }],
      [{ ...previous.evidence[0], source: 'openrouter-models' }]]) {
      expect(() => tiers.pendingChanges(base, selected, [], [{ ...previous, evidence }])).toThrow('missing evidence');
    }
    expect(() => tiers.pendingChanges(base, { entries: [{ ...entry, evidence: fixtureEvidence }] }, [], [previous]))
      .toThrow('missing evidence');
    expect(() => tiers.pendingChanges(selected, { entries: [{ ...entry, evidence: [citation] }] }, [], []))
      .toThrow('preserve previously reviewed');
  });

  it('reports failed or missing Decisions evidence as incomplete without changing existing facts', async () => {
    const before = fs.readFileSync(path.join(cwd, targetFile));
    await captureSources(evidence, async (url: string) =>
      url.includes('decisions') || url.endsWith('/docs/auth-matrix.md')
        ? new Response('unavailable', { status: 503 }) : fakeFetch()(url));
    const manifest = JSON.parse(fs.readFileSync(path.join(evidence, 'captures.json'), 'utf8'));
    for (const id of ['openai-decisions', 'openai-decisions-sdk', 'copilot-decisions', 'copilot-decisions-auth']) {
      expect(manifest.sources.find((item: any) => item.id === id).status).toBe('failed');
    }
    expect(() => loadCaptures(evidence)).toThrow('openai-decisions');
    expect(fs.readFileSync(path.join(cwd, targetFile))).toEqual(before);
    await captureSources(evidence, fakeFetch());
    const complete = JSON.parse(fs.readFileSync(path.join(evidence, 'captures.json'), 'utf8'));
    complete.sources = complete.sources.filter((item: any) => item.id !== 'copilot-decisions');
    fs.writeFileSync(path.join(evidence, 'captures.json'), json(complete));
    expect(() => loadCaptures(evidence)).toThrow('missing=copilot-decisions');
    expect(fs.readFileSync(path.join(cwd, targetFile))).toEqual(before);
  });

  it('captures only commit-pinned reviewed Copilot Decisions passages, not conversations', async () => {
    const reviewed = sources.filter((source: any) =>
      ['copilot-decisions', 'copilot-decisions-auth'].includes(source.id));
    expect(reviewed).toHaveLength(2);
    for (const source of reviewed) {
      expect(source.urls).toHaveLength(1);
      expect(source.urls[0]).toMatch(
        /^https:\/\/raw\.githubusercontent\.com\/github\/gh-aw(?:-firewall)?\/[0-9a-f]{40}\/(?:actions\/setup\/js\/scripts\/test_decisions_client\.cjs|docs\/auth-matrix\.md)$/,
      );
      expect(source.scope).toContain('requires review');
    }
    const fetched: string[] = [];
    await captureSources(evidence, async (url: string) => {
      fetched.push(url);
      return fakeFetch()(url);
    });
    for (const source of reviewed) expect(fetched).toContain(source.urls[0]);
    expect(fetched.some(url => /\/(?:pull|issues)\//.test(url))).toBe(false);
  });

  const seedCopilot = (edit?: (file: string, document: any) => void) => {
    const proposedIds = new Set(['gpt-6.1-terra', 'gemini-3.8-flash', 'gemini-4-argon', 'mai-code-1.1-flash']);
    const promotionContract = JSON.parse(fs.readFileSync(
      path.join(fixtureDirectory, 'copilot-promotion-contract.v1.json'), 'utf8',
    ));
    for (const file of [...copilotFiles, targetFile]) {
      const document = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
      if (file === targetFile) {
        document.tariffs['gemini-3.8-flash'] = structuredClone(promotionContract.tariff);
      } else {
        document.models = document.models.filter((model: any) => !proposedIds.has(model.identity.rawId));
      }
      edit?.(file, document);
      write(cwd, file, json(document));
    }
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'canonical fixtures');
    for (const name of ['base-revision', 'review-base-revision']) {
      fs.writeFileSync(path.join(evidence, name), git(cwd, 'rev-parse', 'HEAD'));
    }
  };
  const copilotModel = (id: string) => copilotFiles.flatMap((file: string) =>
    JSON.parse(fs.readFileSync(path.join(cwd, file), 'utf8')).models)
    .find((model: any) => model.identity.rawId === id);

  it('captures Copilot price tables with associated promotion footnotes', () => {
    const fixture = JSON.parse(fs.readFileSync(path.join(fixtureDirectory, 'copilot-pricing-2026-11-06.capture.json'), 'utf8'));
    for (const source of fixture.sources) {
      expect(hash(fs.readFileSync(path.join(fixtureDirectory, source.file)))).toBe(source.fragmentSha256);
      expect(source.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(source.retrievedAt).toMatch(/^2026-11-06T23:27:/);
    }
    const capture = loadCaptures(evidence).find((item: any) => item.id === 'copilot-pricing');
    expect(capture).toMatchObject({
      url: 'https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing',
      sha256: hash(realPricing), scope: expect.stringContaining('copilot-api'),
      retrievedAt: expect.any(String),
    });
    const extracted = extractPricingTables(realPricing, documentText);
    const openai = extracted.tables.find((table: any) => table.owner === 'openai');
    for (const name of ['GPT-6.1 Terra', 'GPT-6.1 Sol']) {
      expect(openai.rows.filter((row: any) => row.cells[0] === name)).toHaveLength(2);
    }
    const google = extracted.tables.find((table: any) => table.owner === 'google');
    expect(google.headers).not.toContain('Cache write');
    expect(google.rows[0].footnotes).toEqual(['user-content-fn-gemini-flash-promo']);
    expect(extracted.footnotes['user-content-fn-gemini-flash-promo']).toContain('through December 31, 2026.');
    expect(extracted.footnotes['user-content-fn-gemini-4-argon-promo']).toContain('until December 1, 2026.');
    expect(Object.values(extracted.footnotes).join(' ')).not.toMatch(/successor|double|January 1/);
    const microsoft = extracted.tables.find((table: any) => table.owner === 'microsoft');
    expect(microsoft.rows[0].cells).toEqual(['MAI-Code-1.1-Flash', 'GA', 'Lightweight', '$0.20', '$0.02', '$1.20']);
    expect(microsoft.headers).not.toContain('Tier');
    expect(microsoft.headers).not.toContain('Cache write');
    expect(capture.pricing.tables.map((table: any) => table.owner))
      .toEqual(extracted.tables.map((table: any) => table.owner));
    const capturedOpenai = capture.pricing.tables.find((table: any) => table.owner === 'openai');
    expect(capturedOpenai.rows[0].cells).toEqual([
      'GPT-6.1 Sol', 'GA', 'Powerful', 'Default', '[redacted]', '$2.00', '$0.10', '$2.50', '$10.00',
    ]);
    expect(capture.pricing.footnotes).toEqual(Object.fromEntries(
      Object.keys(extracted.footnotes).map((id: string) => [id, '[redacted]']),
    ));
  });

  it('proposes missing and changed Copilot tariffs from captured evidence', () => {
    seedCopilot();
    const unchangedSol = json(copilotModel('gpt-6.1-sol'));
    const originalTarget = JSON.parse(fs.readFileSync(path.join(cwd, targetFile), 'utf8'));
    const result = proposeCopilotPricing(cwd, evidence);
    expect(result.changedModels).toEqual(expect.arrayContaining([
      'gpt-6.1-terra', 'gemini-3.8-flash', 'gemini-4-argon', 'mai-code-1.1-flash',
    ]));
    expect(result.changedModels).not.toContain('gpt-6.1-sol');
    expect(json(copilotModel('gpt-6.1-sol'))).toBe(unchangedSol);
    const prices = (id: string) => copilotModel(id).tariffs.map((tariff: any) =>
      ['input', 'cachedInput', 'cacheWrite', 'output'].map(key => tariff.components[key].price));
    expect(prices('gpt-6.1-terra')).toEqual([['1', '0.05', '1.25', '5'], ['2', '0.1', '2.5', '7.5']]);
    expect(copilotModel('gpt-6.1-terra').tariffs[1].promptTokensAbove).toBe(272000);
    expect(prices('gemini-3.8-flash')).toEqual([['0.75', '0.075', { unavailable: true }, '3.75']]);
    expect(prices('gemini-4-argon')).toEqual([['2', '0.1', { unavailable: true }, '10']]);
    expect(prices('mai-code-1.1-flash')).toEqual([['0.2', '0.02', { unavailable: true }, '1.2']]);
    for (const [id, end] of [['gemini-3.8-flash', '2027-01-01T00:00:00.000Z'], ['gemini-4-argon', '2026-12-01T00:00:00.000Z']]) {
      expect(copilotModel(id).tariffs[0]).toMatchObject({ effectiveUntil: end, promotion: expect.any(String) });
      expect(copilotModel(id).tariffs[0].successor).toBeUndefined();
      expect(copilotModel(id).availability).toBeUndefined();
    }
    const target = JSON.parse(fs.readFileSync(path.join(cwd, targetFile), 'utf8'));
    const expectedTarget = structuredClone(originalTarget);
    delete expectedTarget.tariffs['gemini-3.8-flash'];
    expect(target).toEqual(expectedTarget);
    const capture = loadCaptures(evidence).find((item: any) => item.id === 'copilot-pricing');
    for (const id of ['gpt-6.1-terra', 'gemini-3.8-flash', 'gemini-4-argon', 'mai-code-1.1-flash']) {
      const model = copilotModel(id);
      expect(model.provenance).toMatchObject({
        source: capture.url, revision: capture.sha256, at: capture.retrievedAt, confidence: 'verified',
      });
      for (const tariff of model.tariffs) {
        expect(tariff.provenance).toEqual(model.provenance);
        for (const component of Object.values(tariff.components) as any[]) expect(component.provenance).toEqual(model.provenance);
      }
    }
    const report = buildReport(cwd, evidence);
    expect(report.sourceDiagnostics).toEqual(result.diagnostics);
    expect(report.changes).toHaveLength(4);
    const claims = JSON.parse(fs.readFileSync(path.join(evidence, 'proposal.json'), 'utf8')).changes;
    expect(claims.every((claim: any) => claim.generator === 'copilot-pricing-v1')).toBe(true);
    expect(claims.flatMap((claim: any) => claim.evidence)).toEqual(expect.arrayContaining([
      expect.objectContaining({ model: 'gpt-6.1-terra', tariff: 'long_context',
        components: ['input', 'cachedInput', 'cacheWrite', 'output'], sha256: capture.sha256 }),
    ]));
    expect(result.diagnostics.filter((entry: any) => entry.status === 'promotion-without-successor')).toHaveLength(2);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'copilot-pricing', model: 'gemini-3.8-flash',
        boundaryInterpretation: expect.objectContaining({
          publishedCalendarEnd: 'through December 31, 2026', publishedTimezone: 'not specified by source',
          reviewedPolicy: expect.stringContaining('source does not publish this UTC instant'),
        }) }),
    ]));
  });

  it('updates broader known GA tariffs without hardcoded rates or rewriting unchanged components', async () => {
    seedCopilot((_file, document) => {
      const sol = document.models?.find((model: any) => model.identity.rawId === 'gpt-6.1-sol');
      if (sol) {
        sol.tariffs[0].components.input.price = '999';
        sol.tariffs[0].components.output.price = '10';
        sol.tariffs[0].components.reasoning.price = '10';
      }
    });
    const increasedOutput = realPricing.toString().replace(
      '$10.00</td></tr><tr><td>GPT-6.1 Sol',
      '$12.00</td></tr><tr><td>GPT-6.1 Sol',
    );
    expect(increasedOutput).not.toBe(realPricing.toString());
    await captureSources(evidence, fakeFetch(catalog(), Buffer.from(increasedOutput)));
    const previous = structuredClone(copilotModel('gpt-6.1-sol'));
    expect(proposeCopilotPricing(cwd, evidence).changedModels).toContain('gpt-6.1-sol');
    const changed = copilotModel('gpt-6.1-sol');
    expect(changed.tariffs[0].components.input.price).toBe('2');
    expect(changed.tariffs[0].components.output.price).toBe('12');
    expect(changed.tariffs[0].components.reasoning.price).toBe('12');
    expect(changed.tariffs[0].components.reasoning.provenance).toEqual(changed.provenance);
    expect(changed.tariffs[1]).toEqual(previous.tariffs[1]);
  });

  it('retains the prior tariff when an output change has an unverified reasoning relationship', async () => {
    seedCopilot((_file, document) => {
      const sol = document.models?.find((model: any) => model.identity.rawId === 'gpt-6.1-sol');
      if (sol) sol.tariffs[0].components.reasoning.price = '9';
    });
    const previous = structuredClone(copilotModel('gpt-6.1-sol'));
    const increasedOutput = realPricing.toString().replace(
      '$10.00</td></tr><tr><td>GPT-6.1 Sol',
      '$12.00</td></tr><tr><td>GPT-6.1 Sol',
    );
    await captureSources(evidence, fakeFetch(catalog(), Buffer.from(increasedOutput)));

    const result = proposeCopilotPricing(cwd, evidence);
    expect(result.changedModels).not.toContain('gpt-6.1-sol');
    expect(copilotModel('gpt-6.1-sol')).toEqual(previous);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ model: 'gpt-6.1-sol', status: 'retained-prior-facts',
        message: expect.stringContaining('reasoning-rate relationship is unverified') }),
    ]));
  });

  it('uses the declared model column and extends short GA receipts with adjacent captured text', async () => {
    seedCopilot();
    const pricing = realPricing.toString().replace(/GPT-6\.1 Terra/g, 'GPT-5.4');
    const models = realModels.toString()
      .replace('<th scope="col">Model name</th><th scope="col">Provider</th><th scope="col">Release status</th>',
        '<th scope="col">Provider</th><th scope="col">Model name</th><th scope="col">Release status</th>')
      .replace('<th scope="row">GPT-6.1 Terra</th><td>OpenAI</td><td>GA</td>',
        '<td>OpenAI</td><th scope="row">GPT-5.4</th><td>GA</td>');
    expect(pricing).not.toBe(realPricing.toString());
    expect(models).not.toBe(realModels.toString());
    await captureSources(evidence, async (url: string) => {
      if (url.includes('models-and-pricing')) return new Response(pricing, { status: 200 });
      if (url.includes('/supported-models')) return new Response(models, { status: 200 });
      return fakeFetch()(url);
    });

    expect(proposeCopilotPricing(cwd, evidence).changedModels).toContain('gpt-5.4');
    const claim = JSON.parse(fs.readFileSync(path.join(evidence, 'proposal.json'), 'utf8')).changes
      .find((item: any) => item.file === copilotFiles[0]);
    expect(claim.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ model: 'gpt-5.4',
        quote: expect.stringMatching(/GPT-5\.4.*Gemini 3\.8 Flash/) }),
    ]));
    expect(buildReport(cwd, evidence)).not.toBeNull();
  });

  it('validates generated tariffs by model while retaining independently evidenced source edits', () => {
    seedCopilot();
    proposeCopilotPricing(cwd, evidence);
    const proposalPath = path.join(evidence, 'proposal.json');
    const proposal = JSON.parse(fs.readFileSync(proposalPath, 'utf8'));
    const amend = (file: string, update: (document: any) => void, fields: string[]) => {
      const document = JSON.parse(fs.readFileSync(path.join(cwd, file), 'utf8'));
      update(document);
      write(cwd, file, json(document));
      const claim = proposal.changes.find((item: any) => item.file === file);
      claim.afterSha256 = hash(fs.readFileSync(path.join(cwd, file)));
      claim.evidence.push({ source: 'openai-models', quote, fields });
    };
    const sourceFile = copilotFiles[0];
    amend(sourceFile, document => {
      document.models.reverse();
      const sol = document.models.find((model: any) => model.identity.rawId === 'gpt-6.1-sol');
      sol.limits = { contextTokens: 128000, provenance: sol.provenance };
      const unpriced = structuredClone(sol);
      unpriced.identity = {
        key: 'copilot/unpriced-review-fixture', provider: 'copilot',
        rawId: 'unpriced-review-fixture', lookupId: 'unpriced-review-fixture',
      };
      delete unpriced.tariffs;
      document.models.push(unpriced);
    }, ['limits', 'identity']);
    amend(targetFile, document => { document.routing[0].context = 128000; }, ['routing']);
    fs.writeFileSync(proposalPath, json(proposal));

    const report = buildReport(cwd, evidence);
    const sourceChange = report.changes.find((item: any) => item.file === sourceFile);
    const targetChange = report.changes.find((item: any) => item.file === targetFile);
    expect(sourceChange.addedModels).toContain('copilot/unpriced-review-fixture');
    expect(sourceChange.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ pointer: expect.stringContaining('/limits') }),
    ]));
    expect(targetChange.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ pointer: '/routing/0/context' }),
    ]));
  });

  it('unchanged Copilot price evidence does not churn provenance reports or PRs', async () => {
    for (const directory of ['scripts/model-information', 'shared/model-information']) {
      fs.cpSync(path.join(root, directory), path.join(cwd, directory), { recursive: true });
    }
    write(cwd, rawFile, fs.readFileSync(path.join(root, rawFile)));
    copyLegacyPricing(cwd);
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(cwd, 'node_modules'), 'dir');
    const compileArgs = [path.join(cwd, 'scripts/model-information/compile.cjs')];
    seedCopilot();
    execFileSync(process.execPath, compileArgs, { cwd, stdio: 'pipe' });
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'compiled baseline fixtures');
    for (const name of ['base-revision', 'review-base-revision']) {
      fs.writeFileSync(path.join(evidence, name), git(cwd, 'rev-parse', 'HEAD'));
    }
    proposeCopilotPricing(cwd, evidence);
    execFileSync(process.execPath, compileArgs, { cwd, stdio: 'pipe' });
    write(cwd, 'shared/model-information/maintenance-report.json', json(buildReport(cwd, evidence)));
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'reviewed fixture prices');
    fs.writeFileSync(path.join(evidence, 'base-revision'), git(cwd, 'rev-parse', 'HEAD'));
    const before = copilotFiles.map((file: string) => fs.readFileSync(path.join(cwd, file)));
    const oldReport = fs.readFileSync(path.join(cwd, 'shared/model-information/maintenance-report.json'));
    const oldProjections = projections.map((file: string) => fs.readFileSync(path.join(cwd, file)));
    const equivalent = realPricing.toString().replace(/\$(\d+\.\d+)/g, (_match, price) => `$${price}00`)
      .replace(/<tbody>([\s\S]*?)<\/tbody>/g, (_body, content) =>
        `<tbody>${(content.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) || []).reverse().join('')}</tbody>`);
    await captureSources(evidence, fakeFetch(catalog(), Buffer.from(equivalent)));
    expect(proposeCopilotPricing(cwd, evidence).changedModels).toEqual([]);
    execFileSync(process.execPath, [...compileArgs, '--check'], { cwd, stdio: 'pipe' });
    expect(buildReport(cwd, evidence)).toBeNull();
    expect(copilotFiles.map((file: string) => fs.readFileSync(path.join(cwd, file)))).toEqual(before);
    expect(fs.readFileSync(path.join(cwd, 'shared/model-information/maintenance-report.json'))).toEqual(oldReport);
    expect(projections.map((file: string) => fs.readFileSync(path.join(cwd, file)))).toEqual(oldProjections);
    expect(git(cwd, 'status', '--porcelain')).toBe('');
  });

  it('reports incomplete Copilot pricing without inventing components', async () => {
    seedCopilot();
    const before = fs.readFileSync(path.join(cwd, copilotFiles[0]));
    const previousSol = structuredClone(copilotModel('gpt-6.1-sol'));
    expect(negativePricing.missingComponent.model).toBe('GPT-6.1 Sol');
    // Negative evidence is derived only by deleting a real captured cached-input component.
    const incomplete = realPricing.toString().replace(
      /(<td>GPT-6\.1 Sol<\/td>[\s\S]*?<td[^>]*>\$2\.00<\/td><td[^>]*>)\$0\.10(<\/td>)/, '$1$2',
    );
    expect(incomplete).not.toBe(realPricing.toString());
    await captureSources(evidence, fakeFetch(catalog(), Buffer.from(incomplete)));
    const result = proposeCopilotPricing(cwd, evidence);
    expect(result.changedModels).not.toContain('gpt-6.1-sol');
    expect(copilotModel('gpt-6.1-sol')).toEqual(previousSol);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ model: 'gpt-6.1-sol', status: 'retained-prior-facts',
        message: expect.stringContaining('numeric price') }),
    ]));
    const next = JSON.parse(fs.readFileSync(path.join(cwd, copilotFiles[0]), 'utf8'));
    expect(next.models.filter((model: any) => model.identity.rawId !== 'gpt-6.1-terra'))
      .toEqual(JSON.parse(before.toString()).models);
    expect(copilotModel('mai-code-1.1-flash').tariffs[0].components.cacheWrite.price).toEqual({ unavailable: true });
  });

  it('retains all prior Copilot facts and reports the source when the negative capture fixture fails', async () => {
    seedCopilot();
    const before = [...copilotFiles, targetFile].map((file: string) => fs.readFileSync(path.join(cwd, file)));
    const failure = negativePricing.failedCapture;
    await captureSources(evidence, async (url: string) => url.includes('models-and-pricing')
      ? new Response(failure.body, { status: failure.status }) : fakeFetch()(url));
    const manifest = JSON.parse(fs.readFileSync(path.join(evidence, 'captures.json'), 'utf8'));
    expect(manifest.sources.find((source: any) => source.id === failure.source)).toMatchObject({
      status: 'failed', errors: [expect.stringContaining('HTTP 503')],
    });
    expect(() => proposeCopilotPricing(cwd, evidence)).toThrow('copilot-pricing');
    expect([...copilotFiles, targetFile].map((file: string) => fs.readFileSync(path.join(cwd, file)))).toEqual(before);
    expect(git(cwd, 'status', '--porcelain')).toBe('');
  });

  it('independently rejects altered Copilot component receipts and generator bypasses', () => {
    seedCopilot();
    proposeCopilotPricing(cwd, evidence);
    const file = copilotFiles[0];
    const document = JSON.parse(fs.readFileSync(path.join(cwd, file), 'utf8'));
    document.models.find((model: any) => model.identity.rawId === 'gpt-6.1-terra').tariffs[0].components.input.price = '0';
    write(cwd, file, json(document));
    const proposalPath = path.join(evidence, 'proposal.json');
    const proposal = JSON.parse(fs.readFileSync(proposalPath, 'utf8'));
    const claim = proposal.changes.find((item: any) => item.file === file);
    claim.afterSha256 = hash(fs.readFileSync(path.join(cwd, file)));
    fs.writeFileSync(proposalPath, json(proposal));
    expect(() => buildReport(cwd, evidence)).toThrow('independently reconstructed');
    delete claim.generator;
    fs.writeFileSync(proposalPath, json(proposal));
    expect(() => buildReport(cwd, evidence)).toThrow('deterministic captured-price receipts');
  });

  it('reports malformed attached promotion footnotes with model and source while retaining prior facts', async () => {
    seedCopilot();
    const malformed = realPricing.toString().replace('through December 31, 2026.', 'through an undocumented date.');
    await captureSources(evidence, fakeFetch(catalog(), Buffer.from(malformed)));
    const before = JSON.parse(fs.readFileSync(path.join(cwd, targetFile), 'utf8'));
    const result = proposeCopilotPricing(cwd, evidence);
    expect(result.changedModels).not.toContain('gemini-3.8-flash');
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'copilot-pricing', model: 'gemini-3.8-flash',
        status: 'retained-prior-facts', message: expect.stringContaining('promotion/successor footnote') }),
    ]));
    expect(copilotModel('gemini-3.8-flash')).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(path.join(cwd, targetFile), 'utf8'))).toEqual(before);
  });

  it('records promotion and post_promotion pairs, treats unchanged pairs as a no-op, and requires reconciliation on change', async () => {
    seedCopilot();
    const withSuccessors = realPricing.toString()
      .replace(
        'through December 31, 2026.',
        'through December 31, 2026. Starting January 1, 2027, pricing is $1.50 per 1M input tokens, $0.15 per 1M cached input tokens, and $7.50 per 1M output tokens.',
      )
      .replace(
        'until December 1, 2026.',
        'until December 1, 2026. Starting December 1, 2026, pricing is $4.00 per 1M input tokens, $0.20 per 1M cached input tokens, and $20.00 per 1M output tokens.',
      );
    await captureSources(evidence, fakeFetch(catalog(), Buffer.from(withSuccessors)));
    const first = proposeCopilotPricing(cwd, evidence);
    expect(first.changedModels).toEqual(expect.arrayContaining(['gemini-3.8-flash', 'gemini-4-argon']));
    for (const [id, boundary, promo, post] of [
      ['gemini-3.8-flash', '2027-01-01T00:00:00.000Z', ['0.75', '0.075', { unavailable: true }, '3.75'], ['1.5', '0.15', { unavailable: true }, '7.5']],
      ['gemini-4-argon', '2026-12-01T00:00:00.000Z', ['2', '0.1', { unavailable: true }, '10'], ['4', '0.2', { unavailable: true }, '20']],
    ] as const) {
      const model = copilotModel(id);
      expect(model.tariffs).toHaveLength(2);
      expect(model.tariffs[0]).toMatchObject({ tier: 'default', effectiveUntil: boundary, successor: 'post_promotion' });
      expect(model.tariffs[1]).toMatchObject({ tier: 'post_promotion', effectiveFrom: boundary });
      expect(['input', 'cachedInput', 'cacheWrite', 'output'].map(key => model.tariffs[0].components[key].price)).toEqual(promo);
      expect(['input', 'cachedInput', 'cacheWrite', 'output'].map(key => model.tariffs[1].components[key].price)).toEqual(post);
      expect(model.tariffs[1].provenance).toEqual(model.provenance);
    }
    expect(first.diagnostics.filter((entry: any) => entry.status === 'promotion-with-successor')).toHaveLength(2);
    expect(first.diagnostics.filter((entry: any) => entry.status === 'promotion-without-successor')).toHaveLength(0);
    expect(buildReport(cwd, evidence)).not.toBeNull();

    // Commit recorded pair and verify an equivalent recapture is a no-op.
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'recorded promo successors');
    for (const name of ['base-revision', 'review-base-revision']) {
      fs.writeFileSync(path.join(evidence, name), git(cwd, 'rev-parse', 'HEAD'));
    }
    const beforeGemini = fs.readFileSync(path.join(cwd, copilotFiles[2]));
    const equivalent = withSuccessors.replace('$4.00 per 1M input tokens', '$4.000 per 1M input tokens');
    await captureSources(evidence, fakeFetch(catalog(), Buffer.from(equivalent)));
    const rerun = proposeCopilotPricing(cwd, evidence);
    expect(rerun.changedModels).toEqual([]);
    expect(rerun.diagnostics.filter((entry: any) => entry.status === 'promotion-with-successor')).toHaveLength(2);
    expect(fs.readFileSync(path.join(cwd, copilotFiles[2]))).toEqual(beforeGemini);
    expect(buildReport(cwd, evidence)).toBeNull();

    // A changed successor rate or removed footnote on an existing pair requires explicit reconciliation.
    const changedRate = withSuccessors.replace('$4.00 per 1M input tokens', '$4.50 per 1M input tokens');
    await captureSources(evidence, fakeFetch(catalog(), Buffer.from(changedRate)));
    const changedResult = proposeCopilotPricing(cwd, evidence);
    expect(changedResult.changedModels).not.toContain('gemini-4-argon');
    expect(changedResult.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ model: 'gemini-4-argon', status: 'retained-prior-facts',
        message: expect.stringContaining('explicit reconciliation') }),
    ]));
    expect(fs.readFileSync(path.join(cwd, copilotFiles[2]))).toEqual(beforeGemini);

    await captureSources(evidence, fakeFetch(catalog(), realPricing));
    const droppedResult = proposeCopilotPricing(cwd, evidence);
    expect(droppedResult.changedModels).not.toContain('gemini-4-argon');
    expect(droppedResult.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ model: 'gemini-4-argon', status: 'retained-prior-facts',
        message: expect.stringContaining('explicit reconciliation') }),
    ]));
    expect(fs.readFileSync(path.join(cwd, copilotFiles[2]))).toEqual(beforeGemini);
  });

  it('retains prior facts for mismatched successor dates, extra prose, invalid dates, or numeric cacheWrite rows', async () => {
    seedCopilot();
    const cases: Array<[string, string, string]> = [
      [
        'gemini-4-argon',
        realPricing.toString().replace(
          'until December 1, 2026.',
          'until December 1, 2026. Starting December 2, 2026, pricing is $4.00 per 1M input tokens, $0.20 per 1M cached input tokens, and $20.00 per 1M output tokens.',
        ),
        'promotion/successor footnote',
      ],
      [
        'gemini-3.8-flash',
        realPricing.toString().replace(
          'through December 31, 2026.',
          'through December 31, 2026. Starting February 30, 2027, pricing is $1.50 per 1M input tokens, $0.15 per 1M cached input tokens, and $7.50 per 1M output tokens.',
        ),
        'Invalid successor start date',
      ],
      [
        'gemini-4-argon',
        realPricing.toString().replace(
          'Gemini 4 Argon is available at the promotional pricing of',
          'Gemini 4 Argon is available at the Enterprise-only promotional pricing of',
        ).replace(
          'until December 1, 2026.',
          'until December 1, 2026. Starting December 1, 2026, pricing is $4.00 per 1M input tokens, $0.20 per 1M cached input tokens, and $20.00 per 1M output tokens.',
        ),
        'promotion/successor footnote',
      ],
      [
        'gemini-4-argon',
        realPricing.toString().replace(
          'until December 1, 2026.',
          'until December 1, 2026. Starting December 1, 2026, pricing is $4.00 per 1M input tokens, $0.20 per 1M cached input tokens, and $20.00 per 1M output tokens. Subject to change.',
        ),
        'promotion/successor footnote',
      ],
      [
        'gpt-6.1-terra',
        realPricing.toString()
          .replace('<tr><td>GPT-6.1 Terra</td><td>GA</td><td>Versatile</td><td>Long context</td><td>&gt; 272K</td><td style="text-align:right">$2.00</td><td style="text-align:right">$0.10</td><td style="text-align:right">$2.50</td><td style="text-align:right">$7.50</td></tr>', '')
          .replace(
            '<tr><td>GPT-6.1 Terra</td><td>GA</td><td>Versatile</td><td>Default</td><td>≤ 272K</td>',
            '<tr><td>GPT-6.1 Terra<sup><a href="#user-content-fn-terra-promo">9</a></sup></td><td>GA</td><td>Versatile</td><td>Default</td><td>Not applicable</td>',
          ) + '\n<li id="user-content-fn-terra-promo"><p>GPT-6.1 Terra is available at the promotional pricing of $1.00 per 1M input tokens, $0.05 per 1M cached input tokens, and $5.00 per 1M output tokens until December 1, 2026. Starting December 1, 2026, pricing is $2.00 per 1M input tokens, $0.10 per 1M cached input tokens, and $10.00 per 1M output tokens.</p></li>',
        'promotion/successor footnote',
      ],
    ];
    for (const [modelId, html, expectedMessage] of cases) {
      expect(html).not.toBe(realPricing.toString());
      await captureSources(evidence, fakeFetch(catalog(), Buffer.from(html)));
      const result = proposeCopilotPricing(cwd, evidence);
      expect(result.changedModels).not.toContain(modelId);
      expect(result.diagnostics).toEqual(expect.arrayContaining([
        expect.objectContaining({ source: 'copilot-pricing', model: modelId,
          status: 'retained-prior-facts', message: expect.stringContaining(expectedMessage) }),
      ]));
    }
  });

  it('rejects a new successor when an existing default tariff has a distinct reasoning rate', async () => {
    const withArgonSuccessor = realPricing.toString().replace(
      'until December 1, 2026.',
      'until December 1, 2026. Starting December 1, 2026, pricing is $4.00 per 1M input tokens, $0.20 per 1M cached input tokens, and $20.00 per 1M output tokens.',
    );
    seedCopilot((file, document) => {
      if (file !== copilotFiles[2]) return;
      const argon = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')).models
        .find((model: any) => model.identity.rawId === 'gemini-4-argon');
      const seeded = structuredClone(argon);
      seeded.tariffs[0].components.reasoning = { price: '9', provenance: seeded.tariffs[0].provenance };
      document.models.push(seeded);
    });
    const beforeDistinct = structuredClone(copilotModel('gemini-4-argon'));
    await captureSources(evidence, fakeFetch(catalog(), Buffer.from(withArgonSuccessor)));
    const distinctResult = proposeCopilotPricing(cwd, evidence);
    expect(distinctResult.changedModels).not.toContain('gemini-4-argon');
    expect(distinctResult.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ model: 'gemini-4-argon', status: 'retained-prior-facts',
        message: expect.stringContaining('reasoning-rate relationship is unverified') }),
    ]));
    expect(copilotModel('gemini-4-argon')).toEqual(beforeDistinct);
  });

  it('preserves matching reasoning rates across successor transitions and unchanged reruns', async () => {
    const withArgonSuccessor = realPricing.toString().replace(
      'until December 1, 2026.',
      'until December 1, 2026. Starting December 1, 2026, pricing is $4.00 per 1M input tokens, $0.20 per 1M cached input tokens, and $20.00 per 1M output tokens.',
    );
    seedCopilot((file, document) => {
      if (file !== copilotFiles[2]) return;
      const argon = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')).models
        .find((model: any) => model.identity.rawId === 'gemini-4-argon');
      const seeded = structuredClone(argon);
      seeded.tariffs[0].components.reasoning = { price: '10', provenance: seeded.tariffs[0].provenance };
      document.models.push(seeded);
    });
    await captureSources(evidence, fakeFetch(catalog(), Buffer.from(withArgonSuccessor)));
    const matchedResult = proposeCopilotPricing(cwd, evidence);
    expect(matchedResult.changedModels).toContain('gemini-4-argon');
    const updated = copilotModel('gemini-4-argon');
    expect(updated.tariffs[0].components.reasoning.price).toBe('10');
    expect(updated.tariffs[1].components.reasoning.price).toBe('20');
    expect(updated.tariffs[1].components.reasoning.provenance).toEqual(updated.tariffs[1].components.output.provenance);
    expect(buildReport(cwd, evidence)).not.toBeNull();

    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'recorded reasoning successor');
    for (const name of ['base-revision', 'review-base-revision']) {
      fs.writeFileSync(path.join(evidence, name), git(cwd, 'rev-parse', 'HEAD'));
    }
    const beforeRerun = fs.readFileSync(path.join(cwd, copilotFiles[2]));
    const rerunResult = proposeCopilotPricing(cwd, evidence);
    expect(rerunResult.changedModels).toEqual([]);
    expect(fs.readFileSync(path.join(cwd, copilotFiles[2]))).toEqual(beforeRerun);
    expect(buildReport(cwd, evidence)).toBeNull();
  });

  it('captures URL, scope, exact bytes/hash, time and governed import counts', () => {
    const captures = loadCaptures(evidence);
    expect(captures).toHaveLength(sources.length);
    expect(captures.every((item: { status: string }) => item.status === 'ok')).toBe(true);
    expect(captures.find((item: { id: string }) => item.id === 'openrouter-models')).toMatchObject({
      sha256: hash(catalog()), url: 'https://openrouter.ai/api/v1/models',
      import: { accepted: 1, rejected: 0, collisions: [], excluded: [] },
      scope: expect.stringContaining('NOT native-provider'),
    });
    expect(fs.readFileSync(path.join(evidence, 'openai-models.txt'), 'utf8')).toBe(quote);
  });

  it('rejects modified captures even when their writable manifest is rewritten to match', () => {
    const trustedDigest = hash(fs.readFileSync(path.join(evidence, 'captures.json')));
    const captures = JSON.parse(fs.readFileSync(path.join(evidence, 'captures.json'), 'utf8'));
    const source = captures.sources.find((item: { id: string }) => item.id === 'openai-models');
    const textPath = path.join(evidence, 'openai-models.txt');
    fs.writeFileSync(textPath, 'Fabricated official source evidence with a matching writable hash.');
    source.textSha256 = hash(fs.readFileSync(textPath));
    fs.writeFileSync(path.join(evidence, 'captures.json'), json(captures));
    expect(() => loadCaptures(evidence, trustedDigest)).toThrow('Trusted capture manifest mismatch');
  });

  it('requires a well-formed trusted capture manifest', () => {
    expect(() => loadCaptures(evidence, '{')).toThrow('Trusted capture manifest mismatch');
    const manifest = JSON.parse(fs.readFileSync(path.join(evidence, 'captures.json'), 'utf8'));
    manifest.sources = null;
    fs.writeFileSync(path.join(evidence, 'captures.json'), json(manifest));
    expect(() => loadCaptures(evidence)).toThrow('invalid or duplicate source record');
  });

  it('decodes document entities once while retaining literal entity evidence', () => {
    expect(documentText(Buffer.from(
      '<p>&amp;lt;model&amp;gt; &amp;amp; &quot;exact&quot; &#39;quote&#39;&nbsp;&#160;&lt;literal&gt;</p>',
    ))).toBe('&lt;model&gt; &amp; "exact" \'quote\' <literal>');
  });

  it('uses private atomic captures without following pre-existing file symlinks', async () => {
    const sentinel = path.join(cwd, 'must-not-overwrite');
    fs.writeFileSync(sentinel, 'unchanged');
    fs.unlinkSync(path.join(evidence, 'openai-models.raw'));
    fs.symlinkSync(sentinel, path.join(evidence, 'openai-models.raw'));
    fs.chmodSync(evidence, 0o755);
    await captureSources(evidence, fakeFetch());
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('unchanged');
    expect(fs.lstatSync(path.join(evidence, 'openai-models.raw')).isSymbolicLink()).toBe(false);
    expect(fs.statSync(evidence).mode & 0o777).toBe(0o700);
    for (const file of fs.readdirSync(evidence).filter(name => /\.(raw|txt|json)$/.test(name))) {
      expect(fs.statSync(path.join(evidence, file)).mode & 0o777).toBe(0o600);
    }
    expect(fs.readdirSync(evidence).some(name => name.startsWith('.capture-'))).toBe(false);
    expect(loadCaptures(evidence)).toHaveLength(sources.length);
  });

  it('rejects a symlinked evidence directory or unsafe source ID before retrieval', async () => {
    const link = path.join(cwd, 'evidence-link');
    fs.symlinkSync(evidence, link, 'dir');
    const fetcher = jest.fn(fakeFetch());
    await expect(captureSources(link, fetcher)).rejects.toThrow('not a symlink');
    await expect(captureSources(evidence, fetcher, [{
      ...sources[0], id: '../outside-evidence',
    }])).rejects.toThrow('Unsafe capture source ID');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('is a true no-op across retrieval times, API formatting and decimal-equivalent prices', async () => {
    const oldRaw = fs.readFileSync(path.join(cwd, rawFile));
    const oldMetadata = fs.readFileSync(path.join(cwd, metadataFile));
    await captureSources(evidence, fakeFetch(Buffer.from(JSON.stringify({
      data: [{ ...priced('openai/fixture', '0.000001000'), description: 'new marketing copy' }],
      total_count: 1, links: { next: null },
    }, null, 4))));
    expect(refreshImport(cwd, evidence)).toBe(false);
    expect(fs.readFileSync(path.join(cwd, rawFile))).toEqual(oldRaw);
    expect(fs.readFileSync(path.join(cwd, metadataFile))).toEqual(oldMetadata);
    expect(buildReport(cwd, evidence)).toBeNull();
    expect(git(cwd, 'status', '--porcelain')).toBe('');
  });

  it('also blocks attempts to pin description-only capture churn outside the refresh helper', async () => {
    const bytes = catalog([{ ...priced(), description: 'Unchanged facts' }]);
    await captureSources(evidence, fakeFetch(bytes));
    const capture = loadCaptures(evidence).find((item: { id: string }) => item.id === 'openrouter-models');
    const snapshot = inspectCatalogue(bytes, capture).snapshot;
    write(cwd, rawFile, bytes);
    write(cwd, metadataFile, json(Object.fromEntries(
      ['source', 'revision', 'retrievedAt', 'sha256', 'license'].map(key => [key, snapshot[key]]),
    )));
    expect(() => buildReport(cwd, evidence)).toThrow('no material model facts');
  });

  it('pins material import changes and emits explicit source-disappearance review without retirement', async () => {
    await captureSources(evidence, fakeFetch(catalog([priced('openai/new-fixture', '0.0000005')])));
    expect(refreshImport(cwd, evidence)).toBe(true);
    const report = buildReport(cwd, evidence);
    expect(report.status).toBe('proposed-awaiting-human-review');
    expect(report.changes.map((item: { file: string }) => item.file)).toEqual([rawFile, metadataFile].sort());
    expect(report.runtimeConsumerEffects).toEqual([]);
    expect(report.backendScopedFallbackEffects).toEqual([
      expect.objectContaining({ file: rawFile, changes: expect.any(Array) }),
    ]);
    expect(report.importedMedianEstimateEffects).toEqual([{
      file: rawFile, changes: expect.arrayContaining([
        { pointer: '/importedOnlyBackendMedian/pricing/input', before: '1', after: '0.5' },
        { pointer: '/importedOnlyBackendMedian/pricing/cachedInput', before: '0.1', after: '0.05' },
      ]),
    }]);
    expect(report.historicalLookupEffects).toEqual([
      expect.objectContaining({ file: rawFile, changes: expect.any(Array) }),
    ]);
    expect(report.impactInterpretation).toMatchObject({
      backendScopedFallbackEffects: expect.stringContaining('only when this fallback is selected'),
      importedMedianEstimateEffects: expect.stringContaining('affect accounting and budgets'),
      historicalLookupEffects: expect.stringContaining('not budget-active tariff changes'),
    });
    expect(report.changes.find((item: { file: string }) => item.file === rawFile)).toMatchObject({
      addedModels: ['openai/new-fixture'], removedModels: ['openai/fixture'],
      reviewRequired: expect.arrayContaining(['source-or-record-disappearance-not-proof-of-retirement']),
    });
    const metadata = JSON.parse(fs.readFileSync(path.join(cwd, metadataFile), 'utf8'));
    expect(metadata.source).toBe('https://openrouter.ai/api/v1/models');
    expect(metadata.sha256).toBe(hash(fs.readFileSync(path.join(cwd, rawFile))));
    expect(metadata.license).toContain('no license rights inferred');
    expect(report.reviewRequired).toEqual(['All model-fact changes require human review; no auto-merge or publication.']);
    expect(report.roundingTolerance).toMatch(/Zero/);
    expect(fs.readFileSync(path.join(cwd, snapshotFile), 'utf8')).not.toContain('retired');
  });

  it('reports exact imported-only component medians and donor changes without inventing cache-write prices', () => {
    const before = catalog([priced('openai/a', '0'), priced('openai/b', '0.00000000000000000001')]);
    const after = catalog([priced('openai/a', '0'), priced('openai/b', '0.00000000000000000003')]);
    expect(importedMedianFacts(before)).toEqual({
      pricing: { input: '0.000000000000005', cachedInput: '0.0000000000000005',
        cacheWrite: null, output: '2', reasoning: '2' },
      donorCount: 2,
      componentDonors: { input: 2, cachedInput: 2, cacheWrite: 0, output: 2, reasoning: 2 },
    });
    expect(importedMedianEffects(before, after)).toEqual(expect.arrayContaining([
      { pointer: '/importedOnlyBackendMedian/pricing/input',
        before: '0.000000000000005', after: '0.000000000000015' },
    ]));
    expect(importedMedianFacts(catalog([]))).toBeNull();
    expect(importedMedianEffects(before, before)).toEqual([]);
    expect(importedMedianEffects(catalog([]), before)).toEqual(expect.arrayContaining([
      expect.objectContaining({ pointer: '/importedOnlyBackendMedian', before: null }),
    ]));
    const mixed = catalog([
      { ...priced('openai/a', '0'), pricing: {
        prompt: '0', completion: '0', input_cache_read: '0', input_cache_write: '0.000004',
      } },
      priced('openai/b', '0.000002'),
      { ...priced('openai/c', '0.000003'), pricing: {
        ...priced().pricing, overrides: [{ min_prompt_tokens: 64000, prompt: '0.000002' }],
      } },
    ]);
    expect(importedMedianFacts(mixed)).toEqual({
      pricing: { input: '1', cachedInput: '0.1', cacheWrite: '4', output: '1', reasoning: '1' },
      donorCount: 2,
      componentDonors: { input: 2, cachedInput: 2, cacheWrite: 1, output: 2, reasoning: 2 },
    });
  });

  it('detects raw effort/context and threshold drift even when projected base token prices are unchanged', async () => {
    const bytes = catalog([{
      ...priced(), context_length: 128000, supported_parameters: ['reasoning'],
      pricing: { ...priced().pricing, overrides: [{ min_prompt_tokens: 64000, prompt: '0.000002' }] },
    }]);
    await captureSources(evidence, fakeFetch(bytes));
    expect(refreshImport(cwd, evidence)).toBe(true);
    expect(buildReport(cwd, evidence).changes[0].changes).toEqual(expect.arrayContaining([
      { pointer: '/data/@id=openai~1fixture/context', before: null, after: 128000 },
      { pointer: '/data/@id=openai~1fixture/parameters/0', before: null, after: 'reasoning' },
    ]));
  });

  it('tracks lookup aliases, normalized modality sets, and exact-ID-first runtime pricing', async () => {
    const old = catalog([
      { ...priced('google/gemma-4-31b-it', '0'), canonical_slug: 'google/gemma-4-31b-it',
        architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
      { ...priced('openai/alias-competitor', '0.00000012'), canonical_slug: 'google/gemma-4-31b-it' },
    ]);
    const reversed = catalog([
      { ...priced('openai/alias-competitor', '0.00000012'), canonical_slug: 'google/gemma-4-31b-it' },
      { ...priced('google/gemma-4-31b-it', '0.0000000625'), canonical_slug: 'google/gemma-4-31b-it',
        architecture: { input_modalities: ['image', 'text'], output_modalities: ['text'] } },
    ]);
    expect(catalogueFacts(old)).not.toEqual(catalogueFacts(reversed));
    expect(runtimeResolutionFacts(old)['@lookup=gemma-4-31b-it'].pricing.input).toBe(0);
    expect(runtimeResolutionFacts(reversed)['@lookup=gemma-4-31b-it'].pricing.input).toBe(0.0625);

    await captureSources(evidence, fakeFetch(old));
    expect(refreshImport(cwd, evidence)).toBe(true);
    const capture = loadCaptures(evidence).find((item: { id: string }) => item.id === 'openrouter-models');
    write(cwd, snapshotFile, json(inspectCatalogue(old, capture).snapshot));
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'original alias winners');
    fs.writeFileSync(path.join(evidence, 'base-revision'), git(cwd, 'rev-parse', 'HEAD'));
    fs.writeFileSync(path.join(evidence, 'review-base-revision'), git(cwd, 'rev-parse', 'HEAD'));
    await captureSources(evidence, fakeFetch(reversed));
    expect(refreshImport(cwd, evidence)).toBe(true);
    const report = buildReport(cwd, evidence);
    const changes = report.changes.find((item: { file: string }) => item.file === rawFile).changes;
    expect(changes).toEqual(expect.arrayContaining([
      { pointer: '/runtimeResolution/@lookup=gemma-4-31b-it/pricing/input', before: 0, after: 0.0625 },
    ]));
    expect(changes.some((change: { pointer: string }) => change.pointer.startsWith('/data'))).toBe(true);
    expect(report.changes.find((item: { file: string }) => item.file === rawFile).reviewRequired)
      .toContain('pricing-including-decreases-and-expiry');
    expect(report.historicalLookupEffects[0].changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ pointer: expect.stringContaining('/@lookup=gemma-4-31b-it/pricing') }),
    ]));
  });

  it('reports only fixed backend-scoped imported rates and marks estimated cached-input rates', () => {
    const before = catalog([{
      ...priced('tencent/hy3', '0.000000132'),
      pricing: {
        prompt: '0.000000132', completion: '0.000000528', input_cache_read: '0.000000033',
        overrides: [{ utc_start: 0, utc_end: 1600, prompt: '0.000000132' }],
      },
    }, {
      ...priced('openai/gpt-oss-20b', '0.000000075'),
    }, {
      ...priced('deepseek/deepseek-chat-v3-0324', '0.00000029'),
      pricing: { prompt: '0.00000029', completion: '0.00000114', input_cache_read: '0.00000011' },
    }]);
    const after = catalog([{
      ...priced('tencent/hy3', '0.00000014'),
      pricing: { prompt: '0.00000014', completion: '0.00000058', input_cache_read: '0.000000035' },
    }, {
      ...priced('openai/gpt-oss-20b', '0.00000003'),
    }, {
      ...priced('deepseek/deepseek-chat-v3-0324', '0.00000025'),
      pricing: { prompt: '0.00000025', completion: '0.000001' },
    }]);

    expect(backendScopedFallbackFacts(before)).not.toHaveProperty('openrouter/tencent/hy3');
    expect(backendScopedFallbackFacts(after)['openrouter/tencent/hy3']).toEqual({
      exists: true,
      pricing: {
        modelId: 'tencent/hy3', input: '0.14', output: '0.58',
        cachedInput: '0.035', cacheWrite: null,
      },
    });
    expect(backendScopedFallbackFacts(after)['openrouter/deepseek/deepseek-chat-v3-0324']).toMatchObject({
      pricing: { cachedInput: '0.025' },
      estimatedComponents: ['cachedInput'],
    });
    expect(backendScopedFallbackEffects(before, after)).toContainEqual({
      pointer: '/backendScopedFallback/openrouter~1tencent~1hy3',
      before: null,
      after: {
        exists: true,
        pricing: {
          modelId: 'tencent/hy3', input: '0.14', output: '0.58',
          cachedInput: '0.035', cacheWrite: null,
        },
      },
    });
    expect(backendScopedFallbackEffects(before, after)).toEqual(expect.arrayContaining([
      {
        pointer: '/backendScopedFallback/openrouter~1deepseek~1deepseek-chat-v3-0324/estimatedComponents',
        before: null,
        after: ['cachedInput'],
      },
      {
        pointer: '/backendScopedFallback/openrouter~1deepseek~1deepseek-chat-v3-0324/pricing/cachedInput',
        before: '0.11',
        after: '0.025',
      },
      {
        pointer: '/backendScopedFallback/openrouter~1deepseek~1deepseek-chat-v3-0324/pricing/input',
        before: '0.29',
        after: '0.25',
      },
      {
        pointer: '/backendScopedFallback/openrouter~1deepseek~1deepseek-chat-v3-0324/pricing/output',
        before: '1.14',
        after: '1',
      },
      {
        pointer: '/backendScopedFallback/openrouter~1openai~1gpt-oss-20b/pricing/input',
        before: '0.075',
        after: '0.03',
      },
    ]));
  });

  it('normalizes modality ordering but records modality-only and alias-only changes', async () => {
    const before = catalog([{
      ...priced(), architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    }]);
    const reordered = catalog([{
      ...priced(), architecture: { input_modalities: ['image', 'text'], output_modalities: ['text'] },
    }]);
    const changed = catalog([{
      ...priced(), canonical_slug: 'openai/fixture-alias',
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    }]);
    expect(catalogueFacts(before)).toEqual(catalogueFacts(reordered));
    await captureSources(evidence, fakeFetch(changed));
    expect(refreshImport(cwd, evidence)).toBe(true);
    expect(buildReport(cwd, evidence).changes.find((item: { file: string }) => item.file === rawFile).changes)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ pointer: expect.stringContaining('/canonicalSlug') }),
        expect.objectContaining({ pointer: expect.stringContaining('/inputModalities') }),
      ]));
  });

  it.each(['alias', 'modality'])('does not lose an isolated %s-only raw observation update', async kind => {
    const change = kind === 'alias'
      ? { canonical_slug: 'openai/fixture-alias' }
      : { architecture: { input_modalities: ['image'], output_modalities: [] } };
    await captureSources(evidence, fakeFetch(catalog([{ ...priced(), ...change }])));
    expect(refreshImport(cwd, evidence)).toBe(true);
    const report = buildReport(cwd, evidence);
    expect(report.changes.find((item: { file: string }) => item.file === rawFile).changes)
      .toContainEqual({
        pointer: `/data/@id=openai~1fixture/${kind === 'alias' ? 'canonicalSlug' : 'inputModalities/0'}`,
        before: null,
        after: kind === 'alias' ? 'openai/fixture-alias' : 'image',
      });
  });

  it('requires evidence receipts for effort/context changes, including after agent commits', () => {
    const before = JSON.parse(fs.readFileSync(path.join(cwd, targetFile), 'utf8'));
    before.routing[0].efforts.push('high');
    before.routing[0].context = 128000;
    write(cwd, targetFile, json(before));
    expect(() => buildReport(cwd, evidence)).toThrow('missing source-aware proposal');
    propose(cwd, evidence);
    const report = buildReport(cwd, evidence);
    expect(report.changes[0].changes).toEqual(expect.arrayContaining([
      { pointer: '/routing/0/context', before: 64000, after: 128000 },
      { pointer: '/routing/0/efforts/1', before: null, after: 'high' },
    ]));
    expect(report.changes[0].reviewRequired).toContain('efforts-and-limits');
    write(cwd, 'shared/model-information/maintenance-report.json', json(report));
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'proposal');
    expect(buildReport(cwd, evidence)).toEqual(report);
  });

  it('rejects metadata-only churn and unsupported or stale evidence receipts', () => {
    const original = fs.readFileSync(path.join(cwd, targetFile));
    const data = JSON.parse(original.toString());
    data.provenance.at = '2026-10-21T00:00:00Z';
    write(cwd, targetFile, json(data));
    expect(() => buildReport(cwd, evidence)).toThrow('timestamp-only churn');
    data.routing[0].context = 128000;
    write(cwd, targetFile, json(data));
    propose(cwd, evidence);
    const proposalPath = path.join(evidence, 'proposal.json');
    const proposal = JSON.parse(fs.readFileSync(proposalPath, 'utf8'));
    proposal.changes[0].evidence[0].quote = 'A fabricated claim not in the actually fetched provider page.';
    fs.writeFileSync(proposalPath, json(proposal));
    expect(() => buildReport(cwd, evidence)).toThrow('unsupported evidence quote');
    propose(cwd, evidence);
    write(cwd, targetFile, original);
    const further = JSON.parse(original.toString());
    further.routing[0].context = 256000;
    write(cwd, targetFile, json(further));
    expect(() => buildReport(cwd, evidence)).toThrow('exact before/after hashes');
  });

  it('treats confidence downgrade as material and equivalent decimal formatting as non-material', () => {
    const data = JSON.parse(fs.readFileSync(path.join(cwd, targetFile), 'utf8'));
    data.provenance.confidence = 'estimated';
    write(cwd, targetFile, json(data));
    propose(cwd, evidence);
    expect(buildReport(cwd, evidence).changes[0].reviewRequired).toContain('confidence-including-downgrade');
    expect(facts({ price: '1.0000' })).toEqual(facts({ price: '1' }));
    expect(facts({ price: '1.0000001' })).not.toEqual(facts({ price: '1' }));
  });

  it('keeps the cumulative pending PR diff while comparing new evidence against the existing head', () => {
    const data = JSON.parse(fs.readFileSync(path.join(cwd, targetFile), 'utf8'));
    data.routing[0].context = 128000;
    write(cwd, targetFile, json(data));
    propose(cwd, evidence);
    write(cwd, 'shared/model-information/maintenance-report.json', json(buildReport(cwd, evidence)));
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'first update');
    fs.writeFileSync(path.join(evidence, 'base-revision'), git(cwd, 'rev-parse', 'HEAD'));
    expect(buildReport(cwd, evidence)).toBeNull();
    data.routing[0].efforts.push('high');
    write(cwd, targetFile, json(data));
    propose(cwd, evidence);
    const report = buildReport(cwd, evidence);
    expect(report.changes[0].changes.some((change: { pointer: string }) => change.pointer.endsWith('/context'))).toBe(false);
    expect(report.pendingSourceChanges[0].changes).toEqual(expect.arrayContaining([
      { pointer: '/routing/0/context', before: 64000, after: 128000 },
      { pointer: '/routing/0/efforts/1', before: null, after: 'high' },
    ]));
  });

  it('uses the maintenance PR merge base for cumulative source changes after independent main edits', () => {
    git(cwd, 'branch', 'maintenance');
    const original = JSON.parse(fs.readFileSync(path.join(cwd, targetFile), 'utf8'));
    const first = structuredClone(original);
    first.routing[0].context = 128000;
    write(cwd, targetFile, json(first));
    propose(cwd, evidence);
    write(cwd, 'shared/model-information/maintenance-report.json', json(buildReport(cwd, evidence)));
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'pending update');
    const firstMaintenanceHead = git(cwd, 'rev-parse', 'HEAD').trim();
    git(cwd, 'switch', '-q', 'maintenance');
    write(cwd, targetFile, json({ ...original, routing: [{ ...original.routing[0], context: 512000 }] }));
    propose(cwd, evidence);
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'main-only source edit');
    write(cwd, 'shared/model-information/sources/main-only.json', json({ models: [] }));
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'main-only source addition');
    const reviewBase = git(cwd, 'rev-parse', 'HEAD').trim();
    git(cwd, 'switch', '-q', '-');
    expect(git(cwd, 'rev-parse', 'HEAD').trim()).toBe(firstMaintenanceHead);
    fs.writeFileSync(path.join(evidence, 'base-revision'), firstMaintenanceHead);
    fs.writeFileSync(path.join(evidence, 'review-base-revision'), reviewBase);
    const envBase = process.env.TRUSTED_MAINTENANCE_BASE;
    const envReview = process.env.TRUSTED_REVIEW_BASE;
    process.env.TRUSTED_MAINTENANCE_BASE = firstMaintenanceHead;
    process.env.TRUSTED_REVIEW_BASE = reviewBase;
    try {
      write(cwd, targetFile, json({ ...first, routing: [{ ...first.routing[0], efforts: ['low', 'high'] }] }));
      propose(cwd, evidence);
      const report = buildReport(cwd, evidence);
      expect(report.pendingSourceChanges).toHaveLength(1);
      expect(report.pendingSourceChangesBaseRevision).toBe(git(cwd, 'merge-base', firstMaintenanceHead, reviewBase).trim());
      expect(report.pendingSourceChanges[0].file).toBe(targetFile);
      expect(report.pendingSourceChanges[0].changes).toEqual(expect.arrayContaining([
        { pointer: '/routing/0/context', before: 64000, after: 128000 },
      ]));
    } finally {
      if (envBase === undefined) delete process.env.TRUSTED_MAINTENANCE_BASE;
      else process.env.TRUSTED_MAINTENANCE_BASE = envBase;
      if (envReview === undefined) delete process.env.TRUSTED_REVIEW_BASE;
      else process.env.TRUSTED_REVIEW_BASE = envReview;
    }
  });

  it('permits host-restored config only when it exactly matches the trusted main tree', () => {
    const configPath = '.github/workflows/host-restored.yml';
    git(cwd, 'branch', 'maintenance');
    write(cwd, configPath, 'trusted config\n');
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'main config');
    const trustedMain = git(cwd, 'rev-parse', 'HEAD').trim();
    git(cwd, 'switch', '-q', 'maintenance');
    fs.writeFileSync(path.join(evidence, 'base-revision'), git(cwd, 'rev-parse', 'HEAD'));
    const envReview = process.env.TRUSTED_REVIEW_BASE;
    process.env.TRUSTED_REVIEW_BASE = trustedMain;
    try {
      write(cwd, configPath, 'trusted config\n');
      expect(buildReport(cwd, evidence)).toBeNull();
      write(cwd, configPath, 'agent-edited config\n');
      expect(() => buildReport(cwd, evidence)).toThrow('Out-of-scope change');
    } finally {
      if (envReview === undefined) delete process.env.TRUSTED_REVIEW_BASE;
      else process.env.TRUSTED_REVIEW_BASE = envReview;
    }
  });

  it('requires a clean committed tree for the final verifier', () => {
    write(cwd, 'untracked.txt', 'uncommitted');
    expect(() => verifyCommittedTree(cwd)).toThrow('clean committed tree');
    git(cwd, 'clean', '-fdq');
    git(cwd, 'checkout', '--', '.');
    expect(() => verifyCommittedTree(cwd)).not.toThrow();
  });

  it('reads committed canonical blobs larger than execFileSync’s default buffer', async () => {
    const bytes = catalog([{
      ...priced('openai/large-fixture', '0.0000010001'),
      context_length: 128000,
      description: 'x'.repeat(2 * 1024 * 1024),
    }]);
    await captureSources(evidence, fakeFetch(bytes));
    expect(refreshImport(cwd, evidence)).toBe(true);
    expect(buildReport(cwd, evidence).changes.find((item: { file: string }) => item.file === rawFile).changes)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ pointer: '/data/@id=openai~1large-fixture', before: null,
          after: expect.objectContaining({ id: 'openai/large-fixture' }) }),
      ]));
  });

  it('rejects generated-only and out-of-scope authoring', () => {
    write(cwd, 'docs/model-api-mapping.json', '{}');
    expect(() => buildReport(cwd, evidence)).toThrow('without a canonical source');
    write(cwd, 'src/cli.ts', 'unrelated change');
    expect(() => buildReport(cwd, evidence)).toThrow('Out-of-scope change');
  });

  it('surfaces failed and partial coverage with affected sources and preserves prior facts', async () => {
    const before = fs.readFileSync(path.join(cwd, rawFile));
    const captures = await captureSources(evidence, async (url: string) => {
      if (url.includes('openrouter.ai')) return new Response('not found', { status: 404 });
      return fakeFetch()(url);
    });
    expect(captures.find((item: { id: string }) => item.id === 'openrouter-models')).toMatchObject({
      status: 'failed', errors: [expect.stringContaining('HTTP 404')],
    });
    expect(() => refreshImport(cwd, evidence)).toThrow('openrouter-models');
    expect(() => buildReport(cwd, evidence)).toThrow('Incomplete source coverage');
    expect(fs.readFileSync(path.join(cwd, rawFile))).toEqual(before);
    const capturePath = path.join(evidence, 'captures.json');
    fs.writeFileSync(capturePath, json({ sources: captures.slice(1) }));
    expect(() => loadCaptures(evidence)).toThrow('copilot-models');
  });

  it('fails on empty/challenge pages, invalid catalogues and tampered bytes rather than refreshing', async () => {
    const captures = await captureSources(evidence, async (url: string) =>
      url.includes('openrouter.ai')
        ? fakeFetch(catalog([priced('openai/fixture', '-1')]))(url)
        : new Response('<title>Just a moment</title>challenge '.repeat(10), { status: 200 }));
    expect(captures.every((item: { status: string }) => item.status === 'failed')).toBe(true);
    await captureSources(evidence, fakeFetch());
    fs.appendFileSync(path.join(evidence, 'openai-models.raw'), 'tampered');
    expect(() => loadCaptures(evidence)).toThrow('hash mismatch');
  });

  it('records known routing exclusions but rejects normalized collisions and malformed prices', () => {
    const capture = { url: 'https://openrouter.ai/api/v1/models', sha256: hash(catalog()), retrievedAt: '2026-10-21T00:00:00Z' };
    expect(inspectCatalogue(catalog([
      priced(), priced('~openai/latest'),
      { id: 'openrouter/auto', pricing: { prompt: '-1', completion: '-1' } },
      { id: 'nvidia/switchyard', pricing: { prompt: '-1', completion: '-1' } },
    ]), capture)).toMatchObject({
      snapshot: { accepted: 1, rejected: 3 }, excluded: ['~openai/latest', 'openrouter/auto', 'nvidia/switchyard'],
    });
    expect(() => inspectCatalogue(catalog([priced('openai/a.b'), priced('openai/a-b')]), capture)).toThrow('ambiguous');
    expect(() => inspectCatalogue(catalog([priced(), priced('openai/bad', '-1')]), capture)).toThrow('rejected=1');
    expect(() => inspectCatalogue(Buffer.from(JSON.stringify({ data: [priced()] })), capture)).toThrow('fresh API captures require');
    expect(() => inspectCatalogue(Buffer.from(JSON.stringify({
      data: [priced()], total_count: 2, links: { next: null },
    })), capture)).toThrow('Incomplete catalogue coverage');
    expect(() => inspectCatalogue(Buffer.from(JSON.stringify({
      data: [priced()], total_count: 1, links: {},
    })), capture)).toThrow('Incomplete catalogue coverage');
  });

  it('keys model-array drift by exact identity rather than shuffled positions', () => {
    const first = { id: 'openai/a', context: 128000 };
    const second = { id: 'openai/b', context: 256000 };
    expect(differences({ data: [first, second] }, { data: [second, first] })).toEqual([]);
    expect(differences({ data: [first, second] }, { data: [first] })).toEqual([
      { pointer: '/data/@id=openai~1b', before: second, after: null },
    ]);
  });

  it.each([
    ['/tariffs/0/components/input/price', '2', '1', 'pricing-including-decreases-and-expiry'],
    ['/lifecycle/status', 'active', 'retired', 'lifecycle-retirement-replacement'],
    ['/availability/0/fact/state', 'supported', 'unsupported', 'compatibility-contraction-and-scope'],
    ['/provenance/confidence', 'verified', 'estimated', 'confidence-including-downgrade'],
    ['/models/0', { id: 'missing' }, undefined, 'source-or-record-disappearance-not-proof-of-retirement'],
  ])('requires explicit review for high-impact drift at %s', (pointer, before, after, reason) => {
    const changes = differences({ value: before }, { value: after }).map((change: object) => ({ ...change, pointer }));
    expect(reviewReasons(changes)).toEqual(expect.arrayContaining(['human-review-required', reason]));
  });

  it.each([
    ['/models/@id=vendor~1expiration-price/expiration', '2027-01-01', null, 'lifecycle-retirement-replacement'],
    ['/models/@id=vendor~1max-limit/maxCompletion', 32000, 16000, 'efforts-and-limits'],
    ['/models/@id=vendor~1tools/parameters', ['tools'], [], 'compatibility-contraction-and-scope'],
    ['/models/@id=vendor~1reasoning-price/tariffs/0/components/input/price', '2', '1', 'pricing-including-decreases-and-expiry'],
  ])('classifies review gates by field path rather than model ID: %s', (pointer, before, after, reason) => {
    const reasons = reviewReasons([{ pointer, before, after }]);
    expect(reasons).toContain(reason);
    if (pointer.includes('reasoning-price')) expect(reasons).not.toContain('efforts-and-limits');
  });

  it('deduplicates open PRs by exact ownership boundaries, and fails on competing PRs', () => {
    const pr = {
      number: 42, title: 'chore: refresh canonical model sources',
      headRefName: 'automation/model-source-maintenance-123', baseRefName: 'main', isCrossRepository: false,
    };
    expect(selectPullRequest([])).toBeNull();
    expect(selectPullRequest([{ ...pr, title: 'Unrelated', headRefName: 'unrelated' }, pr])).toEqual(pr);
    expect(selectPullRequest([{ ...pr, isCrossRepository: true }])).toBeNull();
    expect(() => selectPullRequest([{ ...pr, baseRefName: 'release' }])).toThrow('identity changed');
    expect(() => selectPullRequest([{ ...pr, title: 'Human-edited title' }])).toThrow('identity changed');
    expect(() => selectPullRequest([pr, { ...pr, number: 43 }])).toThrow('Multiple maintenance PRs');
    expect(() => selectPullRequest(Array(1000).fill(pr))).toThrow('Incomplete PR coverage');
  });

  it('selects the trusted PR without loading import tooling or requiring installed dependencies', () => {
    for (const file of ['maintain.cjs', 'copilot-pricing.cjs', 'coding-tier-maintenance.cjs', 'native-protocol-maintenance.cjs', 'native-reasoning-maintenance.cjs', 'maintenance-sources.json']) {
      write(cwd, `scripts/model-information/${file}`,
        fs.readFileSync(path.join(root, 'scripts/model-information', file)));
    }
    const identityFile = 'containers/api-proxy/catalogue-contract/identity.js';
    write(cwd, identityFile, fs.readFileSync(path.join(root, identityFile)));
    const pulls = path.join(evidence, 'pulls.json');
    const selected = {
      number: 42, title: 'chore: refresh canonical model sources',
      headRefName: 'automation/model-source-maintenance-123', baseRefName: 'main', isCrossRepository: false,
    };
    const args = [path.join(cwd, 'scripts/model-information/maintain.cjs'), 'select-pr', pulls];
    fs.writeFileSync(pulls, json([selected]));
    expect(JSON.parse(execFileSync(process.execPath, args, { cwd, encoding: 'utf8' }))).toEqual(selected);
    fs.writeFileSync(pulls, '[]');
    expect(JSON.parse(execFileSync(process.execPath, args, { cwd, encoding: 'utf8' }))).toBeNull();
  });

  it('supports subsequent updates after a governed API capture exceeds the default subprocess buffer', async () => {
    const bytes = catalog([{ ...priced('openai/fixture', '0.000002'), description: 'x'.repeat(1100000) }]);
    await captureSources(evidence, fakeFetch(bytes));
    expect(refreshImport(cwd, evidence)).toBe(true);
    const capture = loadCaptures(evidence).find((item: { id: string }) => item.id === 'openrouter-models');
    write(cwd, snapshotFile, json(inspectCatalogue(bytes, capture).snapshot));
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'first pin');
    fs.writeFileSync(path.join(evidence, 'base-revision'), git(cwd, 'rev-parse', 'HEAD'));
    await captureSources(evidence, fakeFetch(catalog([{ ...priced('openai/fixture', '0.000003'), description: 'x'.repeat(1100000) }])));
    expect(refreshImport(cwd, evidence)).toBe(true);
    expect(buildReport(cwd, evidence).changes).toHaveLength(2);
  });

  describe('independent trusted proposal validation', () => {
    const options = () => ({
      baseRevision: fs.readFileSync(path.join(evidence, 'base-revision'), 'utf8').trim(),
      reviewBaseRevision: fs.readFileSync(path.join(evidence, 'review-base-revision'), 'utf8').trim(),
      captureSha256: hash(fs.readFileSync(path.join(evidence, 'captures.json'))),
      selectedNumber: 0,
    });
    const artifact = () => path.join(evidence, 'agent');
    const output = (type = 'create_pull_request') =>
      write(artifact(), 'agent_output.json', json({ items: [{ type }] }));
    const prepare = () => {
      const data = JSON.parse(fs.readFileSync(path.join(cwd, targetFile), 'utf8'));
      data.routing[0].context = 128000;
      write(cwd, targetFile, json(data));
      propose(cwd, evidence);
      write(cwd, 'shared/model-information/maintenance-report.json', json(buildReport(cwd, evidence)));
    };
    const bundle = (committed = false) => {
      if (!committed) {
        git(cwd, 'add', '.');
        git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'proposal');
      }
      output();
      git(cwd, 'bundle', 'create', path.join(artifact(), 'aw-fixture.bundle'), 'HEAD', `^${options().baseRevision}`);
      write(artifact(), 'aw-fixture.patch', git(cwd, 'diff', options().baseRevision, 'HEAD'));
      git(cwd, 'checkout', '--quiet', '--detach', options().baseRevision);
    };

    it.each([0, 42])('validates a tier source and bundled projection on the selected PR path (%i)', selectedNumber => {
      const current = JSON.parse(fs.readFileSync(path.join(cwd, tiers.file), 'utf8'));
      const before = fs.readFileSync(path.join(cwd, tiers.file));
      const source = 'copilot-model-comparison';
      const url = sources.find((item: { id: string }) => item.id === source).urls[0];
      const entry = current.entries[0];
      entry.codingTier = 'standard';
      entry.evidence.push({ url, quote });
      write(cwd, tiers.file, json(current));
      const projection = 'containers/api-proxy/model-information.coding-tiers.generated.json';
      const map = Object.fromEntries(current.entries.map((e: { lookupId: string; codingTier: string; releaseDate: string }) =>
        [e.lookupId, { tier: e.codingTier, releaseDate: e.releaseDate }]));
      write(cwd, projection, json(map));
      write(evidence, 'proposal.json', json({ changes: [{ file: tiers.file, scope: entry.lookupId,
        summary: 'Updated product line positioning', beforeSha256: hash(before), afterSha256: hash(json(current)),
        evidence: [{ lookupId: entry.lookupId, field: 'codingTier', after: 'standard', source, url, quote }] }] }));
      write(cwd, 'shared/model-information/maintenance-report.json', json(buildReport(cwd, evidence)));
      bundle();
      if (selectedNumber) output('push_to_pull_request_branch');
      expect(verifyProposal(cwd, artifact(), evidence, { ...options(), selectedNumber }).changed).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(cwd, projection), 'utf8'))).toEqual(map);
    });

    it('validates the exact bundle, reconstructs receipts from its report and overlays only JSON data', () => {
      prepare();
      bundle();
      fs.writeFileSync(path.join(evidence, 'proposal.json'), '{"changes":[]}');
      fs.writeFileSync(path.join(evidence, 'base-revision'), '0'.repeat(40));
      const trusted = options();
      trusted.baseRevision = trusted.reviewBaseRevision;
      const result = verifyProposal(cwd, artifact(), evidence, trusted);
      expect(result.changed).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(cwd, targetFile), 'utf8')).routing[0].context).toBe(128000);
      expect(fs.readFileSync(path.join(evidence, 'base-revision'), 'utf8')).toBe(trusted.baseRevision);
    });

    it('accepts a genuine no-op without requiring a patch or rewriting the committed report', () => {
      output('noop');
      const before = fs.readFileSync(path.join(cwd, targetFile));
      expect(verifyProposal(cwd, artifact(), evidence, options()).changed).toBe(false);
      expect(fs.readFileSync(path.join(cwd, targetFile))).toEqual(before);
      expect(git(cwd, 'status', '--porcelain')).toBe('');
    });

    it('reports an undated model on a no-write run and rejects a clean no-op for that same baseline', () => {
      const current = JSON.parse(fs.readFileSync(path.join(cwd, tiers.file), 'utf8'));
      current.entries.push(undatedKimi);
      write(cwd, tiers.file, json(current));
      commitBaseline();
      output('noop');
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('kimi-k3');
      write(artifact(), 'agent_output.json', json({ items: [{ type: 'report_incomplete',
        reason: 'No verified first-announcement date for kimi-k3' }] }));
      const verified = verifyProposal(cwd, artifact(), evidence, options());
      expect(verified).toMatchObject({ changed: false,
        codingTierGaps: [{ lookupId: 'kimi-k3', missing: ['releaseDate'] }] });
      const summary = path.join(evidence, 'step-summary');
      writeTierSummary(summary, verified.codingTierGaps);
      expect(fs.readFileSync(summary, 'utf8')).toContain('kimi-k3: releaseDate');
      expect(git(cwd, 'status', '--porcelain')).toBe('');
    });

    it('validates updates to the selected PR and leaves its pending report unchanged on a subsequent no-op', () => {
      prepare();
      bundle();
      output('push_to_pull_request_branch');
      expect(verifyProposal(cwd, artifact(), evidence, { ...options(), selectedNumber: 42 }).changed).toBe(true);
      git(cwd, 'add', '.');
      git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'reviewed pending data');
      fs.writeFileSync(path.join(evidence, 'base-revision'), git(cwd, 'rev-parse', 'HEAD'));
      fs.unlinkSync(path.join(artifact(), 'aw-fixture.bundle'));
      fs.unlinkSync(path.join(artifact(), 'aw-fixture.patch'));
      const before = fs.readFileSync(path.join(cwd, 'shared/model-information/maintenance-report.json'));
      output('noop');
      expect(verifyProposal(cwd, artifact(), evidence, { ...options(), selectedNumber: 42 }).changed).toBe(false);
      expect(fs.readFileSync(path.join(cwd, 'shared/model-information/maintenance-report.json'))).toEqual(before);
      expect(git(cwd, 'status', '--porcelain')).toBe('');
    });

    it.each([
      'scripts/model-information/maintain.cjs',
      'scripts/model-information/compile.cjs',
      'scripts/model-information/maintain.test.ts',
      'package.json',
      'jest.config.js',
    ])('rejects agent-authored executable/configuration changes at %s before validation runs', file => {
      prepare();
      write(cwd, file, 'throw new Error("must never execute agent-authored code");');
      bundle();
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('Out-of-scope bundled change');
      expect(fs.existsSync(path.join(cwd, file))).toBe(false);
    });

    it('rejects transient code changes hidden by a later restoring commit', () => {
      prepare();
      const file = 'scripts/model-information/maintain.cjs';
      write(cwd, file, 'throw new Error("must not publish this commit");');
      git(cwd, 'add', '.');
      git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'poison code');
      fs.unlinkSync(path.join(cwd, file));
      git(cwd, 'add', '.');
      git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'restore code');
      bundle(true);
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('Out-of-scope bundled change');
    });

    it('rejects symlinked model data before checking out the proposed tree', () => {
      prepare();
      fs.unlinkSync(path.join(cwd, targetFile));
      fs.symlinkSync('/must-not-follow', path.join(cwd, targetFile));
      bundle();
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('Non-regular model data');
      expect(fs.lstatSync(path.join(cwd, targetFile)).isSymbolicLink()).toBe(false);
    });

    it('rejects executable model data', () => {
      prepare();
      git(cwd, 'config', 'core.filemode', 'true');
      fs.chmodSync(path.join(cwd, targetFile), 0o755);
      bundle();
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('Non-regular model data');
    });

    it('fails closed without the independently recorded capture digest', () => {
      output('noop');
      expect(() => verifyProposal(cwd, artifact(), evidence, { ...options(), captureSha256: undefined }))
        .toThrow('Missing trusted capture manifest digest');
    });

    it('rejects forged bytes/text plus matching self-referential hashes against the producer digest', () => {
      output('noop');
      const trusted = options();
      const captures = JSON.parse(fs.readFileSync(path.join(evidence, 'captures.json'), 'utf8'));
      const entry = captures.sources.find((item: { id: string }) => item.id === 'openai-models');
      const forged = 'Fabricated provider evidence about a model capability that was never retrieved.';
      fs.writeFileSync(path.join(evidence, 'openai-models.raw'), forged);
      fs.writeFileSync(path.join(evidence, 'openai-models.txt'), forged);
      entry.sha256 = hash(forged);
      entry.textSha256 = hash(forged);
      fs.writeFileSync(path.join(evidence, 'captures.json'), json(captures));
      expect(() => verifyProposal(cwd, artifact(), evidence, trusted)).toThrow('Trusted capture manifest mismatch');
      expect(() => loadCaptures(evidence, 'invalid')).toThrow('Trusted capture manifest mismatch');
    });

    it('rejects reports that forge the trusted baseline and cannot skip validation with a missing bundle', () => {
      prepare();
      const reportPath = path.join(cwd, 'shared/model-information/maintenance-report.json');
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      report.baseRevision = '0'.repeat(40);
      fs.writeFileSync(reportPath, json(report));
      bundle();
      const trusted = options();
      expect(() => verifyProposal(cwd, artifact(), evidence, trusted)).toThrow('Missing or stale maintenance impact report');
      fs.unlinkSync(path.join(artifact(), 'aw-fixture.bundle'));
      expect(() => verifyProposal(cwd, artifact(), evidence, trusted)).toThrow('Expected exactly one bundle');
    });

    it('rejects creating a second PR when the trusted selector requires an update', () => {
      prepare();
      bundle();
      expect(() => verifyProposal(cwd, artifact(), evidence, { ...options(), selectedNumber: 42 }))
        .toThrow('trusted create/update selection');
    });

    it('rejects ambiguous bundles, textual patch transport and unexpected no-op bundles', () => {
      prepare();
      bundle();
      const second = path.join(artifact(), 'aw-second.bundle');
      fs.copyFileSync(path.join(artifact(), 'aw-fixture.bundle'), second);
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('Expected exactly one bundle');
      fs.renameSync(second, path.join(artifact(), 'aw-second.patch'));
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('Expected exactly one bundle');
      fs.unlinkSync(path.join(artifact(), 'aw-second.patch'));
      output('noop');
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('Expected exactly one bundle');
    });
  });
});

describe('governed source-to-generated validation', () => {
  it('regenerates a changed import from pinned bytes/metadata and rejects stale or corrupted projections', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-maintenance-compile-'));
    try {
      for (const directory of ['scripts/model-information', 'shared/model-information']) {
        fs.cpSync(path.join(root, directory), path.join(cwd, directory), { recursive: true });
      }
      fs.symlinkSync(path.join(root, 'node_modules'), path.join(cwd, 'node_modules'), 'dir');
      fs.mkdirSync(path.join(cwd, 'src'));
      fs.mkdirSync(path.join(cwd, 'docs'));
      write(cwd, rawFile, fs.readFileSync(path.join(root, rawFile)));
      copyLegacyPricing(cwd);
      const args = [path.join(cwd, 'scripts/model-information/compile.cjs')];
      execFileSync(process.execPath, args);
      const original = fs.readFileSync(path.join(cwd, snapshotFile));
      const data = JSON.parse(fs.readFileSync(path.join(cwd, rawFile), 'utf8'));
      data.data[0].pricing.prompt = '0.000011';
      const bytes = Buffer.from(JSON.stringify(data));
      write(cwd, rawFile, bytes);
      const metadata = JSON.parse(fs.readFileSync(path.join(cwd, metadataFile), 'utf8'));
      metadata.sha256 = hash(bytes);
      metadata.revision = metadata.sha256;
      write(cwd, metadataFile, json(metadata));
      expect(() => execFileSync(process.execPath, [...args, '--check'], { stdio: 'pipe' })).toThrow();
      execFileSync(process.execPath, args);
      expect(fs.readFileSync(path.join(cwd, snapshotFile))).not.toEqual(original);
      expect(execFileSync(process.execPath, [...args, '--check'], { encoding: 'utf8' })).toContain('Checked');
      write(cwd, 'docs/model-api-mapping.json', '{}');
      expect(() => execFileSync(process.execPath, [...args, '--check'], { stdio: 'pipe' })).toThrow();
      fs.appendFileSync(path.join(cwd, rawFile), 'corrupt');
      expect(() => execFileSync(process.execPath, args, { stdio: 'pipe' })).toThrow();
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
