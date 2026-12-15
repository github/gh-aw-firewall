import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as yaml from 'js-yaml';
import {
  createMaintenanceFixture, rawFile, quote, priced, catalog, fakeFetch, git, write,
} from './maintain.test-helpers';

const {
  captureSources, loadCaptures, indexCaptures, buildContext, refreshImport, buildReport, documentText, hash, json,
} = require('./maintain.cjs');
const sources = require('./maintenance-sources.json');

describe('offline scheduled source maintenance: capture', () => {
  const fixture = createMaintenanceFixture();
  let cwd: string;
  let evidence: string;
  beforeEach(() => {
    cwd = fixture.cwd;
    evidence = fixture.evidence;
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

  it('indexes evidence locations without copying captured text or changing bytes and hashes', async () => {
    const document = [
      '# Official model prices',
      '<h2>Model catalogue for gpt-6.1-sol on 2026-12-02</h2>',
      '🚀 gpt-6.1-sol costs $1.25 per million input tokens from 2026-12-02.',
      'Published December 2, 2026. "id": "vendor/new-model-1"',
      `${'padding '.repeat(600)}claude-sonnet-5 supports tool calls.`,
    ].join('\r\n');
    await captureSources(evidence, async (url: string) =>
      url === sources.find((source: { id: string }) => source.id === 'openai-models').urls[0]
        ? new Response(document) : fakeFetch()(url));
    const originals = new Map(fs.readdirSync(evidence).map(file =>
      [file, fs.readFileSync(path.join(evidence, file))]));
    expect(originals.get('openai-models.raw')).toEqual(Buffer.from(document));
    indexCaptures(evidence);
    for (const [file, bytes] of originals) {
      expect(fs.readFileSync(path.join(evidence, file))).toEqual(bytes);
    }
    const expectedCards = [];
    for (const capture of loadCaptures(evidence)) {
      const index = JSON.parse(fs.readFileSync(path.join(evidence, `${capture.id}.index.json`), 'utf8'));
      expect(index.schemaVersion).toBe(1);
      expect(index.files.map((file: { file: string }) => file.file)).toEqual([
        `${capture.id}.txt`, `${capture.id}.raw`,
      ]);
      for (const file of index.files) {
        const bytes = fs.readFileSync(path.join(evidence, file.file));
        expect(file.sha256).toBe(hash(bytes));
        const characters = Array.from(bytes.toString('utf8'));
        for (const locator of file.locators) {
          expect(Object.keys(locator).sort()).toEqual(['kind', 'line', 'offset']);
          expect(locator.kind).toMatch(/^(heading|model|price|date)$/);
          expect(Number.isInteger(locator.offset)).toBe(true);
          expect(locator.offset).toBeGreaterThanOrEqual(0);
          expect(locator.offset).toBeLessThan(characters.length);
          expect(characters.slice(0, locator.offset).filter(character => character === '\n').length + 1)
            .toBe(locator.line);
          expectedCards.push({ source: capture.id, file: file.file, sha256: file.sha256, ...locator });
        }
      }
    }
    const index = JSON.parse(fs.readFileSync(path.join(evidence, 'openai-models.index.json'), 'utf8'));
    const [textIndex, rawIndex] = index.files;
    for (const [file, expected] of [
      [textIndex, [
        ['price', 1, '$1.25'],
        ['model', 1, 'claude-sonnet-5'],
      ]],
      [rawIndex, [
        ['heading', 1, '# Official model prices'],
        ['model', 2, 'gpt-6.1-sol'],
        ['date', 2, '2026-12-02'],
        ['model', 3, 'gpt-6.1-sol'],
        ['model', 4, '"id": "vendor/new-model-1"'],
        ['price', 3, '$1.25'],
        ['date', 4, 'December 2, 2026'],
        ['model', 5, 'claude-sonnet-5'],
      ]],
    ] as const) {
      const characters = Array.from(originals.get(file.file)!.toString('utf8'));
      const locators: { kind: string; line: number; offset: number }[] = file.locators;
      for (const [kind, line, text] of expected) {
        const excerpts = locators
          .filter(locator => locator.kind === kind && locator.line === line)
          .map(({ offset }) => characters.slice(offset, offset + Array.from(text).length).join(''));
        expect(excerpts).toContain(text);
      }
      expect(locators[locators.length - 1]?.offset).toBeGreaterThan(4000);
    }
    expect(textIndex.locators.every((locator: { line: number }) => locator.line === 1)).toBe(true);
    const cardsFile = path.join(evidence, 'fact-cards.jsonl');
    const cardsBytes = fs.readFileSync(cardsFile, 'utf8');
    const cards = cardsBytes.trim().split('\n').map(line => JSON.parse(line));
    expect(new Set(cards.map(card => card.kind))).toEqual(new Set(['heading', 'model', 'price', 'date']));
    expect(cards).toEqual(expectedCards);
    indexCaptures(evidence);
    expect(fs.readFileSync(cardsFile, 'utf8')).toBe(cardsBytes);
  });

  it('groups bounded model windows by pending lookup ID, preserving misses and Unicode locators', async () => {
    const file = path.join(cwd, 'shared/model-information/sources/coding-tiers.json');
    const tiers = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const entry of tiers.entries) {
      if (entry.lookupId === 'gpt-6-1-sol') delete entry.releaseDate;
      if (entry.lookupId === 'gpt-6-1-terra') delete entry.vendor;
    }
    fs.writeFileSync(file, json(tiers));
    const document = `🚀 gpt-6.1-terra-mini ${`gpt-6.1-sol. gpt-6.1-sol ${'x'.repeat(600)} `.repeat(4)}`;
    await captureSources(evidence, async (url: string) =>
      url === sources.find((source: { id: string }) => source.id === 'openai-models').urls[0]
        ? new Response(document) : fakeFetch()(url));
    indexCaptures(evidence);
    const cards = fs.readFileSync(path.join(evidence, 'fact-cards.jsonl'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).filter(card => card.kind === 'model');
    const result = JSON.parse(execFileSync(process.execPath, [
      path.join(__dirname, 'maintain.cjs'), 'index-pending', evidence, cwd,
    ], { input: cards.map(card => JSON.stringify(card)).join('\n'), encoding: 'utf8' }));
    expect(Object.keys(result)).toEqual(['gpt-6-1-sol', 'gpt-6-1-terra']);
    expect(result['gpt-6-1-terra']).toEqual({ missing: ['vendor'], windows: [], truncated: false });
    const sol = result['gpt-6-1-sol'];
    expect(sol.truncated).toBe(true);
    expect(sol.windows).toHaveLength(3);
    const text = fs.readFileSync(path.join(evidence, 'openai-models.txt'), 'utf8');
    for (const window of sol.windows) {
      expect(window).toMatchObject({ source: 'openai-models', file: 'openai-models.txt', line: 1, sha256: hash(text) });
      expect(Array.from(text).slice(window.offset, window.offset + 11).join('')).toBe('gpt-6.1-sol');
      expect(window.text).toBe(Array.from(text).slice(window.start, window.start + 500).join(''));
    }
  });

  it('finds JSON-property model locators without accepting longer IDs', async () => {
    const file = path.join(cwd, 'shared/model-information/sources/coding-tiers.json');
    const tiers = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete tiers.entries.find((entry: { lookupId: string }) => entry.lookupId === 'gpt-6-1-sol').vendor;
    delete tiers.entries.find((entry: { lookupId: string }) => entry.lookupId === 'gpt-6-1-terra').vendor;
    fs.writeFileSync(file, json(tiers));
    const document = `🚀 {"id": "gpt-6.1-sol"} {"id": "gpt-6.1-terra-mini"} ${'additional evidence '.repeat(5)}`;
    await captureSources(evidence, async (url: string) =>
      url === sources.find((source: { id: string }) => source.id === 'openai-models').urls[0]
        ? new Response(document) : fakeFetch()(url));
    indexCaptures(evidence);
    const cards = fs.readFileSync(path.join(evidence, 'fact-cards.jsonl'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).filter(card => card.kind === 'model');
    const result = JSON.parse(execFileSync(process.execPath, [
      path.join(__dirname, 'maintain.cjs'), 'index-pending', evidence, cwd,
    ], { input: cards.map(card => JSON.stringify(card)).join('\n'), encoding: 'utf8' }));
    const text = fs.readFileSync(path.join(evidence, 'openai-models.txt'), 'utf8');
    const [window] = result['gpt-6-1-sol'].windows;
    expect(window).toMatchObject({ source: 'openai-models', sha256: hash(text), line: 1 });
    expect(Array.from(text).slice(window.offset, window.offset + 4).join('')).toBe('"id"');
    expect(window.text).toContain('"id": "gpt-6.1-sol"');
    expect(result['gpt-6-1-terra'].windows).toEqual([]);
  });

  it('indexes the selected revision with trusted code and rejects source symlinks', async () => {
    const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/model-api-mapping-updater.md'), 'utf8');
    const frontmatter = yaml.load(workflow.split('---')[1]) as {
      jobs: { select_maintenance_pr: { steps: { name: string; env: { BASE_REVISION: string }; run: string }[] } };
    };
    const step = frontmatter.jobs.select_maintenance_pr.steps.find(item => item.name === 'Index pending-model evidence')!;
    expect(step.env.BASE_REVISION).toBe('${{ steps.select.outputs.base_revision }}');
    const command = step.run.replace('dir=/tmp/gh-aw/model-maintenance', 'dir="$EVIDENCE"')
      .replace('node scripts/model-information/maintain.cjs', `node "${path.join(__dirname, 'maintain.cjs')}"`);
    const initial = git(cwd, 'rev-parse', 'HEAD').trim();
    write(cwd, 'shared/model-information/sources/native-protocols.json', json({ models: [{
      identity: { provider: 'openai', lookupId: 'gpt-6-2-sol' },
      lifecycle: { status: 'active' }, provenance: { authority: 'maintained' },
      protocols: [{ protocol: 'responses', support: { state: 'supported' } }],
    }] }));
    write(cwd, 'scripts/model-information/maintain.cjs', 'throw new Error("untrusted code ran");');
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'selected');
    const selected = git(cwd, 'rev-parse', 'HEAD').trim();
    git(cwd, 'checkout', initial, '--', 'shared/model-information/sources/native-protocols.json');
    await captureSources(evidence, async (url: string) =>
      url === sources.find((source: { id: string }) => source.id === 'openai-models').urls[0]
        ? new Response(`Evidence for gpt-6.2-sol ${'additional evidence '.repeat(5)}`) : fakeFetch()(url));
    indexCaptures(evidence);
    fs.mkdirSync(path.join(evidence, 'context'), { recursive: true });
    const run = (revision: string) => execFileSync('bash', ['-c', command], {
      cwd, env: { ...process.env, RUNNER_TEMP: evidence, EVIDENCE: evidence, BASE_REVISION: revision },
    });
    run(initial);
    expect(JSON.parse(fs.readFileSync(path.join(evidence, 'context/pending-evidence.json'), 'utf8')))
      .not.toHaveProperty('gpt-6-2-sol');
    run(selected);
    const result = JSON.parse(fs.readFileSync(path.join(evidence, 'context/pending-evidence.json'), 'utf8'));
    expect(result['gpt-6-2-sol'].missing).toEqual(['codingTier', 'releaseDate', 'vendor']);
    expect(result['gpt-6-2-sol'].windows[0].text).toContain('gpt-6.2-sol');
    fs.symlinkSync('/etc/passwd', path.join(cwd, 'shared/model-information/sources/unsafe.json'));
    git(cwd, 'add', 'shared/model-information/sources/unsafe.json');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'symlink');
    expect(() => run(git(cwd, 'rev-parse', 'HEAD').trim())).toThrow();
    expect(fs.readdirSync(evidence).some(name => name.startsWith('model-sources.'))).toBe(false);
  });

  it('does not index tampered or incomplete evidence as successful captures', () => {
    fs.appendFileSync(path.join(evidence, 'openai-models.raw'), 'tampered');
    expect(() => indexCaptures(evidence)).toThrow('hash mismatch');
    expect(fs.readdirSync(evidence).some(file => file.endsWith('.index.json'))).toBe(false);
    expect(fs.existsSync(path.join(evidence, 'fact-cards.jsonl'))).toBe(false);
  });

  it('builds bounded, source-hashed section digests and a sorted source listing without modifying sources', () => {
    const adr = 'docs/adr/0004-model-information-management.md';
    const auth = 'docs/auth-matrix.md';
    fs.mkdirSync(path.join(cwd, 'docs/adr'), { recursive: true });
    const sections = [
      '#### Phase 3 source and projection ownership',
      '## Maintenance workflow',
      '### Coding tier and release date',
      '### Reasoning',
      '### Protocol and feature compatibility',
    ];
    const document = sections.map(heading =>
      `${heading}\n${'🚀 bounded policy '.repeat(600)}\n## Unselected section\nDo not include this.\n`).join('\n');
    fs.writeFileSync(path.join(cwd, adr), document);
    fs.writeFileSync(path.join(cwd, auth),
      '## Other credentials\nNot selected.\n### `/v1/decisions` (evals)\n| Credential | Decisions support |\n' +
      '| Classic PAT | Not verified. |\n| Actions job token | Context-limited. |\n### Other endpoint\nNot selected.\n');
    const originals = new Map([adr, auth].map(file => [file, fs.readFileSync(path.join(cwd, file))]));
    buildContext(evidence, cwd);
    const context = path.join(evidence, 'context');
    expect(fs.readdirSync(context).sort()).toEqual([
      'coding-tiers.json', 'credentials.json', 'maintenance.json', 'ownership.json',
      'protocols.json', 'reasoning.json', 'sources.json',
    ]);
    for (const name of fs.readdirSync(context).filter(file => file !== 'sources.json')) {
      const digest = JSON.parse(fs.readFileSync(path.join(context, name), 'utf8'));
      const bytes = originals.get(digest.source)!;
      const text = bytes.toString('utf8');
      expect(digest.sha256).toBe(hash(bytes));
      expect(digest.excerpt.startsWith(digest.heading)).toBe(true);
      expect(digest.excerpt).not.toContain('Not selected.');
      expect(digest.excerpt).not.toContain('Do not include this.');
      expect(Array.from(digest.excerpt).length).toBeLessThanOrEqual(8000);
      expect(digest.truncated).toBe(digest.source === adr);
      expect(text.split('\n').slice(digest.startLine - 1, digest.endLine).join('\n'))
        .toContain(digest.excerpt);
    }
    const listing = JSON.parse(fs.readFileSync(path.join(context, 'sources.json'), 'utf8'));
    expect(listing.source).toBe('shared/model-information/sources');
    expect(listing.files.map((file: { file: string }) => file.file)).toEqual(
      fs.readdirSync(path.join(cwd, listing.source)).sort().map(file => `${listing.source}/${file}`),
    );
    for (const file of listing.files) expect(file.sha256).toBe(hash(fs.readFileSync(path.join(cwd, file.file))));
    for (const [file, bytes] of originals) expect(fs.readFileSync(path.join(cwd, file))).toEqual(bytes);
    const first = fs.readdirSync(context).map(file => fs.readFileSync(path.join(context, file), 'utf8'));
    buildContext(evidence, cwd);
    expect(fs.readdirSync(context).map(file => fs.readFileSync(path.join(context, file), 'utf8'))).toEqual(first);
  });

  it('fails visibly for missing digest sections and rejects a symlinked context directory', () => {
    fs.mkdirSync(path.join(cwd, 'docs/adr'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'docs/adr/0004-model-information-management.md'), '# No selected sections');
    expect(() => buildContext(evidence, cwd)).toThrow('Missing context section');
    fs.rmdirSync(path.join(evidence, 'context'));
    fs.symlinkSync(cwd, path.join(evidence, 'context'), 'dir');
    expect(() => buildContext(evidence, cwd)).toThrow('not a symlink');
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
});
