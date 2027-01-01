import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import * as yaml from 'js-yaml';
import { applyGeneralWorkflowPatches } from './apply-general-workflow-patches';
import { generateDockerCompose } from '../../src/compose-generator';
import { getSafeHostUid, getSafeHostGid } from '../../src/host-identity';
import { applyConfigOptionsInPlaceWithCliPrecedence } from '../../src/config-precedence';
import { baseConfig, mockNetworkConfig } from '../../src/test-helpers/docker-test-fixtures.test-utils';
import { buildRouterService } from '../../src/services/router-service';
import { parseImageTag } from '../../src/image-tag';
import { cleanupRoutingState, stageRoutingConversation } from '../../src/routing/bootstrap';
import { validateSkipPullWithBuildLocal } from '../../src/option-parsers';
import { applySecurityMode } from '../../src/commands/validators/security-mode';

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('../../src/test-helpers/mock-execa.test-utils').execaMockFactory());

interface Step {
  name: string;
  run?: string;
  env?: Record<string, string | number>;
  'timeout-minutes'?: number;
}

const root = path.resolve(__dirname, '../..');
const imageArgs = '--image-registry awf-smoke --image-tag "${AWF_SMOKE_IMAGE_TAG:?}" --skip-pull';
const routingImageArgs =
  '--image-registry awf-smoke --image-tag "${AWF_SMOKE_IMAGE_TAG:?}" ' +
  '$(if [ "${GH_AW_MODEL_ROUTING:-0}" != "1" ]; then printf %s --skip-pull; fi)';

