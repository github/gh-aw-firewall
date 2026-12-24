import { readFileSync } from 'fs';
import { resolve } from 'path';
import { load } from 'js-yaml';

const workflow = resolve(__dirname, '../../.github/workflows/weekly-registry-refactorer');
const source = readFileSync(`${workflow}.md`, 'utf8');

it('bounds full proxy validation and reports failures before the harness timeout', () => {
  expect(source).toContain('timeout -k 30s 20m npm --prefix containers/api-proxy test -- --maxWorkers=2');
  expect(source).toContain('call `report_incomplete` with the command, status and last observed suite');
});

it('permits top-level proxy regression tests alongside nested modules in the compiled handler', () => {
  const lock = load(readFileSync(`${workflow}.lock.yml`, 'utf8')) as {
    jobs: { safe_outputs: { steps: { env?: Record<string, string> }[] } };
  };
  const handler = lock.jobs.safe_outputs.steps.find(step => step.env?.GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG);
  const config = JSON.parse(handler!.env!.GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG);
  expect(config.create_pull_request.allowed_files).toEqual(expect.arrayContaining([
    'containers/api-proxy/*.test.js',
    'containers/api-proxy/**/*.js',
  ]));
});
