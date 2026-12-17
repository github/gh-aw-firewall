import { readFileSync } from 'fs';
import { resolve } from 'path';
import { load } from 'js-yaml';

it('allows direct and nested proxy modules in the weekly typecheck source and handler', () => {
  const workflow = resolve(__dirname, '../../.github/workflows/weekly-proxy-typecheck');
  const source = load(readFileSync(`${workflow}.md`, 'utf8').split('---')[1]) as {
    'safe-outputs': { 'create-pull-request': { 'allowed-files': string[] } };
  };
  const lock = load(readFileSync(`${workflow}.lock.yml`, 'utf8')) as {
    jobs: { safe_outputs: { steps: { env?: Record<string, string> }[] } };
  };
  const handler = lock.jobs.safe_outputs.steps.find(step => step.env?.GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG);
  const config = JSON.parse(handler!.env!.GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG);
  const allowed = source['safe-outputs']['create-pull-request']['allowed-files'];

  // gh-aw keeps the slash in **/, so it misses direct children like logging.js and routing-errors.js.
  expect(allowed).toEqual([
    'containers/api-proxy/*.js',
    'containers/api-proxy/**/*.js',
    'containers/api-proxy/*.cjs',
    'containers/api-proxy/**/*.cjs',
    'containers/api-proxy/*.d.ts',
    'containers/api-proxy/**/*.d.ts',
    'tsconfig.api-proxy.json',
    'package.json',
    'docs/**/*.md',
  ]);
  expect(config.create_pull_request.allowed_files).toEqual(allowed);
});
