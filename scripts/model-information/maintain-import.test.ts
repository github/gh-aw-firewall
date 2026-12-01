import fs from 'node:fs';
import path from 'node:path';
import {
  createMaintenanceFixture, rawFile, metadataFile, snapshotFile, priced, catalog, write, git, fakeFetch,
} from './maintain.test-helpers';

const {
  captureSources, loadCaptures, refreshImport, buildReport, reviewReasons, differences, inspectCatalogue,
  hash, json, catalogueFacts, runtimeResolutionFacts, backendScopedFallbackFacts, backendScopedFallbackEffects,
  importedMedianFacts, importedMedianEffects,
} = require('./maintain.cjs');

describe('offline scheduled source maintenance: import', () => {
  const fixture = createMaintenanceFixture();
  let cwd: string;
  let evidence: string;
  beforeEach(() => {
    cwd = fixture.cwd;
    evidence = fixture.evidence;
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
});
