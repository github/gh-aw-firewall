import childProcess from 'child_process';
import fs from 'fs';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { boundaryContext, boundarySymbols, collectCandidates, isProductionSource, readArchitectureCandidates, readOverlapCandidates, writeBoundaryContext } from './weekly-architecture';

describe('weekly architecture candidate collector', () => {
  it('scans paths and symbols for only the first three ranked unchecked proxy modules', () => {
    const paths = ['a', 'b', 'c', 'routing-d'].map(name => `containers/api-proxy/${name}.js`);
    const files = jest.spyOn(childProcess, 'execFileSync').mockReturnValue(paths.join('\0'));
    const read = jest.spyOn(fs, 'readFileSync').mockReturnValue('function routeRequest() {}');
    try {
      expect(readOverlapCandidates('types')).toEqual([paths[3], paths[0], paths[1]].map(file => ({
        key: `types:${file}`, files: [file], symbols: ['routeRequest'],
      })));
    } finally {
      read.mockRestore();
      files.mockRestore();
    }
  });

  it('opens the workflow handoff directory only when boundary context is requested', () => {
    const files = jest.spyOn(childProcess, 'execFileSync').mockReturnValue('');
    const open = jest.spyOn(fs, 'openSync').mockImplementation(() => {
      throw new Error('stop before writing');
    });
    try {
      readArchitectureCandidates();
      expect(open).not.toHaveBeenCalled();
      expect(() => readArchitectureCandidates(true)).toThrow('stop before writing');
      expect(open).toHaveBeenCalledWith('/tmp/gh-aw', expect.any(Number), 0o600);
    } finally {
      open.mockRestore();
      files.mockRestore();
    }
  });

  it('writes context atomically without following an existing destination symlink', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'boundary-context-test-'));
    try {
      const directory = path.join(root, 'agent');
      const target = path.join(root, 'target');
      mkdirSync(directory);
      writeFileSync(target, 'unchanged');
      symlinkSync(target, path.join(directory, 'candidate-context.md'));

      writeBoundaryContext(directory, 'context');
      expect(readFileSync(target, 'utf8')).toBe('unchanged');
      expect(readFileSync(path.join(directory, 'candidate-context.md'), 'utf8')).toBe('context');
      expect(lstatSync(path.join(directory, 'candidate-context.md')).mode & 0o777).toBe(0o600);
      expect(readdirSync(directory)).toEqual(['candidate-context.md']);
      writeBoundaryContext(directory, 'updated');
      expect(readFileSync(path.join(directory, 'candidate-context.md'), 'utf8')).toBe('updated');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('restricts owned directories and rejects symlinked context directories', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'boundary-context-test-'));
    try {
      const directory = path.join(root, 'agent');
      mkdirSync(directory);
      chmodSync(root, 0o777);
      chmodSync(directory, 0o777);
      writeBoundaryContext(directory, 'context');
      expect(lstatSync(root).mode & 0o022).toBe(0);
      expect(lstatSync(directory).mode & 0o022).toBe(0);
      const link = path.join(root, 'link');
      symlinkSync(directory, link);
      expect(() => writeBoundaryContext(link, 'context')).toThrow();
      const parentLink = `${root}-link`;
      symlinkSync(root, parentLink);
      try {
        expect(() => writeBoundaryContext(path.join(parentLink, 'agent'), 'context')).toThrow();
      } finally {
        unlinkSync(parentLink);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('indexes only the first three boundaries and bounds test import locations without test bodies', () => {
    const candidates = [1, 2, 3, 4].map(n => ({
      key: `group${n}`, files: [`src/a${n}.ts`, `src/b${n}.ts`], score: 1, evidence: {},
    }));
    const context = boundaryContext(candidates, [
      ...candidates.flatMap(({ files }) => [
        { path: files[0], text: `import './${files[1].slice(4, -3)}.js';\nexport const a = 1;` },
        { path: files[1], text: 'export const b = 1;' },
      ]),
      ...Array.from({ length: 9 }, (_, i) => ({ path: `src/${i}.test.ts`, text: "// private\nimport './a1';" })),
      { path: 'src/__tests__/caller.js', text: "require('../b3');" },
      { path: 'src/caller.test-utils.ts', text: "import './b2';" },
      { path: 'scripts/diagnostics/caller.test.ts', text: "import '../../src/b2';" },
      { path: 'tests/integration/caller.test.ts', text: "import '../../src/b2';" },
    ]);
    expect(context).toContain('src/a1.ts (2 lines); internal imports: src/b1.ts');
    expect(context).toContain('src/0.test.ts:2');
    expect(context).toContain('(+1 more)');
    expect(context).toContain('src/__tests__/caller.js:1');
    expect(context).toContain('src/caller.test-utils.ts:1');
    expect(context).toContain('scripts/diagnostics/caller.test.ts:1');
    expect(context).toContain('tests/integration/caller.test.ts:1');
    expect(context).not.toMatch(/group4|private|8\.test/);
  });

  it('excludes direct CommonJS aliases but retains locally declared symbols', () => {
    expect(boundarySymbols([{ path: 'src/group.js', text: `
const path = require('node:path'), https = require('https');
const result = buildResult(), handler = () => true;
const { importedHelper } = require('./helpers');
function buildResult() {}
class Boundary {}
module.exports = { createProductionRoutingController: importedHelper };
exports.otherPublicName = importedHelper;
` }])).toEqual([
      'result', 'handler', 'buildResult', 'Boundary',
      'createProductionRoutingController', 'otherPublicName',
    ]);
  });

  it('finds short named functions with parameter-order drift, including arrows', () => {
    const report = collectCandidates([
      { path: 'src/one.ts', text: 'export function isWithin(root, candidate) { return candidate.startsWith(root); }' },
      { path: 'src/two.ts', text: 'const isWithin = (candidate, root) => candidate.startsWith(root + "/");' },
      { path: 'src/three.ts', text: 'function is_within(root, candidate) { return root === candidate; }' },
      { path: 'src/ignored.test.ts', text: 'function isWithin(a, b) { return true; }' },
      { path: 'src/generated.ts', text: '// DO NOT EDIT\nfunction isWithin(a, b) { return true; }' },
      { path: 'src/nested.ts', text: 'function run() { const isWithin = () => true; }' },
      ...['a', 'b', 'c'].map(name => ({ path: `src/${name}.ts`, text: 'function main() {}' })),
    ]);
    expect(report.utilities).toHaveLength(1);
    expect(report.utilities[0]).toMatchObject({
      key: 'utility:iswithin',
      files: ['src/one.ts', 'src/three.ts', 'src/two.ts'],
      evidence: { definitions: expect.arrayContaining([{ file: 'src/two.ts', name: 'isWithin', line: 1, lines: 1, parameters: ['candidate', 'root'] }]) },
    });
  });

  it('finds coupled micro-files and prefix clusters using ESM and CommonJS edges', () => {
    const report = collectCandidates([
      { path: 'containers/api-proxy/routing-a.js', text: "const b = require('./routing-b');" },
      { path: 'containers/api-proxy/routing-b.js', text: "export { c } from './routing-c.js';" },
      { path: 'containers/api-proxy/routing-c.js', text: "import './routing-d.js';" },
      { path: 'containers/api-proxy/routing-d.js', text: 'export const d = 1;' },
      { path: 'containers/api-proxy/routing-unrelated.js', text: 'export const x = 1;' },
      { path: 'src/caller.ts', text: "import '../containers/api-proxy/routing-a.js';" },
    ]);
    expect(report.boundaries).toEqual([
      expect.objectContaining({
        key: 'coalesce:containers/api-proxy/routing-a.js',
        files: expect.arrayContaining(['containers/api-proxy/routing-d.js']),
        evidence: { internalEdges: 3, externalEdges: 1 },
      }),
    ]);
    const withoutUnrelated = collectCandidates([
      { path: 'src/group-a.ts', text: "import './group-b.js';" },
      { path: 'src/group-b.ts', text: "import './group-c';" },
      { path: 'src/group-c.ts', text: "import './group-d';" },
      { path: 'src/group-d.ts', text: 'export const d = 1;' },
    ]);
    expect(withoutUnrelated.boundaries.map(candidate => candidate.key)).toContain('extract:src/group');
  });

  it('ranks repeated fan-out without counting branches in nested callbacks', () => {
    const report = collectCandidates([{ path: 'containers/api-proxy/server.js', text: `
function wire() {
  getTokenReflectState(); getModelReflectState(); getRoutingReflectState();
  const callback = () => { if (x) {} if (y) {} };
}` }]);
    expect(report.registries).toEqual([expect.objectContaining({
      key: 'registry:containers/api-proxy/server.js:wire:2',
      evidence: { name: 'wire', line: 2, lines: 4, branches: 0, repeatedCalls: ['get*ReflectState'] },
    })]);
  });

  it('offers bounded subclusters instead of oversized filename families', () => {
    const files = Array.from({ length: 10 }, (_, index) => ({
      path: `src/routing-${index < 4 ? 'selection' : 'other'}-${index}.ts`,
      text: index < 3 ? `import './routing-selection-${index + 1}';` : 'export const value = 1;',
    }));
    const report = collectCandidates(files);
    expect(report.boundaries.map(candidate => candidate.key)).toContain('extract:src/routing-selection');
    expect(report.boundaries.every(candidate => candidate.files.length <= 8)).toBe(true);
    expect(report.boundaries.map(candidate => candidate.key)).not.toContain('extract:src/routing');
  });

  it('detects top-level reflect-hook wiring hidden in separate arrow callbacks', () => {
    const report = collectCandidates([{ path: 'containers/api-proxy/server.js', text: `
createManagementHandlers({
  tokens: () => getTokenReflectState(),
  models: () => getModelReflectState(),
  routing: () => getRoutingReflectState(),
});` }, { path: 'src/branches.ts', text: `function check() { ${'if (x) {}\n'.repeat(40)} }` }]);
    expect(report.registries[0]).toEqual(expect.objectContaining({
      key: 'registry:containers/api-proxy/server.js:object-wiring:2',
      evidence: expect.objectContaining({ repeatedCalls: ['get*ReflectState'] }),
    }));
  });

  it('ranks unchecked routing/upstream modules and ignores non-directive strings', () => {
    const report = collectCandidates([
      { path: 'containers/api-proxy/checked.js', text: '// @ts-check\nmodule.exports = {};' },
      { path: 'containers/api-proxy/other.js', text: 'module.exports = {};' },
      { path: 'containers/api-proxy/routing-new.js', text: 'const text = "// @ts-check";' },
      { path: 'containers/api-proxy/upstream-old.js', text: '// @ts-nocheck\nmodule.exports = {};' },
    ]);
    expect(report.metrics.uncheckedProxyFiles).toBe(3);
    expect(report.types.map(candidate => candidate.key)).toEqual([
      'types:containers/api-proxy/routing-new.js',
      'types:containers/api-proxy/upstream-old.js',
      'types:containers/api-proxy/other.js',
    ]);
  });

  it('is deterministic, caps each queue, and returns empty queues without inventing work', () => {
    const files = Array.from({ length: 10 }, (_, index) => ({
      path: `containers/api-proxy/file-${index}.js`, text: 'module.exports = {};',
    }));
    expect(collectCandidates(files)).toEqual(collectCandidates([...files].reverse()));
    expect(collectCandidates(files).types).toHaveLength(5);
    expect(collectCandidates([])).toMatchObject({ utilities: [], boundaries: [], registries: [], types: [] });
  });

  it('excludes test support and fails explicitly on invalid production syntax', () => {
    for (const file of [
      'src/a.test-utils.ts',
      'src/a.test-helpers.ts',
      'src/a.d.ts',
      'src/fixtures/a.ts',
      'src/test-helpers/a.ts',
      'containers/api-proxy/a.test.js',
      'containers/api-proxy/test-helpers/a.js',
    ]) {
      expect(isProductionSource(file)).toBe(false);
    }
    expect(() => collectCandidates([{ path: 'src/broken.ts', text: 'function {' }])).toThrow('Cannot parse src/broken.ts');
  });
});
