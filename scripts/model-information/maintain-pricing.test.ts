import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  createMaintenanceFixture, root, fixtureDirectory, realPricing, realModels, rawFile, targetFile,
  quote, catalog, write, copyLegacyPricing, git, fakeFetch,
} from './maintain.test-helpers';

const {
  captureSources, loadCaptures, proposeCopilotPricing, buildReport, documentText, hash, json, projections,
} = require('./maintain.cjs');
const sources = require('./maintenance-sources.json');
const { sourceFiles: copilotFiles, extractPricingTables } = require('./copilot-pricing.cjs');
const negativePricing = JSON.parse(fs.readFileSync(path.join(fixtureDirectory, 'copilot-pricing-negative.v1.json'), 'utf8'));

describe('offline scheduled source maintenance: pricing', () => {
  const fixture = createMaintenanceFixture();
  let cwd: string;
  let evidence: string;
  beforeEach(() => {
    cwd = fixture.cwd;
    evidence = fixture.evidence;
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
});
