import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  createMaintenanceFixture, root, rawFile, metadataFile, snapshotFile, targetFile, undatedKimi,
  quote, priced, catalog, write, copyLegacyPricing, git, fakeFetch, propose, realModels,
} from './maintain.test-helpers';

const {
  captureSources, loadCaptures, refreshImport, proposeCopilotPricing, buildReport, selectPullRequest, hash, json, facts, verifyCommittedTree,
} = require('./maintain.cjs');
const sources = require('./maintenance-sources.json');
const tiers = require('./coding-tier-maintenance.cjs');
const { verifyProposal, writeTierSummary } = require('./verify-proposal.cjs');

describe('offline scheduled source maintenance: proposal', () => {
  const fixture = createMaintenanceFixture();
  const { commitBaseline } = fixture;
  let cwd: string;
  let evidence: string;
  beforeEach(() => {
    cwd = fixture.cwd;
    evidence = fixture.evidence;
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
    for (const file of [
      'maintain.cjs', 'maintain-capture.cjs', 'maintain-facts.cjs', 'maintain-effects.cjs',
      'maintain-report.cjs', 'maintain-shared.cjs', 'copilot-pricing.cjs', 'coding-tier-maintenance.cjs',
      'native-protocol-maintenance.cjs', 'native-reasoning-maintenance.cjs', 'maintenance-sources.json',
    ]) {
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
    const seedPricing = () => {
      proposeCopilotPricing(cwd, evidence);
      commitBaseline();
    };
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
      const map = Object.fromEntries(current.entries.map((e: { lookupId: string; codingTier: string; releaseDate: string; vendor: string }) =>
        [e.lookupId, { tier: e.codingTier, releaseDate: e.releaseDate, vendor: e.vendor }]));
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
      seedPricing();
      output('noop');
      const before = fs.readFileSync(path.join(cwd, targetFile));
      expect(verifyProposal(cwd, artifact(), evidence, options()).changed).toBe(false);
      expect(fs.readFileSync(path.join(cwd, targetFile))).toEqual(before);
      expect(git(cwd, 'status', '--porcelain')).toBe('');
    });

    it('accepts a missing-facts report for an undated model but rejects a clean no-op', () => {
      seedPricing();
      const current = JSON.parse(fs.readFileSync(path.join(cwd, tiers.file), 'utf8'));
      current.entries.push(undatedKimi);
      write(cwd, tiers.file, json(current));
      commitBaseline();
      output('noop');
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('kimi-k3');
      const missingFact = { type: 'report_missing_data',
        data_type: 'model-catalogue-facts',
        reason: 'kimi-k3: releaseDate' };
      write(artifact(), 'agent_output.json', json({ items: [missingFact] }));
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('no-write noop');
      const noop = { type: 'noop', message: 'No edits; the release date remains unknown.' };
      write(artifact(), 'agent_output.json', json({ items: [{ ...missingFact, reason: ' ' }, noop] }));
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('with a reason');
      write(artifact(), 'agent_output.json', json({ items: [missingFact, noop] }));
      const verified = verifyProposal(cwd, artifact(), evidence, options());
      expect(verified).toMatchObject({ changed: false,
        codingTierGaps: [{ lookupId: 'kimi-k3', missing: ['releaseDate'] }] });
      const summary = path.join(evidence, 'step-summary');
      writeTierSummary(summary, verified.codingTierGaps);
      expect(fs.readFileSync(summary, 'utf8')).toContain('kimi-k3: releaseDate');
      expect(git(cwd, 'status', '--porcelain')).toBe('');
    });

    it('requires an incomplete result when the supported-model table is missing', async () => {
      await captureSources(evidence, (url: string) => url.includes('/supported-models')
        ? new Response('<html><body>The model reference describes availability in prose but does not publish a supported-model table.</body></html>')
        : fakeFetch()(url));
      write(artifact(), 'agent_output.json', json({ items: [
        { type: 'report_missing_data', data_type: 'model-catalogue-facts', reason: 'Supported-model table missing' },
        { type: 'noop' },
      ] }));
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('supported model table');
      write(artifact(), 'agent_output.json', json({ items: [{ type: 'report_incomplete',
        reason: 'Supported-model table missing' }] }));
      expect(verifyProposal(cwd, artifact(), evidence, options()).codingTierGaps).toContainEqual({
        source: 'copilot-models', missing: ['supported model table'],
      });
    });

    it('rejects a nonfatal missing-facts report alongside a write', () => {
      prepare();
      bundle();
      write(artifact(), 'agent_output.json', json({ items: [
        { type: 'create_pull_request' },
        { type: 'report_missing_data', data_type: 'model-catalogue-facts', reason: 'Some facts remain unknown' },
        { type: 'noop' },
      ] }));
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('no-write');
    });

    it('validates updates to the selected PR and leaves its pending report unchanged on a subsequent no-op', () => {
      seedPricing();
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

    it('rejects a no-op when captured pricing requires updates even with a model gap', () => {
      const current = JSON.parse(fs.readFileSync(path.join(cwd, tiers.file), 'utf8'));
      current.entries.push(undatedKimi);
      write(cwd, tiers.file, json(current));
      commitBaseline();
      write(artifact(), 'agent_output.json', json({ items: [
        { type: 'report_missing_data', data_type: 'model-catalogue-facts', reason: 'kimi-k3: releaseDate' },
        { type: 'noop' },
      ] }));
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('pricing requires updates');
    });

    it('rejects a no-op when captured GA status layout changes', async () => {
      seedPricing();
      await captureSources(evidence, (url: string) => url.includes('/supported-models')
        ? new Response(realModels.toString().replace(/>GA</g, '>Generally available<'))
        : fakeFetch()(url));
      output('noop');
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('GA model coverage missing');
    });

    it('requires an incomplete result for an empty supported model name', async () => {
      seedPricing();
      const models = realModels.toString().replace('</tbody>',
        '<tr><th scope="row"> </th><td>Unknown</td><td>GA</td></tr></tbody>');
      await captureSources(evidence, (url: string) => url.includes('/supported-models')
        ? new Response(models) : fakeFetch()(url));
      write(artifact(), 'agent_output.json', json({ items: [
        { type: 'report_missing_data', data_type: 'model-catalogue-facts', reason: 'unknown model' },
        { type: 'noop' },
      ] }));
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('supported model name');
      write(artifact(), 'agent_output.json', json({ items: [
        { type: 'report_incomplete', reason: 'Supported model name missing' },
      ] }));
      expect(verifyProposal(cwd, artifact(), evidence, options()).codingTierGaps).toContainEqual({
        source: 'copilot-models', missing: ['supported model name'],
      });
    });

    it('requires every gap across batched missing-data reports', () => {
      seedPricing();
      const current = JSON.parse(fs.readFileSync(path.join(cwd, tiers.file), 'utf8'));
      const gaps = Array.from({ length: 23 }, (_, i) => `fixture-${i}: releaseDate`);
      current.entries.push(...gaps.map((_, i) => ({ ...undatedKimi, lookupId: `fixture-${i}` })));
      write(cwd, tiers.file, json(current));
      commitBaseline();
      const reports = [gaps.slice(0, 10), gaps.slice(10, 20), gaps.slice(20)].map(lines => ({
        type: 'report_missing_data', data_type: 'model-catalogue-facts', reason: lines.join('\n'),
      }));
      write(artifact(), 'agent_output.json', json({ items: [...reports.slice(0, 2), { type: 'noop' }] }));
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('every coding tier gap');
      write(artifact(), 'agent_output.json', json({ items: [...reports, { type: 'noop' }] }));
      expect(verifyProposal(cwd, artifact(), evidence, options()).codingTierGaps).toHaveLength(23);
      write(artifact(), 'agent_output.json', json({ items: [
        ...reports, ...Array(18).fill(reports[0]), { type: 'noop' },
      ] }));
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('no-write noop');
      write(artifact(), 'agent_output.json', json({ items: [
        ...reports, { ...reports[0], reason: 'x'.repeat(257) }, { type: 'noop' },
      ] }));
      expect(() => verifyProposal(cwd, artifact(), evidence, options())).toThrow('no-write noop');
    });

    it('overlays the selected PR baseline for subsequent checks even on a no-op', () => {
      seedPricing();
      const reviewBaseRevision = options().baseRevision;
      const projection = 'docs/model-api-mapping.json';
      write(cwd, projection, '{"stale":"selected PR"}\n');
      git(cwd, 'add', '.');
      git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'pending projection');
      const baseRevision = git(cwd, 'rev-parse', 'HEAD').trim();
      git(cwd, 'checkout', '--quiet', '--detach', reviewBaseRevision);
      output('noop');
      expect(verifyProposal(cwd, artifact(), evidence, {
        ...options(), baseRevision, reviewBaseRevision, selectedNumber: 42,
      }).changed).toBe(false);
      expect(fs.readFileSync(path.join(cwd, projection), 'utf8')).toBe('{"stale":"selected PR"}\n');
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
