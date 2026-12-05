import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  createMaintenanceFixture, realPricing, realModels, targetFile, fixtureEvidence, undatedKimi,
  quote, catalog, write, git, fakeFetch, propose,
} from './maintain.test-helpers';

const {
  captureSources, loadCaptures, buildReport, checkPendingTierFacts, documentText, hash, json,
} = require('./maintain.cjs');
const sources = require('./maintenance-sources.json');
const tiers = require('./coding-tier-maintenance.cjs');
const { sourceFiles: copilotFiles } = require('./copilot-pricing.cjs');
const { verifyProposal } = require('./verify-proposal.cjs');

describe('offline scheduled source maintenance: evidence', () => {
  const fixture = createMaintenanceFixture();
  const { commitBaseline } = fixture;
  let cwd: string;
  let evidence: string;
  beforeEach(() => {
    cwd = fixture.cwd;
    evidence = fixture.evidence;
  });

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
      { lookupId: 'fixture-exact', missing: ['codingTier', 'releaseDate', 'vendor'] },
      { lookupId: 'new-copilot', missing: ['codingTier', 'releaseDate', 'vendor'] },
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
      { lookupId: 'exact-native', missing: ['codingTier', 'releaseDate', 'vendor'] },
      { lookupId: 'gpt-6-1-sol', missing: ['releaseDate'] },
      { lookupId: 'native-survivor', missing: ['releaseDate'] },
    ]);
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

    write(evidence, 'proposal.json', json({
      changes: [
        {
          file: nativeProtocols.file,
          scope: 'Native Gemini protocol',
          summary: 'Add gemini-4-krypton generate_content and tool_calls',
          beforeSha256: hash(beforeProto),
          afterSha256: hash(json(afterProtoDoc)),
          evidence: [{
            source: 'gemini-models', url: geminiModelsUrl, quote: modelsQuote,
            model: 'gemini/gemini-4-krypton', protocol: 'generate_content', after: 'supported',
          }, {
            source: 'gemini-models', url: geminiModelsUrl, quote: modelsQuote,
            model: 'gemini/gemini-4-krypton', protocol: 'generate_content', feature: 'tool_calls', after: 'supported',
          }],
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
      missing: ['codingTier', 'releaseDate', 'vendor'],
    });
    expect(thinkingCapture.sha256).toMatch(/^[0-9a-f]{64}$/);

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

  it('validates a vendor receipt when filling an unknown vendor and rejects an uncited vendor change', async () => {
    const current = JSON.parse(fs.readFileSync(path.join(cwd, tiers.file), 'utf8'));
    current.entries.push({
      lookupId: 'kimi-k3',
      codingTier: 'standard',
      releaseDate: '2026-08-06',
      evidence: fixtureEvidence,
    });
    current.entries.sort((a: { lookupId: string }, b: { lookupId: string }) => a.lookupId.localeCompare(b.lookupId));
    write(cwd, tiers.file, json(current));
    commitBaseline();
    const source = 'copilot-changelog';
    const url = sources.find((item: { id: string }) => item.id === source).urls[0];
    const passage = 'Offline fixture: Kimi K3 from Moonshot AI is now generally available in GitHub Copilot for everyday coding.';
    await captureSources(evidence, async (address: string) => address === url
      ? new Response(`<html><body>${passage}</body></html>`) : fakeFetch()(address));
    const before = fs.readFileSync(path.join(cwd, tiers.file));
    const after = JSON.parse(before.toString());
    const entry = after.entries.find((item: { lookupId: string }) => item.lookupId === 'kimi-k3');
    const citation = { url, quote: passage };
    entry.vendor = 'moonshot-ai';
    const install = (receipts: (typeof receipt)[]) => {
      write(cwd, tiers.file, json(after));
      write(evidence, 'proposal.json', json({ changes: [{ file: tiers.file, scope: 'kimi-k3',
        summary: 'Add model vendor', beforeSha256: hash(before), afterSha256: hash(json(after)), evidence: receipts }] }));
    };
    const receipt = { ...citation, source, lookupId: 'kimi-k3', field: 'vendor', after: 'moonshot-ai' };
    install([]);
    expect(() => buildReport(cwd, evidence)).toThrow('missing source-aware proposal');
    entry.evidence.push(citation);
    install([{ ...receipt, field: 'codingTier' }]);
    expect(() => buildReport(cwd, evidence)).toThrow('bind a changed model field');
    install([receipt]);
    const report = buildReport(cwd, evidence);
    expect(report.pendingCodingTierFacts).toEqual([{ lookupId: 'kimi-k3', field: 'vendor', before: null,
      after: 'moonshot-ai', evidence: [{ ...citation, source, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }] }]);
    expect(report.codingTierGaps).toEqual([]);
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
});
