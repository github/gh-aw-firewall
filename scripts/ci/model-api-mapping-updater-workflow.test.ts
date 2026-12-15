import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

const workflowsDir = path.resolve(__dirname, '../../.github/workflows');
const source = fs.readFileSync(path.join(workflowsDir, 'model-api-mapping-updater.md'), 'utf8');
const lockText = fs.readFileSync(path.join(workflowsDir, 'model-api-mapping-updater.lock.yml'), 'utf8');
const frontmatter = yaml.load(source.split('---')[1]) as Record<string, any>;
const lock = yaml.load(lockText) as Record<string, any>;
const tools = '/opt/gh-aw/model-maintenance';

describe('scheduled canonical model source maintenance', () => {
  it('pins reviewed Copilot downloads in source and both installer jobs, independent of cache availability', () => {
    const version = '1.0.101';
    const checksumsSha256 = '018625eac68670d66ede904b9b82cdcd6ab8f87ba20e6e1fbdf0b62c8295d5be';
    expect(frontmatter.engine).toEqual({
      id: 'copilot', version, 'checksums-sha256': checksumsSha256,
    });
    const manifestLine = lockText.split('\n').find(line => line.startsWith('# gh-aw-manifest: '))!;
    expect(JSON.parse(manifestLine.slice('# gh-aw-manifest: '.length))).toMatchObject({
      threat_detection: { mode: 'enabled' },
    });
    for (const job of [lock.jobs.agent, lock.jobs.detection]) {
      const installers = job.steps.filter((step: { name: string }) =>
        step.name === 'Install GitHub Copilot CLI');
      expect(installers).toHaveLength(1);
      expect(installers[0].run).toBe(
        `bash "\${RUNNER_TEMP}/gh-aw/actions/install_copilot_cli.sh" ${version} --checksums-sha256 ${checksumsSha256} --cooldown-days 3`,
      );
      expect(installers[0]['continue-on-error']).toBeUndefined();
      expect(installers[0].if).toBeUndefined();
    }
  });

  it('runs every twelve hours off the hour and manually with serialized runs and a read-only agent token', () => {
    expect(frontmatter.on).toEqual({ schedule: 'every 12h', workflow_dispatch: null });
    expect(lock.on.workflow_dispatch).toBeDefined();
    expect(lock.on.schedule).toHaveLength(1);
    const [minute, ...interval] = lock.on.schedule[0].cron.split(' ');
    expect(minute).toMatch(/^\d{1,2}$/);
    expect(Number(minute)).toBeGreaterThan(0);
    expect(Number(minute)).toBeLessThan(60);
    expect(interval).toEqual(['*/12', '*', '*', '*']);
    expect(frontmatter.concurrency).toEqual({
      group: 'model-source-maintenance', 'cancel-in-progress': false,
    });
    expect(frontmatter.permissions).toEqual({
      'copilot-requests': 'write', contents: 'read', 'pull-requests': 'read',
    });
    expect(lock.jobs.agent.permissions.contents).toBe('read');
    expect(lock.jobs.agent.permissions['pull-requests']).not.toBe('write');
    expect(frontmatter.sandbox.agent.id).toBe('awf');
    expect(frontmatter.tools.edit).toBeNull();
  });

  it('limits authoring to canonical inputs, reports and every generated projection', () => {
    const outputs = frontmatter['safe-outputs'];
    const create = outputs['create-pull-request'];
    const push = outputs['push-to-pull-request-branch'];
    const { projections } = require('../model-information/maintain.cjs');
    expect(create).toMatchObject({
      draft: false, max: 1, 'auto-merge': false, 'auto-close-issue': false,
      'preserve-branch-name': true, 'allowed-branches': ['automation/model-source-maintenance-*'],
      'base-branch': 'main', 'fallback-as-issue': false,
      'patch-format': 'bundle',
    });
    expect(push).toMatchObject({
      target: '${{ needs.select_maintenance_pr.outputs.number }}',
      'required-title-prefix': 'chore: refresh canonical model sources',
      'fallback-as-pull-request': false,
      'patch-format': 'bundle',
    });
    expect(push['allowed-files']).toEqual(create['allowed-files']);
    for (const file of projections) {
      expect(create['allowed-files'].some((pattern: string) =>
        pattern === file || (pattern === 'shared/model-information/*.generated.json' &&
          /^shared\/model-information\/[^/]+\.generated\.json$/.test(file)))).toBe(true);
    }
    expect(create['allowed-files']).not.toContain('**/*');
    expect(create['allowed-files']).not.toContain('scripts/**');
    expect(outputs['merge-pull-request']).toBeUndefined();
    expect(outputs['create-issue']).toBeUndefined();
    expect(create['github-token-for-extra-empty-commit']).toBe('none');
  });

  it('omits unused GitHub MCP tools while retaining pre-agent PR selection and safe outputs', () => {
    expect(frontmatter.tools.github).toBe(false);
    const manifestLine = lockText.split('\n').find(line => line.startsWith('# gh-aw-manifest: '))!;
    const manifest = JSON.parse(manifestLine.slice('# gh-aw-manifest: '.length));
    expect(manifest.mcp_servers.some((server: { name: string }) => server.name === 'github')).toBe(false);
    expect(manifest.mcp_servers.some((server: { name: string }) => server.name === 'safeoutputs')).toBe(true);
    const selector = frontmatter.jobs.select_maintenance_pr.steps.find((step: any) => step.id === 'select');
    expect(selector.run).toContain('gh pr list');
    expect(selector.env.GH_TOKEN).toBe('${{ github.token }}');
  });

  it('indexes original captures before upload and requires bounded non-repeated evidence reads', () => {
    for (const producer of [frontmatter.jobs.select_maintenance_pr, lock.jobs.select_maintenance_pr]) {
      const capture = producer.steps.findIndex((step: any) => step.id === 'capture');
      const index = producer.steps.findIndex((step: any) =>
        step.run === 'node scripts/model-information/maintain.cjs index-captures');
      const context = producer.steps.findIndex((step: any) =>
        step.run === 'node scripts/model-information/maintain.cjs build-context');
      const upload = producer.steps.findIndex((step: any) => step.name === 'Upload captured evidence');
      expect(index).toBeGreaterThan(capture);
      expect(context).toBeGreaterThan(index);
      expect(context).toBeLessThan(upload);
    }
    expect(source).toContain('{source-id}.index.json');
    expect(source).toContain('locator-only `fact-cards.jsonl`');
    expect(source).toContain('at most 150 lines and at most 1,500');
    expect(source).toContain("`jq -Rrs '.[START:END]'` slices of at most 1,500 characters");
    expect(source).toContain('Never re-read a window already in context');
    expect(source).toContain('Ground all claims and verbatim quotes in unchanged approved captures');
  });

  it('starts with bounded doc digests instead of whole-file views while preserving receipt and validation gates', () => {
    expect(source).toContain('/tmp/gh-aw/model-maintenance/context/sources.json');
    for (const digest of ['ownership', 'maintenance', 'coding-tiers', 'reasoning', 'protocols', 'credentials']) {
      expect(source).toContain(`\`${digest}.json\``);
    }
    expect(source).toContain('Do not view whole docs');
    expect(source).toContain('at least 20 characters');
    expect(source).toContain('beforeSha256');
    expect(source).toContain('afterSha256');
    const body = source.split('\n---\n')[1];
    expect(Buffer.byteLength(body)).toBeLessThan(11000);
    expect(body).toMatch(/run generate\n.*run report\n.*run check\n.*run verify/);
    expect(body).toContain('Never\ncreate a second PR');
    expect(body).toContain('No auto-merge');
    expect(frontmatter.engine).not.toHaveProperty('max-turns');
    expect(frontmatter.tools).not.toHaveProperty('max-calls');
  });

  it('preserves independent validation, reuses the selected branch, and gates safe outputs', () => {
    const steps = frontmatter.steps as { name: string; run?: string; if?: string }[];
    const prepare = steps.find(step => step.name === 'Check out the selected maintenance PR')!.run!;
    expect(prepare).toContain('existing-pr.json');
    expect(prepare).toContain('refs/remotes/origin/$SELECTED_PR_HEAD');
    expect(prepare).toContain('git checkout -B "$SELECTED_PR_HEAD" "refs/remotes/origin/$SELECTED_PR_HEAD"');
    expect(prepare).toContain('= "$SELECTED_PR_BASE"');
    expect(prepare).toContain('git rev-parse HEAD');
    const stageCommand = 'git archive "$REVIEW_BASE" scripts/model-information shared/model-information containers/api-proxy/catalogue-contract';
    expect(prepare).toContain(stageCommand);
    expect(frontmatter.sandbox.agent.mounts).toContain(`${tools}:${tools}:ro`);
    expect(prepare).toContain(`tools=${tools}`);
    expect(prepare).toContain('npm ci --prefix "$tools" --ignore-scripts');
    expect(prepare).not.toContain('$GITHUB_WORKSPACE/node_modules');
    expect(prepare).toContain('ln -s scripts/model-information/maintenance-command.cjs "$tools/run"');
    expect(prepare.indexOf(stageCommand)).toBeLessThan(prepare.indexOf('git checkout -B'));
    expect(steps.some(step => step.run?.includes('maintain.cjs capture'))).toBe(false);
    expect(frontmatter['post-steps']).toBeUndefined();
    const agentSteps = lock.jobs.agent.steps;
    expect(agentSteps.some((step: any) =>
      step.name === 'Verify source ownership, evidence, complete projections and no-op')).toBe(false);
    const outputSteps = lock.jobs.safe_outputs.steps;
    const guardIndex = outputSteps.findIndex((step: any) =>
      step.name === 'Block writes after failed trusted validation');
    const processorIndex = outputSteps.findIndex((step: any) => step.id === 'process_safe_outputs');
    expect(guardIndex).toBeGreaterThan(0);
    expect(guardIndex).toBeLessThan(processorIndex);
    expect(outputSteps[guardIndex]).toMatchObject({
      run: 'test "$AGENT_RESULT" = success\ntest "$VALIDATION_RESULT" = success\n',
      env: {
        AGENT_RESULT: '${{ needs.agent.result }}',
        VALIDATION_RESULT: '${{ needs.validate_model_proposal.result }}',
      },
    });
    expect(outputSteps[processorIndex].if).toBeUndefined();
    expect(source).toContain(`${tools}/run verify`);
    expect(source).toContain(`${tools}/run generate`);
    expect(source).toContain('npm run models:check');
    expect(source).toContain('npm test -- --runInBand');
    expect(source).toContain('report_incomplete');
    expect(source).toContain('Missing pages/models alone');
    expect(source).toContain('Do not activate');
  });

  it('binds both the agent and privileged push processor to the trusted selected PR number', () => {
    const selection = frontmatter.jobs.select_maintenance_pr;
    expect(selection.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    expect(selection.outputs).toMatchObject({
      number: '${{ steps.select.outputs.number }}', head: '${{ steps.select.outputs.head }}',
    });

    const select = selection.steps.find((step: { id?: string }) => step.id === 'select');
    expect(select.run).toContain('test "$GITHUB_REF" = refs/heads/main');
    expect(select.run).not.toContain('--base main');
    expect(select.run).toContain('maintain.cjs select-pr');
    expect(select.run).toContain('check-pending-tiers "$base" "$review_base"');
    expect(select.run).toContain('.number // 0');
    expect(select.run).toContain('>> "$GITHUB_OUTPUT"');
    expect(frontmatter.jobs.agent.needs).toContain('select_maintenance_pr');
    expect(frontmatter['safe-outputs'].needs).toContain('select_maintenance_pr');
    expect(lock.jobs.agent.needs).toContain('select_maintenance_pr');
    expect(lock.jobs.safe_outputs.needs).toContain('select_maintenance_pr');
    const steps = lock.jobs.agent.steps as { env?: Record<string, string> }[];
    const toolConfig = JSON.parse(steps.find(step => step.env?.GH_AW_SAFE_OUTPUTS_CONFIG)!.env!.GH_AW_SAFE_OUTPUTS_CONFIG);
    const outputSteps = lock.jobs.safe_outputs.steps as { id?: string; env?: Record<string, string> }[];
    const handlerConfig = JSON.parse(outputSteps.find(step => step.id === 'process_safe_outputs')!
      .env!.GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG);
    for (const config of [toolConfig, handlerConfig]) {
      expect(config.push_to_pull_request_branch.target).toBe('${{ needs.select_maintenance_pr.outputs.number }}');
      expect(config.push_to_pull_request_branch.title_prefix).toBe('chore: refresh canonical model sources');
    }
  });

  it('anchors captures before the agent and validates the published bundle with independent trusted code', () => {
    const producer = frontmatter.jobs.select_maintenance_pr;
    expect(producer.outputs).toMatchObject({
      base_revision: '${{ steps.select.outputs.base_revision }}',
      review_base_revision: '${{ steps.select.outputs.review_base_revision }}',
      capture_sha256: '${{ steps.capture.outputs.sha256 }}',
    });
    const capture = producer.steps.find((step: any) => step.id === 'capture');
    expect(capture.run).toContain('maintain.cjs capture');
    expect(capture.run).toContain('sha256sum /tmp/gh-aw/model-maintenance/captures.json');
    expect(capture.run).toContain('>> "$GITHUB_OUTPUT"');
    expect(producer.steps.find((step: any) => step.name === 'Upload captured evidence')).toMatchObject({
      if: 'always()', with: { name: 'model-source-evidence', 'if-no-files-found': 'error' },
    });
    const validation = lock.jobs.validate_model_proposal;
    expect(validation.needs).toEqual(['agent', 'detection', 'select_maintenance_pr']);
    expect(validation.permissions).toEqual({ contents: 'read' });
    const checkout = validation.steps.find((step: any) => step.name === 'Checkout trusted model validation code');
    expect(checkout.with).toEqual({ 'persist-credentials': false, 'fetch-depth': 0, ref: '${{ github.sha }}' });
    const verify = validation.steps.find((step: any) => step.run?.includes('verify-proposal.cjs'));
    expect(verify.env).toEqual({
      AWF_MODEL_BASE_REVISION: '${{ needs.select_maintenance_pr.outputs.base_revision }}',
      AWF_MODEL_REVIEW_BASE_REVISION: '${{ needs.select_maintenance_pr.outputs.review_base_revision }}',
      AWF_MODEL_CAPTURE_SHA256: '${{ needs.select_maintenance_pr.outputs.capture_sha256 }}',
      AWF_MODEL_SELECTED_PR: '${{ needs.select_maintenance_pr.outputs.number }}',
    });
    expect(verify.run).toContain('"$RUNNER_TEMP/model-proposal" "$RUNNER_TEMP/model-source-evidence"');
    const downloads = validation.steps.filter((step: any) => step.uses?.startsWith('actions/download-artifact@'));
    expect(downloads.map((step: any) => step.with.name)).toEqual(['model-source-evidence', 'agent']);
    expect(validation.steps.at(-3).run).toContain('npm test -- --runInBand');
    expect(validation.steps.at(-2).run).toBe('npm run models:check');
    expect(validation.steps.at(-1).run).toContain('models-dev-catalog.test.js ai-credits-pricing-reference.test.js');
    expect(validation.steps.every((step: any) => step['continue-on-error'] !== true)).toBe(true);
    expect(lock.jobs.safe_outputs.needs).toContain('validate_model_proposal');
    expect(frontmatter['safe-outputs'].needs).toContain('validate_model_proposal');
  });

  it('grants only required script invocations, not unrestricted interpreters or package runners', () => {
    expect(frontmatter.tools.bash).toEqual([
      'cat', 'jq', 'sha256sum', 'git show:*', 'git diff:*', 'git status:*', 'git log:*',
      `${tools}/run`,
    ]);
    for (const tool of ['shell(node', 'shell(npm', 'shell(npx', 'shell(git:*)']) {
      expect(lockText).not.toContain(tool);
    }
    const launch = lock.jobs.agent.steps.find((step: { run?: string }) =>
      step.run?.includes('copilot_harness.cjs'))!.run;
    expect(launch).toContain(`shell(${tools}/run)`);
    // Run 44968178263 lost its proposal when `git status --short` and
    // `git --no-pager log` segments of a chained commit were denied unattended.
    for (const tool of ['shell(git status:*)', 'shell(git log:*)', 'shell(git add:*)', 'shell(git commit:*)']) {
      expect(launch).toContain(tool);
    }
    expect(source).toContain('Do not use global git options');
    expect(source).toContain('do not chain or pipe publishing');
    const entrypoint = path.resolve(__dirname, '../model-information/maintenance-command.cjs');
    expect(fs.statSync(entrypoint).mode & 0o111).not.toBe(0);
    for (const command of ['refresh-copilot-pricing', 'generate', 'report', 'check', 'verify']) {
      expect(source).toContain(`${tools}/run ${command}`);
    }
    expect(source).not.toContain(`${tools}/run test`);
    expect(source).toContain('exactly one of');
    expect(source).toContain('not inline scripts or unlisted helpers');
  });

  it('compares Copilot billing evidence without broadening the data-only or network gates', () => {
    const sources = require('../model-information/maintenance-sources.json');
    expect(sources.find((entry: any) => entry.id === 'copilot-pricing')).toMatchObject({
      urls: ['https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing'],
    });
    expect(frontmatter.network.allowed.filter((domain: string) => domain === 'docs.github.com')).toHaveLength(1);
    expect(source).toContain('`copilot-api` billing scope');
    expect(source).toContain('model/tariff/component provenance');
    expect(source).toContain('only independently evidenced successors');
    expect(source).toContain('Explicitly unavailable cache-write');
    expect(source).toContain('Never infer cached-input prices');
    expect(source).toContain('preserve all unrelated staged availability, reasoning, routing');
    expect(source).toContain('catalogue-pricing.test.js guards/ai-credits-tariff.test.js guards/ai-credits-notices.test.js guards/ai-credits-promotions.test.js guards/ai-credits-pricing-fallback.test.js');
    expect(frontmatter['safe-outputs']['create-pull-request']['allowed-files'])
      .not.toContain('containers/api-proxy/*.js');
    for (const file of [
      'containers/api-proxy/model-information.naming.generated.json',
      'src/model-information.naming.generated.json',
    ]) {
      expect(frontmatter['safe-outputs']['create-pull-request']['allowed-files']).toContain(file);
      expect(frontmatter['safe-outputs']['push-to-pull-request-branch']['allowed-files']).toContain(file);
    }
  });

  it('requires provider-qualified Decisions evidence, incomplete reporting and runtime regressions', () => {
    const sources = require('../model-information/maintenance-sources.json');
    for (const id of ['openai-decisions', 'openai-decisions-sdk', 'copilot-decisions', 'copilot-decisions-auth']) {
      expect(sources.find((entry: any) => entry.id === id)).toMatchObject({ kind: 'documentation' });
      expect(source).toContain(`\`${id}\``);
    }
    expect(source).toContain('new supported **exact** model IDs');
    expect(source).toContain('typed-question/input/cache constraints and lifecycle changes');
    expect(source).toContain('PAT rejection is not model incompatibility');
    expect(source).toContain('Report failed documentation retrieval');
    expect(source).toContain('Do not hand-edit `modelProtocols`');
    expect(sources.find((entry: any) => entry.id === 'openai-reasoning')).toMatchObject({
      kind: 'documentation',
      urls: ['https://developers.openai.com/api/docs/guides/reasoning'],
    });
    expect(source).toContain('shared/model-information/sources/native-protocols.json');
    expect(source).toContain('shared/model-information/sources/mapping.json');
    expect(source).toContain('features.tool_calls');
    expect(source).toContain('feature: "tool_calls"');
    expect(source).toContain('Copilot captures and OpenRouter listings never vouch for native');
    expect(source).toContain('openai-reasoning');
    expect(source).toContain('omit\n`routing.contextWindowTokens` instead of inventing a capacity');
    const check = frontmatter.jobs.validate_model_proposal.steps.at(-1).run;
    for (const test of ['model-api-mapping.test.js', 'runtime-model-catalog.test.js',
      'routing-catalogue.test.js', 'routing-candidates.test.js', 'routing-fallback.test.js',
      'tier-model-selector.parity.test.js', 'tier-model-selector.effort.test.js',
      'tier-model-selector.narrowing.test.js', 'tier-model-selector.http-contract.test.js',
      'tier-model-selector.gemini.test.js', 'server.model-recovery.test.js',
      'wire-api-compat.test.js', 'server.decisions.test.js']) {
      expect(check).toContain(test);
      expect(lock.jobs.validate_model_proposal.steps.at(-1).run).toContain(test);
    }
  });

  it('compiles authoring and no-op tools but not merge or publication', () => {
    const manifestLine = lockText.split('\n').find(line => line.startsWith('# gh-aw-manifest: '))!;
    const manifest = JSON.parse(manifestLine.slice('# gh-aw-manifest: '.length));
    const safeTools = manifest.mcp_servers.find((server: any) => server.name === 'safeoutputs').tools;
    expect(safeTools).toEqual(expect.arrayContaining([
      'noop', 'report_incomplete', 'create_pull_request', 'push_to_pull_request_branch',
    ]));
    expect(safeTools).not.toContain('merge_pull_request');
    expect(safeTools).not.toContain('create_release');
    expect(safeTools).not.toContain('create_issue');
    expect(lockText).not.toContain('GH_AW_CI_TRIGGER_TOKEN');
    expect(lockText.split('\n')[0]).toContain('"compiler_version":"v1.4.13"');
  });

  it('creates maintenance PR titles accepted by the existing repository title gate', () => {
    const titleWorkflow = yaml.load(fs.readFileSync(path.join(workflowsDir, 'pr-title.yml'), 'utf8')) as {
      jobs: Record<string, {
        steps: { uses?: string; with: { types: string; scopes: string; subjectPattern: string } }[];
      }>;
    };
    const gate = titleWorkflow.jobs['pr-title'].steps.find(step =>
      step.uses?.startsWith('amannn/action-semantic-pull-request@'))?.with;
    if (!gate) throw new Error('Missing repository PR title gate');
    const { maintenanceTitle } = require('../model-information/maintain.cjs');
    const match = maintenanceTitle.match(/^([a-z]+)(?:\(([^)]+)\))?: (.+)$/)!;
    expect(match).not.toBeNull();
    expect(gate.types.split(/\s+/)).toContain(match[1]);
    if (match[2]) expect(gate.scopes.split(/\s+/)).toContain(match[2]);
    expect(match[3]).toMatch(new RegExp(gate.subjectPattern));
    expect(maintenanceTitle).toBe(
      `${frontmatter['safe-outputs']['create-pull-request']['title-prefix']}refresh canonical model sources`,
    );
    expect(frontmatter['safe-outputs']['push-to-pull-request-branch']['required-title-prefix'])
      .toBe(maintenanceTitle);
  });
});
