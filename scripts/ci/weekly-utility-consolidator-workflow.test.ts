import { readFileSync } from 'fs';
import { resolve } from 'path';
import { load } from 'js-yaml';

it('allows direct and nested src TypeScript files in the utility consolidator source and handler', () => {
  const workflow = resolve(__dirname, '../../.github/workflows/weekly-utility-consolidator');
  const source = load(readFileSync(`${workflow}.md`, 'utf8').split('---')[1]) as {
    'safe-outputs': { 'create-pull-request': { 'allowed-files': string[] } };
  };
  const lock = load(readFileSync(`${workflow}.lock.yml`, 'utf8')) as {
    jobs: { safe_outputs: { steps: { env?: Record<string, string> }[] } };
  };
  const handler = lock.jobs.safe_outputs.steps.find(step => step.env?.GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG);
  const config = JSON.parse(handler!.env!.GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG);
  const allowed = source['safe-outputs']['create-pull-request']['allowed-files'];

  // gh-aw retains the slash in **/, so src/path-containment.ts needs a direct-child glob.
  expect(allowed.filter(pattern => pattern.startsWith('src/'))).toEqual(['src/*.ts', 'src/**/*.ts']);
  expect(config.create_pull_request.allowed_files).toEqual(allowed);
});
