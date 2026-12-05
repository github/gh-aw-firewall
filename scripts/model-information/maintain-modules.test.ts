import path from 'node:path';
import { spawnSync } from 'node:child_process';

const maintenance = require('./maintain.cjs');

describe('maintenance module boundaries', () => {
  it('preserves the exact ordered facade exports and pricing alias', () => {
    expect(Object.keys(maintenance)).toEqual([
      'captureSources', 'loadCaptures', 'indexCaptures', 'buildContext', 'refreshImport',
      'proposeCopilotPricing', 'buildReport', 'selectPullRequest', 'checkPendingTierFacts',
      'refreshCopilotPricing', 'facts', 'differences', 'reviewReasons', 'inspectCatalogue',
      'documentText', 'hash', 'json', 'allowed', 'projections', 'catalogueFacts',
      'runtimeResolutionFacts', 'runtimeConsumerEffects', 'verifyCommittedTree', 'maintenanceTitle',
      'backendScopedFallbackFacts', 'backendScopedFallbackEffects', 'importedMedianFacts',
      'importedMedianEffects', 'importedMedianInterpretation',
    ]);
    expect(maintenance.refreshCopilotPricing).toBe(maintenance.proposeCopilotPricing);
  });

  it.each([
    {
      module: 'capture',
      symbols: ['captureSources', 'loadCaptures', 'indexCaptures', 'buildContext', 'inspectCatalogue', 'documentText'],
    },
    {
      module: 'facts',
      symbols: ['facts', 'differences', 'catalogueFacts', 'runtimeResolutionFacts',
        'backendScopedFallbackFacts', 'importedMedianFacts'],
    },
    {
      module: 'effects',
      symbols: ['runtimeConsumerEffects', 'backendScopedFallbackEffects',
        'importedMedianEffects', 'importedMedianInterpretation'],
    },
    {
      module: 'report',
      symbols: ['buildReport', 'reviewReasons', 'allowed', 'projections'],
    },
    {
      module: 'shared',
      symbols: ['hash', 'json'],
    },
  ])('re-exports $module symbols without wrappers or copies', ({ module, symbols }) => {
    const focused = require(`./maintain-${module}.cjs`);
    for (const symbol of symbols) {
      expect(maintenance[symbol]).toBe(focused[symbol]);
    }
  });

  it.each(['capture', 'facts', 'effects', 'report', 'shared'])(
    'loads %s before the facade without CLI side effects or eager import tooling',
    module => {
      const result = spawnSync(process.execPath, ['-e', `
        const assert = require('node:assert/strict');
        const path = require('node:path');
        const Module = require('node:module');
        const facadePath = ${JSON.stringify(path.join(__dirname, 'maintain.cjs'))};
        const modulePath = ${JSON.stringify(path.join(__dirname, 'maintain-'))} + ${JSON.stringify(module)} + '.cjs';
        const load = Module._load;
        let loadingFocused = true;
        Module._load = function(request, parent, isMain) {
          if (loadingFocused && path.basename(request) === 'maintain.cjs') {
            throw new Error('Focused modules must not require the facade');
          }
          if (request.includes('shared/model-information/') ||
              (!Module.isBuiltin(request) && !request.startsWith('.') && !path.isAbsolute(request))) {
            throw new Error('Eager import tooling or external dependency: ' + request);
          }
          return load.call(this, request, parent, isMain);
        };
        process.argv = [process.execPath, facadePath, 'unexpected-command'];
        const focused = require(modulePath);
        assert.ok(Object.keys(focused).length > 0);
        assert.equal(require.cache[facadePath], undefined);
        loadingFocused = false;
        const facade = require(facadePath);
        assert.equal(typeof facade.selectPullRequest, 'function');
        assert.equal(process.exitCode, undefined);
        console.log('loaded');
      `], { cwd: __dirname, encoding: 'utf8', timeout: 10000 });
      expect({ status: result.status, stdout: result.stdout, stderr: result.stderr })
        .toEqual({ status: 0, stdout: 'loaded\n', stderr: '' });
    },
  );
});
