import fs from 'node:fs';
import path from 'node:path';
import {
  createMaintenanceFixture, rawFile, quote, priced, catalog, fakeFetch,
} from './maintain.test-helpers';

const {
  captureSources, loadCaptures, refreshImport, buildReport, documentText, hash, json,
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