describe.each([
  ['claude', 20, 'Claude Code'],
  ['codex', 20, 'Codex'],
  ['copilot', 15, 'GitHub Copilot'],
  ['copilot-byok', 15, 'GitHub Copilot'],
  ['copilot-network-isolation', 15, 'GitHub Copilot'],
  ['otel-tracing', 15, 'GitHub Copilot'],
  ['services', 10, 'GitHub Copilot'],
])('Smoke %s local image preparation', (workflow, executionTimeout, engine) => {
  const workflowPath = path.join(root, `.github/workflows/smoke-${workflow}.lock.yml`);
  const source = fs.readFileSync(path.join(root, `.github/workflows/smoke-${workflow}.md`), 'utf8');
  const frontmatter = yaml.load(source.split('---')[1]) as {
    steps: Step[];
    'timeout-minutes': number;
  };
  const preparation = frontmatter.steps.find(step => step.name === 'Build local AWF smoke images')!;
  let directory: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-smoke-images-'));
    // Compose scans writable mounts; don't scan the checkout shared by parallel tests.
    const workspace = path.join(directory, 'workspace');
    fs.mkdirSync(workspace);
    jest.replaceProperty(process, 'env', { ...process.env, GITHUB_WORKSPACE: workspace });
    fs.mkdirSync(path.join(directory, 'awf-smoke'), { recursive: true });
    fs.copyFileSync(
      path.join(root, 'scripts/ci/build-smoke-images.sh'),
      path.join(directory, 'awf-smoke/build-smoke-images.sh'),
    );
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const runPreparation = (failure = '', command = preparation.run) => {
    const calls: string[][] = [];
    // Stub Docker at the process boundary; real build commands must never run in this fixture.
    const script = `
docker() {
  printf '%s\\n' "$*" >> "$CALLS"
  case "$*" in *"$FAILURE"*) if [ -n "$FAILURE" ]; then return 7; fi ;; esac
}
export -f docker
${command}
`;
    const result = spawnSync('bash', ['-c', script], {
      cwd: root,
      encoding: 'utf8',
      timeout: 10000,
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: directory,
        GITHUB_RUN_ID: '12345',
        GITHUB_RUN_ATTEMPT: '2',
        GITHUB_ENV: path.join(directory, 'env'),
        CALLS: path.join(directory, 'calls'),
        FAILURE: failure,
      },
    });
    if (fs.existsSync(path.join(directory, 'calls'))) {
      for (const call of fs.readFileSync(path.join(directory, 'calls'), 'utf8').trim().split('\n')) {
        calls.push(call.split(' '));
      }
    }
    return { result, calls };
  };

  it('builds the exact Compose contexts, build args, and reusable image references', () => {
    const { result, calls } = runPreparation();
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(fs.readFileSync(path.join(directory, 'env'), 'utf8'))
      .toBe('AWF_SMOKE_IMAGE_TAG=run-12345-2\n');
    const config = {
      ...baseConfig, workDir: directory, enableApiProxy: true, copilotGithubToken: 'fixture',
      imageRegistry: 'awf-smoke', imageTag: 'run-12345-2', skipPull: true,
      ...(workflow === 'codex' ? { difcProxyHost: 'awmg-cli-proxy:18443' } : {}),
    };
    const network = { ...mockNetworkConfig, proxyIp: '172.30.0.30', cliProxyIp: '172.30.0.50' };
    const execution = generateDockerCompose(config, network);
    const localBuild = generateDockerCompose({ ...config, buildLocal: true }, network);
    const roles = [
      ['squid', 'squid-proxy'], ['agent', 'agent'], ['api-proxy', 'api-proxy'],
      ...(workflow === 'codex' ? [['cli-proxy', 'cli-proxy']] : []),
    ];
    for (const [image, service] of roles) {
      const build = localBuild.services[service].build!;
      expect(build.dockerfile).toBe('Dockerfile');
      expect(path.resolve(root, `containers/${image}`)).toBe(build.context);
      const args = image === 'agent'
        ? ['--build-arg', `USER_UID=${getSafeHostUid()}`, '--build-arg', `USER_GID=${getSafeHostGid()}`]
        : [];
      expect(calls).toContainEqual([
        'build', ...args, '--tag', execution.services[service].image!, `containers/${image}`,
      ]);
      if (image === 'agent') {
        expect(build.args).toEqual({ USER_UID: getSafeHostUid(), USER_GID: getSafeHostGid() });
      }
      expect(calls).toContainEqual(['image', 'inspect', execution.services[service].image!]);
    }
    if (workflow !== 'codex') {
      const router = buildRouterService({
        imageConfig: {
          useGHCR: false, registry: 'awf-smoke',
          parsedTag: parseImageTag('run-12345-2'), projectRoot: root,
        },
      });
      expect(calls).toContainEqual([
        'build', '--build-arg', `OPENAPI_SHA256=${router.build.args.OPENAPI_SHA256}`,
        '--tag', 'awf-smoke/router:run-12345-2', path.relative(root, router.build.context),
      ]);
      expect(calls).toContainEqual(['image', 'inspect', 'awf-smoke/router:run-12345-2']);
    }
    expect(calls).toHaveLength(8);
    for (const service of Object.values(execution.services)) {
      expect(service.build).toBeUndefined();
      expect(calls).toContainEqual(['image', 'inspect', service.image!]);
    }
  });

  if (workflow === 'codex') {
    it('prepares only the images required by the trusted browser Compose services', () => {
      const browser = yaml.load(source.split('---')[1]) as {
        jobs: { verify_playwright: { steps: Step[] } };
      };
      const command = browser.jobs.verify_playwright.steps.find(step => step.name === 'Build trusted AWF smoke images')!.run!;
      const { result, calls } = runPreparation('', command);
      expect(result.status).toBe(0);
      const config = {
        ...baseConfig, workDir: directory, imageRegistry: 'awf-smoke',
        imageTag: 'run-12345-2', skipPull: true,
      };
      applySecurityMode(config);
      const compose = generateDockerCompose(config, {
        ...mockNetworkConfig, proxyIp: '172.30.0.30',
      });
      for (const service of Object.values(compose.services)) {
        expect(service.build).toBeUndefined();
        expect(calls).toContainEqual(['image', 'inspect', service.image!]);
      }
      expect(calls.filter(call => call[0] === 'build').map(call => call[call.length - 1]))
        .toEqual(['containers/squid', 'containers/agent', 'containers/api-proxy']);
      expect(calls).toHaveLength(6);
    });

    it('rejects unknown image selections before building or publishing a tag', () => {
      const { result, calls } = runPreparation('', 'bash scripts/ci/build-smoke-images.sh squid ../invalid');
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Unknown smoke image: ../invalid');
      expect(calls).toEqual([]);
      expect(fs.existsSync(path.join(directory, 'env'))).toBe(false);
    });
  }

  if (workflow === 'services') {
    it('passes the prepared run-specific tag to the probe and reaches every service check', () => {
      const { result } = runPreparation();
      expect(result.status).toBe(0);
      const probe = frontmatter.steps.find(step => step.name === 'Require sandbox service connectivity')!;
      const callsPath = path.join(directory, 'probe-calls');
      const probeResult = spawnSync('bash', ['-euc', `
        set -a
        source "$GITHUB_ENV"
        set +a
        sudo() {
          while [ "$1" != -- ]; do
            printf '%s ' "$1" >> "$CALLS"
            shift
          done
          printf '%s\\n' -- >> "$CALLS"
          shift
          "$@"
        }
        timeout() { shift; "$@"; }
        redis-cli() { printf 'redis-cli %s\\n' "$*" >> "$CALLS"; echo PONG; }
        pg_isready() { printf 'pg_isready %s\\n' "$*" >> "$CALLS"; }
        psql() { printf 'psql %s\\n' "$*" >> "$CALLS"; echo 1; }
        export -f timeout redis-cli pg_isready psql
        ${probe.run}
      `], {
        encoding: 'utf8',
        timeout: 5000,
        env: {
          PATH: process.env.PATH,
          GITHUB_ENV: path.join(directory, 'env'),
          CALLS: callsPath,
          SMOKE_SERVICES_EVIDENCE_FILE: path.join(directory, 'evidence', 'connectivity.txt'),
        },
      });
      expect(probeResult.error).toBeUndefined();
      expect(probeResult.status).toBe(0);
      const calls = fs.readFileSync(callsPath, 'utf8').trim().split('\n');
      expect(calls).toHaveLength(4);
      expect(calls[0]).toContain('--image-registry awf-smoke --image-tag run-12345-2 --skip-pull');
      expect(calls[0]).toContain('--allow-domains github.com --allow-host-service-ports 5432,6379');
      expect(calls.slice(1)).toEqual([
        'redis-cli -h host.docker.internal -p 6379 PING',
        'pg_isready -h host.docker.internal -p 5432 -U postgres -t 10',
        'psql -h host.docker.internal -p 5432 -U postgres -d smoketest -v ON_ERROR_STOP=1 -t -A -c SELECT 1',
      ]);
    });
  }

  it.each([
    'build --tag awf-smoke/squid',
    `build --build-arg USER_UID=${getSafeHostUid()} --build-arg USER_GID=${getSafeHostGid()} --tag awf-smoke/agent`,
    'build --tag awf-smoke/api-proxy',
    'image inspect awf-smoke/squid',
    'image inspect awf-smoke/agent',
    'image inspect awf-smoke/api-proxy',
    ...(workflow === 'codex'
      ? ['build --tag awf-smoke/cli-proxy', 'image inspect awf-smoke/cli-proxy']
      : ['build --build-arg OPENAPI_SHA256=', 'image inspect awf-smoke/router']),
  ])(
    'fails closed before publishing image selection on %s failure', failure => {
      const { result } = runPreparation(failure);
      expect(result.status).toBe(7);
      expect(fs.existsSync(path.join(directory, 'env'))).toBe(false);
    },
  );

  it('overrides compiler release digests instead of selecting published images', () => {
    const options = { imageRegistry: 'awf-smoke', imageTag: 'run-12345-2', skipPull: true };
    applyConfigOptionsInPlaceWithCliPrecedence(options, {
      imageRegistry: 'ghcr.io/github/gh-aw-firewall',
      imageTag: `0.29.0,squid=sha256:${'a'.repeat(64)}`,
    }, name => ['imageRegistry', 'imageTag', 'skipPull'].includes(name));
    expect(options).toEqual({ imageRegistry: 'awf-smoke', imageTag: 'run-12345-2', skipPull: true });
  });

  it('stages configs that select the prepared images in every routing mode', () => {
    const lock = yaml.load(fs.readFileSync(workflowPath, 'utf8')) as {
      jobs: { agent: { steps: Step[] } };
    };
    const launch = lock.jobs.agent.steps.find(step => step.name === `Execute ${engine} CLI`)!;
    const execute = launch.run!;
    const invocation = execute.split('\n').find(line => line.includes('awf --config '))!
      .replace(/^.*?awf --config /, 'awf --config ')
      .trim().replace(/\\$/, '');
    const servicePorts = new Map([
      ["${{ job.services['postgres'].ports['5432'] }}", '5432'],
      ["${{ job.services['redis'].ports['6379'] }}", '6379'],
    ]);
    const servicePortEnv = Object.fromEntries(Object.entries(launch.env ?? {}).flatMap(([name, expression]) => {
      const port = servicePorts.get(String(expression));
      return port ? [[name, port]] : [];
    }));
    const configs = execute.split('\n').filter(line => line.startsWith("printf '%s\\n' ") && line.endsWith('/awf-config.json"'));
    expect(configs.length).toBeGreaterThan(0);
    fs.mkdirSync(path.join(directory, 'gh-aw'));
    for (const stage of configs) {
      const result = spawnSync('bash', ['-euc', stage], {
        env: { PATH: process.env.PATH, RUNNER_TEMP: directory, GH_AW_MAX_AI_CREDITS: '10' },
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      const config = JSON.parse(fs.readFileSync(path.join(directory, 'gh-aw/awf-config.json'), 'utf8'));
      expect(config.container).not.toHaveProperty('images');
      expect(config.container).not.toHaveProperty('imageTag');
      const invocationResult = spawnSync('bash', ['-euc', `
        awf() { printf '%s\\0' "$@"; }
        ${invocation}
      `], {
        env: {
          PATH: process.env.PATH, RUNNER_TEMP: directory, GITHUB_WORKSPACE: root,
          AWF_SMOKE_IMAGE_TAG: 'run-12345-2',
          GH_AW_MODEL_ROUTING: config.experimental?.modelRouting ? '1' : '0',
          ...servicePortEnv,
        },
        encoding: 'utf8',
        timeout: 5000,
      });
      expect(invocationResult.error).toBeUndefined();
      expect(invocationResult.status).toBe(0);
      const args = invocationResult.stdout.split('\0').filter(Boolean);
      if (workflow === 'services') {
        expect(args[args.indexOf('--allow-host-service-ports') + 1]).toBe('5432,6379');
      }
      const skipPull = args.includes('--skip-pull');
      expect(validateSkipPullWithBuildLocal(skipPull, config.container.buildLocal)).toEqual({ valid: true });
      expect(skipPull).toBe(!config.experimental?.modelRouting);
      const runtimeConfig = {
        ...baseConfig, ...config.container, workDir: directory,
        enableApiProxy: true, copilotGithubToken: 'fixture',
        imageRegistry: 'awf-smoke', imageTag: 'run-12345-2', skipPull,
        experimentalModelRouting: config.experimental?.modelRouting,
        ...(workflow === 'codex' ? { difcProxyHost: args[args.indexOf('--difc-proxy-host') + 1] } : {}),
        modelRouting: config.apiProxy.routing && {
          ...config.apiProxy.routing,
          task: { conversationFile: path.join(directory, 'conversation.json') },
        },
      };
      if (runtimeConfig.experimentalModelRouting) {
        fs.writeFileSync(runtimeConfig.modelRouting.task.conversationFile, JSON.stringify([
          { role: 'user', parts: [{ text: 'Run the smoke checks' }] },
        ]));
        const platform = process.platform;
        try {
          Object.defineProperty(process, 'platform', { value: 'linux' });
          expect(stageRoutingConversation(runtimeConfig)).toBeDefined();
          const compose = generateDockerCompose(runtimeConfig, {
            ...mockNetworkConfig, proxyIp: '172.30.0.30',
          });
          const { calls } = runPreparation();
          for (const [service, image] of [
            ['squid-proxy', 'squid'], ['agent', 'agent'], ['api-proxy', 'api-proxy'], ['router', 'router'],
          ]) {
            const build = compose.services[service].build!;
            const args = Object.entries(build.args ?? {}).flatMap(([key, value]) => [
              '--build-arg', `${key}=${value}`,
            ]);
            expect(calls).toContainEqual([
              'build', ...args, '--tag', `awf-smoke/${image}:run-12345-2`, path.relative(root, build.context),
            ]);
          }
        } finally {
          cleanupRoutingState(runtimeConfig);
          Object.defineProperty(process, 'platform', { value: platform });
        }
        continue;
      }
      const compose = generateDockerCompose(runtimeConfig, {
        ...mockNetworkConfig, proxyIp: '172.30.0.30', cliProxyIp: '172.30.0.50',
      });
      expect(compose.services['squid-proxy'].image).toBe('awf-smoke/squid:run-12345-2');
      expect(compose.services.agent.image).toBe('awf-smoke/agent:run-12345-2');
      expect(compose.services['api-proxy'].image).toBe('awf-smoke/api-proxy:run-12345-2');
      if (workflow === 'codex') {
        expect(args).toContain('--difc-proxy-host');
        expect(runtimeConfig.difcProxyHost).toBe('awmg-cli-proxy:18443');
        expect(compose.services['cli-proxy'].image).toBe('awf-smoke/cli-proxy:run-12345-2');
        const { calls } = runPreparation();
        for (const service of Object.values(compose.services)) {
          expect(calls).toContainEqual(['image', 'inspect', service.image!]);
        }
      }
    }
  });

  it('rejects prepared-image workflows without a local CLI install anchor', () => {
    expect(() => applyGeneralWorkflowPatches(
      `      - name: ${preparation.name}\n        run: echo prepare\n`, workflowPath,
    )).toThrow('Smoke image preparation requires the local AWF install step');
  });

  it('gives preparation its own bounded budget before the unchanged runtime budget and compiler step allowance', () => {
    const lock = yaml.load(fs.readFileSync(workflowPath, 'utf8')) as {
      jobs: { agent: { steps: Step[]; 'timeout-minutes': number } };
    };
    const steps = lock.jobs.agent.steps;
    const preserveIndex = steps.findIndex(step => step.name === 'Preserve smoke image preparation helper');
    const checkoutIndex = steps.findIndex(step => step.name === 'Checkout PR branch');
    const buildIndex = steps.findIndex(step => step.name === 'Build awf');
    const installIndex = steps.findIndex(step => step.name === 'Install awf binary (local)');
    const prepareIndex = steps.findIndex(step => step.name === preparation.name);
    const executeIndex = steps.findIndex(step => step.name === `Execute ${engine} CLI`);
    expect(preserveIndex).toBeGreaterThan(-1);
    expect(preserveIndex).toBeLessThan(checkoutIndex);
    expect(steps[preserveIndex].run).toContain(
      '"${GITHUB_WORKSPACE}/scripts/ci/build-smoke-images.sh" "${RUNNER_TEMP}/awf-smoke/build-smoke-images.sh"',
    );
    expect(buildIndex).toBeGreaterThan(checkoutIndex);
    expect(installIndex).toBeGreaterThan(buildIndex);
    expect(prepareIndex).toBeGreaterThan(installIndex);
    expect(prepareIndex).toBeLessThan(executeIndex);
    expect(steps[prepareIndex].run).toBe(preparation.run);
    expect(steps[prepareIndex]['timeout-minutes']).toBe(35);
    expect(steps[executeIndex]['timeout-minutes']).toBe(frontmatter['timeout-minutes'] + 2);
    expect(steps[executeIndex].env?.GH_AW_TIMEOUT_MINUTES)
      .toBe(String(frontmatter['timeout-minutes']));
    expect(frontmatter['timeout-minutes']).toBe(executionTimeout);
    expect(lock.jobs.agent['timeout-minutes']).toBeGreaterThanOrEqual(35 + Number(executionTimeout));
    expect(steps[executeIndex].run).toContain(
      steps[executeIndex].run!.includes('\\"modelRouting\\":true') ? routingImageArgs : imageArgs,
    );
    expect(steps[executeIndex].run).not.toContain('--build-local');
    expect(steps[executeIndex].run).not.toMatch(/docker (?:build|compose .*build)/);
    expect(applyGeneralWorkflowPatches(fs.readFileSync(workflowPath, 'utf8'), workflowPath).content)
      .toBe(fs.readFileSync(workflowPath, 'utf8'));
  });

  it.each(['--skip-pull', '--image-tag 0.29.0 --skip-pull', '--build-local'])(
    'replaces compiler image selection %s and remains idempotent', flags => {
      const input = '      - name: Checkout PR branch\n        id: checkout-pr\n' +
        `      - name: ${preparation.name}\n        run: echo prepare\n` +
        '      - name: Install AWF binary\n' +
        '        env:\n' +
        '          GH_TOKEN: ${{ github.token }}\n' +
        '        run: bash "${RUNNER_TEMP}/gh-aw/actions/install_awf_binary.sh" v0.29.0 --rootless\n' +
        `      - name: Execute ${engine} CLI\n        run: awf ${flags} -- echo smoke\n`;
      const first = applyGeneralWorkflowPatches(input, workflowPath).content;
      expect(first).toContain(imageArgs);
      expect(first.indexOf('Preserve smoke image preparation helper'))
        .toBeLessThan(first.indexOf('Checkout PR branch'));
      expect(first).not.toContain('--build-local');
      expect(applyGeneralWorkflowPatches(first, workflowPath).content).toBe(first);
      const other = applyGeneralWorkflowPatches(input, '/tmp/smoke-chroot.lock.yml').content;
      expect(other).toContain('--build-local');
      expect(other).not.toContain(imageArgs);
    },
  );

  it('preserves quoted YAML run steps with prepared image flags', () => {
    const command = `awf ${imageArgs} -- echo smoke\n`;
    const input = '      - name: Checkout PR branch\n        id: checkout-pr\n' +
      `      - name: ${preparation.name}\n        run: echo prepare\n` +
      '      - name: Install AWF binary\n' +
      '        run: bash "${RUNNER_TEMP}/gh-aw/actions/install_awf_binary.sh" v0.29.0\n' +
      `      - name: Require sandbox service connectivity\n        run: ${JSON.stringify(command)}\n`;
    const first = applyGeneralWorkflowPatches(input, workflowPath).content;
    const steps = yaml.load(first) as Step[];
    expect(steps.find(step => step.name === 'Require sandbox service connectivity')?.run).toBe(command);
    expect(applyGeneralWorkflowPatches(first, workflowPath).content).toBe(first);
  });
});
