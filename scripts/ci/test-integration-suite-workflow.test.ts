import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';

const root = path.resolve(__dirname, '../..');

interface Step {
  name: string;
  uses?: string;
  run?: string;
  shell?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, string | number | boolean>;
}

interface Workflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, {
    name: string;
    if: string;
    needs?: unknown;
    strategy?: {
      'fail-fast': boolean;
      matrix: { image: string[] };
    };
    'runs-on': string;
    'timeout-minutes': number;
    steps: Step[];
  }>;
}

const workflow = yaml.load(fs.readFileSync(
  path.join(root, '.github/workflows/test-integration-suite.yml'), 'utf8',
)) as Workflow;
const originalPatterns: Record<string, string> = {
  'test-domain': '(blocked-domains|dns-servers|empty-domains|wildcard-patterns|no-docker|skip-pull|sudo-secure-path|git-operations)',
  'test-network': '(host-tcp-services|ipv6|localhost-access|network-security|topology-compose)',
  'test-protocol-security': '(protocol-support|credential-hiding|one-shot-tokens|token-unset)',
  'test-container-ops': '(compose-environment|container-workdir|environment-variables|error-handling|exit-code-propagation|filesystem-allowwrite|log-commands)',
  'test-api-proxy': '(api-proxy|volume-mounts)',
};
const newChecks = {
  'test-domain-patterns': 'Domain Pattern Tests',
  'test-network-local': 'Local Network Tests',
  'test-token-protocol': 'Token & Protocol Tests',
  'test-container-environment': 'Container Environment Tests',
  'test-host-services': 'Host Service Tests',
};
const shardPairs: Record<string, string[]> = {
  'test-domain': ['test-domain-core', 'test-domain-patterns'],
  'test-network': ['test-network-core', 'test-network-local'],
  'test-protocol-security': ['test-protocol-security-core', 'test-token-protocol'],
  'test-container-ops': ['test-container-ops-core', 'test-container-environment'],
  'test-api-proxy': ['test-api-proxy-core', 'test-host-services'],
};
const testJobs = [
  ...Object.keys(originalPatterns).map(job => `${job}-core`), ...Object.keys(newChecks),
];
const images = ['squid', 'agent', 'api-proxy'];

// Per-file seconds from main run 47036559046's jest-timings-* artifacts.
const timings: Record<string, number> = {
  'api-proxy': 299.257, 'volume-mounts': 342.932,
  'api-proxy-observability': 190.879, 'api-proxy-rate-limit': 150.859,
  'host-tcp-services': 172.790, 'blocked-domains': 303.651,
  'sudo-secure-path': 50.033, 'dns-servers': 174.021,
  'wildcard-patterns': 215.023, 'git-operations': 156.448,
  'no-docker': 77.918, 'skip-pull': 21.399,
  'credential-hiding': 435.206, 'one-shot-tokens': 271.955,
  'token-unset': 90.837, 'protocol-support': 218.714,
  'gitlab-credential-hiding': 2.376, 'network-security': 387.106,
  ipv6: 263.346, 'localhost-access': 194.815, 'empty-domains': 146.090,
  'environment-variables': 285.535, 'log-commands': 54.550,
  'error-handling': 218.693, 'exit-code-propagation': 296.281,
  'filesystem-allowwrite': 76.605, 'container-workdir': 118.014,
  'topology-compose': 23.434, 'compose-environment': 1.523,
};

function step(job: string, name: string): Step {
  const found = workflow.jobs[job].steps.find(entry => entry.name === name);
  if (!found) throw new Error(`Missing ${job} step: ${name}`);
  return found;
}

describe('integration suite workflow', () => {
  it('preserves triggers, read-only permissions, parallel test jobs, and check names', () => {
    expect(workflow.on).toEqual({
      push: { branches: ['main'] },
      pull_request: { branches: ['main'], types: ['labeled'] },
      workflow_dispatch: null,
    });
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(Object.keys(workflow.jobs)).toEqual([
      'build-image', 'build-images', ...Object.keys(originalPatterns), ...testJobs,
    ]);
    expect(Object.keys(originalPatterns).map(job => workflow.jobs[job].name)).toEqual([
      'Domain Tests', 'Network Tests', 'Protocol & Security Tests',
      'Container & Ops Tests', 'API Proxy Tests',
    ]);
    for (const [id, name] of Object.entries(newChecks)) {
      expect(workflow.jobs[id].name).toBe(name);
    }
    expect(new Set(Object.values(workflow.jobs).map(job => job.name)).size)
      .toBe(Object.keys(workflow.jobs).length);
    expect(workflow.jobs['build-images'].name).toBe('Build integration images');
    expect(workflow.jobs['build-images'].needs).toBe('build-image');
    expect(workflow.jobs['build-image'].needs).toBeUndefined();
    expect(workflow.jobs['build-image'].name).toBe('Build ${{ matrix.image }} integration image');
    expect(workflow.jobs['build-image'].strategy).toEqual({
      'fail-fast': false, matrix: { image: images },
    });
    for (const [id, job] of Object.entries(workflow.jobs)) {
      if (id !== 'build-image') {
        expect(job.if).toBe(
          "always() && (github.event_name != 'pull_request' || github.event.label.name == 'ready-for-aw')",
        );
        if (id === 'build-images') {
          expect(job.steps[0].name).toBe('Fail if any integration image was not built');
          expect(job.steps[0].env?.BUILD_RESULT).toBe('${{ needs.build-image.result }}');
        } else if (shardPairs[id]) {
          expect(job.needs).toEqual(shardPairs[id]);
          expect(job.steps).toEqual(workflow.jobs['test-domain'].steps);
          expect(job.steps).toHaveLength(1);
          expect(job.steps[0].env?.SHARD_RESULTS).toBe("${{ join(needs.*.result, ',') }}");
        } else {
          expect(job.needs).toBe('build-images');
          const failure = step(id, 'Fail if integration images were not built');
          expect(failure.if).toBe("always() && needs.build-images.result != 'success'");
          expect(failure.run).toContain('exit 1');
          expect(job.steps.indexOf(failure)).toBe(0);
        }
      } else {
        expect(job.if).toBe("github.event_name != 'pull_request' || github.event.label.name == 'ready-for-aw'");
      }
      expect(job['runs-on']).toBe('ubuntu-latest');
      expect(job['timeout-minutes']).toBe(45);
    }
  });

  it.each([
    ['success', 0], ['failure', 1], ['cancelled', 1], ['skipped', 1], ['', 1],
  ])('keeps the shared image gate fail-closed for matrix result %s', (result, status) => {
    const gate = step('build-images', 'Fail if any integration image was not built');
    const execution = spawnSync('bash', ['-e', '-o', 'pipefail'], {
      input: gate.run, encoding: 'utf8',
      env: { ...process.env, BUILD_RESULT: String(result) },
    });
    expect(execution.status).toBe(status);
  });

  it.each([
    ['success,success', 0],
    ['failure,success', 1],
    ['success,failure', 1],
    ['cancelled,success', 1],
    ['success,skipped', 1],
    ['skipped,skipped', 1],
    ['', 1],
  ])('keeps existing required checks fail-closed for shard results %s', (results, status) => {
    const gate = step('test-domain', 'Verify both integration shards succeeded');
    const result = spawnSync('bash', ['-e', '-o', 'pipefail'], {
      input: gate.run, encoding: 'utf8',
      env: { ...process.env, SHARD_RESULTS: String(results) },
    });
    expect(result.status).toBe(status);
    expect(Object.values(shardPairs).flat().sort()).toEqual([...testJobs].sort());
  });

  it('configures authenticated Buildx per image and only exports cache on main pushes', () => {
    const job = 'build-image';
    const steps = workflow.jobs[job].steps;
    const setup = step(job, 'Set up Docker Buildx');
    expect(setup.uses).toBe('docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069');
    const runtime = step(job, 'Expose GitHub Actions cache runtime for Buildx CLI');
    expect(runtime.uses).toBe('actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3');
    expect(runtime.with?.script).toContain("['ACTIONS_RUNTIME_TOKEN', 'ACTIONS_RESULTS_URL']");
    expect(runtime.with?.script).toContain('core.setSecret(value)');
    expect(runtime.with?.script).toContain('core.exportVariable(name, value)');
    const build = step(job, 'Build local containers');
    expect(build.env?.BUILD_IMAGE).toBe('${{ matrix.image }}');
    expect(steps.indexOf(setup)).toBeLessThan(steps.indexOf(runtime));
    expect(steps.indexOf(runtime)).toBeLessThan(steps.indexOf(build));
    expect(build.env?.EXPORT_BUILD_CACHE).toBe(
      "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
    );
    expect(Object.values(workflow.jobs).flatMap(entry => entry.steps)
      .filter(entry => entry.run?.includes('docker buildx build'))).toEqual([build]);
  });

  it('collects uniquely named image artifacts before publishing the shared archive', () => {
    const buildSteps = workflow.jobs['build-image'].steps;
    const save = step('build-image', 'Save integration image');
    const upload = step('build-image', 'Upload integration image');
    expect(buildSteps.indexOf(step('build-image', 'Build local containers')))
      .toBeLessThan(buildSteps.indexOf(save));
    expect(buildSteps.indexOf(save)).toBeLessThan(buildSteps.indexOf(upload));
    expect(save.env?.BUILD_IMAGE).toBe('${{ matrix.image }}');
    expect(save.run).toContain('docker save "ghcr.io/github/gh-aw-firewall/${BUILD_IMAGE}:latest"');
    expect(save.run).toContain('gzip -1 > "$RUNNER_TEMP/integration-image/${BUILD_IMAGE}.tar.gz"');
    expect(save.run).toContain('test -s "$RUNNER_TEMP/integration-image/${BUILD_IMAGE}.tar.gz"');
    expect(upload.uses).toBe('actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9');
    expect(upload.with).toEqual({
      name: 'integration-image-${{ matrix.image }}',
      path: '${{ runner.temp }}/integration-image/${{ matrix.image }}.tar.gz',
      'compression-level': 0, 'retention-days': 1, 'if-no-files-found': 'error',
    });
    const steps = workflow.jobs['build-images'].steps;
    const download = step('build-images', 'Download individual integration images');
    const load = step('build-images', 'Load individual integration images');
    expect(download.uses).toBe('actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333');
    expect(download.with).toEqual({
      pattern: 'integration-image-*', 'merge-multiple': true,
      path: '${{ runner.temp }}/integration-image',
    });
    expect(steps.indexOf(download)).toBeLessThan(steps.indexOf(load));
    expect(load.run).toContain('for image in squid agent api-proxy; do');
    expect(load.run).toContain('test -s "$RUNNER_TEMP/integration-image/${image}.tar.gz"');
    expect(load.run).toContain('gunzip -c "$RUNNER_TEMP/integration-image/${image}.tar.gz" | docker load');
    expect(load.run).toContain(
      'docker image inspect ghcr.io/github/gh-aw-firewall/squid:latest ' +
      'ghcr.io/github/gh-aw-firewall/agent:latest ghcr.io/github/gh-aw-firewall/api-proxy:latest',
    );
  });

  it('saves all shared source-built tags in a single short-lived, already-compressed artifact', () => {
    const steps = workflow.jobs['build-images'].steps;
    const save = step('build-images', 'Save integration images');
    const upload = step('build-images', 'Upload integration images');
    expect(steps.indexOf(step('build-images', 'Load individual integration images'))).toBeLessThan(steps.indexOf(save));
    expect(steps.indexOf(save)).toBeLessThan(steps.indexOf(upload));
    expect(save.run).toContain(
      'docker save ghcr.io/github/gh-aw-firewall/squid:latest \\\n' +
      '  ghcr.io/github/gh-aw-firewall/agent:latest \\\n' +
      '  ghcr.io/github/gh-aw-firewall/api-proxy:latest',
    );
    expect(save.shell).toBe('bash');
    expect(save.run).toContain('gzip -1');
    expect(save.run).toContain('test -s "$RUNNER_TEMP/integration-images/images.tar.gz"');
    expect(save.run).toContain('Compressed bytes:');
    expect(upload.uses).toBe('actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9');
    expect(upload.with).toEqual({
      name: 'integration-images',
      path: '${{ runner.temp }}/integration-images/images.tar.gz',
      'compression-level': 0,
      'retention-days': 1,
      'if-no-files-found': 'error',
    });
  });

  it.each(testJobs)('%s loads shared images and retains cleanup, logs, and timings', job => {
    const steps = workflow.jobs[job].steps;
    expect(steps.some(entry => entry.name === 'Set up Docker Buildx')).toBe(false);
    expect(steps.some(entry => entry.name === 'Expose GitHub Actions cache runtime for Buildx CLI')).toBe(false);
    const download = step(job, 'Download integration images');
    const load = step(job, 'Load integration images');
    expect(download.uses).toBe('actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333');
    expect(download.with).toEqual({
      name: 'integration-images', path: '${{ runner.temp }}/integration-images',
    });
    expect(steps.indexOf(download)).toBeLessThan(steps.indexOf(load));
    expect(load.shell).toBe('bash');
    expect(load.run).toContain('gunzip -c "$RUNNER_TEMP/integration-images/images.tar.gz" | docker load');
    expect(load.run).toContain(
      'docker image inspect ghcr.io/github/gh-aw-firewall/squid:latest ' +
      'ghcr.io/github/gh-aw-firewall/agent:latest ghcr.io/github/gh-aw-firewall/api-proxy:latest',
    );
    expect(load.run).toContain('docker images');
    expect(steps.indexOf(load)).toBeLessThan(steps.indexOf(step(job, 'Pre-test cleanup')));
    const test = steps.find(entry => entry.run?.includes('--testPathPatterns'))!;
    const timings = step(job, 'Upload Jest timings');
    const summary = step(job, 'Summarize Jest timings');
    const suite = job.replace(/^test-/, '').replace(/-core$/, '');
    const output = `/tmp/awf-jest-${suite}.json`;
    expect(test.run).toContain(`--json --outputFile=${output}`);
    expect(test.env?.JEST_TIMEOUT).toBe(180000);
    expect(timings.if).toBe('always()');
    expect(timings.uses).toBe('actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9');
    expect(timings.with).toEqual({
      name: `jest-timings-${suite}`, path: output, 'retention-days': 7,
    });
    expect(summary.if).toBe('always()');
    expect(summary.env?.JEST_RESULTS).toBe(output);
    expect(steps.indexOf(test)).toBeLessThan(steps.indexOf(timings));
    expect(steps.indexOf(timings)).toBeLessThan(steps.indexOf(summary));
    expect(steps.indexOf(summary)).toBeLessThan(steps.indexOf(step(job, 'Post-test cleanup')));
    expect(step(job, 'Post-test cleanup').if).toBe('always()');
    expect(step(job, 'Collect logs on failure').if).toBe('failure()');
    expect(step(job, 'Collect logs on failure').run).toContain('docker logs awf-squid');
    expect(step(job, 'Collect logs on failure').run).toContain('docker logs awf-agent');
  });

  it('builds the project only through the integration test command in each test job', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.scripts['test:integration']).toMatch(/^npm run build && jest\b/);
    for (const job of testJobs) {
      const steps = workflow.jobs[job].steps;
      const test = steps.find(entry => entry.run?.includes('--testPathPatterns'))!;
      expect(step(job, 'Install dependencies').run).toBe('npm ci');
      expect(steps.indexOf(step(job, 'Install dependencies'))).toBeLessThan(steps.indexOf(test));
      expect(test.run).toContain('npm run test:integration --');
      expect(steps.some(entry => entry.name === 'Build project' || entry.run?.includes('npm run build'))).toBe(false);
    }
    const cleanup = fs.readFileSync(path.join(root, 'scripts/ci/cleanup.sh'), 'utf8');
    expect(cleanup).not.toContain('dist/');
  });

  it('keeps every previously selected test file in exactly one job', () => {
    const files = fs.readdirSync(path.join(root, 'tests/integration'))
      .filter(file => file.endsWith('.test.ts'));
    const original = files.filter(file =>
      Object.values(originalPatterns).some(pattern => new RegExp(pattern).test(file)));
    const selected: string[] = [];
    for (const job of testJobs) {
      const run = workflow.jobs[job].steps.find(entry => entry.run?.includes('--testPathPatterns'))?.run;
      const pattern = run?.match(/--testPathPatterns="([^"]+)"/)?.[1];
      expect(pattern).toBeDefined();
      selected.push(...files.filter(file => new RegExp(pattern!).test(file)));
    }
    expect(selected.sort()).toEqual(original.sort());
    expect(new Set(selected).size).toBe(selected.length);
  });

  it('balances all selected files by measured timings while keeping each runner serial', () => {
    const files = fs.readdirSync(path.join(root, 'tests/integration'))
      .filter(file => file.endsWith('.test.ts'));
    const measured = Object.keys(timings).map(file => `${file}.test.ts`);
    const original = files.filter(file =>
      Object.values(originalPatterns).some(pattern => new RegExp(pattern).test(file)));
    expect(measured.sort()).toEqual(original.sort());
    for (const job of testJobs) {
      const run = workflow.jobs[job].steps.find(entry => entry.run?.includes('--testPathPatterns'))!.run!;
      const pattern = run.match(/--testPathPatterns="([^"]+)"/)![1];
      const selected = files.filter(file => new RegExp(pattern).test(file));
      expect(selected.length).toBeGreaterThan(0);
      const seconds = selected.reduce((total, file) =>
        total + timings[file.replace(/\.test\.ts$/, '')], 0);
      expect(seconds).toBeLessThan(650);
    }
    const config = fs.readFileSync(path.join(root, 'tests/setup/jest.integration.config.js'), 'utf8');
    expect(config).toMatch(/^\s*maxWorkers:\s*1,/m);
  });

  it('preserves the explicit privileged private socket check even after a suite failure', () => {
    const check = step('test-protocol-security-core', 'Run privileged private host socket isolation tests');
    expect(check.if).toBe('success() || failure()');
    expect(check.run).toContain('sudo env AWF_REQUIRE_PRIVATE_SOCKET_LIVE=1');
    expect(check.run).toContain('--runInBand');
    expect(check.run).toContain('--runTestsByPath "$PWD/tests/integration/private-host-sockets.test.ts"');
    expect(testJobs.flatMap(job => workflow.jobs[job].steps)
      .filter(entry => entry.run?.includes('private-host-sockets.test.ts'))).toEqual([check]);
  });

  it.each(['valid', 'missing', 'corrupt', 'invalid', 'empty'])('summarizes %s Jest reports without changing test outcomes', report => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-workflow-'));
    try {
      const input = path.join(dir, 'jest.json');
      const summary = path.join(dir, 'summary');
      if (report !== 'missing') {
        fs.writeFileSync(input, report === 'corrupt' ? '{' : JSON.stringify({
          numTotalTests: 3,
          testResults: report === 'invalid' ? null : report === 'empty' ? [] : [
            { name: '/workspace/tests/integration/fast.test.ts', startTime: 1000, endTime: 1250 },
            { name: '/workspace/tests/integration/slow.test.ts', startTime: 2000, endTime: 4345 },
            { name: '/workspace/tests/integration/unsafe|<>&\n`.test.ts', startTime: 5000, endTime: 5000 },
          ],
        }));
      }
      fs.writeFileSync(summary, 'Existing summary\n');
      const scripts = testJobs.map(job => step(job, 'Summarize Jest timings').run);
      expect(new Set(scripts).size).toBe(1);
      const result = spawnSync('bash', ['-e', '-o', 'pipefail'], {
        encoding: 'utf8',
        env: { ...process.env, JEST_RESULTS: input, GITHUB_STEP_SUMMARY: summary },
        input: scripts[0],
      });
      expect(result.status).toBe(0);
      const output = fs.readFileSync(summary, 'utf8');
      expect(output).toContain('Existing summary\n## Per-file Jest timings');
      if (report === 'valid') {
        expect(output).toContain('- Total tests: 3');
        expect(output).toContain('| slow.test.ts | 2.345 |');
        expect(output).toContain('| fast.test.ts | 0.250 |');
        expect(output).toContain('| unsafe______.test.ts | 0.000 |');
        expect(output.indexOf('slow.test.ts')).toBeLessThan(output.indexOf('fast.test.ts'));
        expect(output).not.toContain('/workspace');
      } else if (report === 'empty') {
        expect(output).toContain('- Total tests: 3');
        expect(output).not.toContain('unavailable');
      } else {
        expect(output).toContain('Timing results unavailable');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses the same image loading script in all test jobs', () => {
    const scripts = testJobs.map(job => step(job, 'Load integration images').run);
    expect(new Set(scripts).size).toBe(1);
  });

  it('uses the shared source-built images instead of rebuilding selected suites', () => {
    for (const file of [
      'one-shot-tokens.test.ts',
      'token-unset.test.ts',
      'api-proxy.test.ts',
      'api-proxy-observability.test.ts',
      'api-proxy-rate-limit.test.ts',
    ]) {
      const source = fs.readFileSync(path.join(root, 'tests/integration', file), 'utf8');
      expect(source).not.toContain('buildLocal: true');
    }
  });

  it('keeps every inline shell script syntactically valid', () => {
    for (const job of Object.values(workflow.jobs)) {
      for (const entry of job.steps.filter(entry => entry.run)) {
        const result = spawnSync('bash', ['-n'], { input: entry.run, encoding: 'utf8' });
        expect({ step: entry.name, status: result.status, stderr: result.stderr })
          .toEqual({ step: entry.name, status: 0, stderr: '' });
      }
    }
  });

  it.each(images.flatMap(image => [
    { image, exportCache: 'false', failures: 0, expectedBuilds: 1, status: 0 },
    { image, exportCache: 'true', failures: 0, expectedBuilds: 1, status: 0 },
    { image, exportCache: 'false', failures: 2, expectedBuilds: 3, status: 0 },
    { image, exportCache: 'false', failures: 3, expectedBuilds: 3, status: 1 },
  ]))('builds images with bounded retries, pipeline failure propagation, and cache summaries: %j', scenario => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-workflow-'));
    const calls = path.join(dir, 'calls');
    try {
      const result = spawnSync('bash', ['-e', '-o', 'pipefail'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          BUILD_IMAGE: scenario.image,
          EXPORT_BUILD_CACHE: scenario.exportCache,
          BUILD_CALLS: calls,
          FAIL_BUILDS: String(scenario.failures),
          RUNNER_TEMP: dir,
          GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
        },
        input: `
          docker() {
            printf '%s\\n' "$*" >> "$BUILD_CALLS"
            calls=$(grep -c '^buildx build' "$BUILD_CALLS")
            if [ "$EXPORT_BUILD_CACHE" = true ]; then
              printf '#1 importing cache manifest\\n#2 CACHED\\n#3 exporting cache\\n' >&2
            fi
            [ "$calls" -gt "$FAIL_BUILDS" ]
          }
          sleep() { printf 'sleep %s\\n' "$*" >> "$BUILD_CALLS"; }
          ${step('build-image', 'Build local containers').run}
        `,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(scenario.status);
      const lines = fs.readFileSync(calls, 'utf8').trim().split('\n');
      const builds = lines.filter(line => line.startsWith('buildx build'));
      expect(builds).toHaveLength(scenario.expectedBuilds);
      for (const build of builds) {
        const image = scenario.image;
        expect(build).toContain('--load');
        expect(build).toContain('--progress=plain');
        expect(build).toContain(`--cache-from type=gha,version=2,scope=it-${image}`);
        expect(build).toContain(`-t ghcr.io/github/gh-aw-firewall/${image}:latest containers/${image}/`);
        if (scenario.exportCache === 'true') {
          const mode = image === 'api-proxy' ? 'min' : 'max';
          expect(build).toContain(`--cache-to type=gha,version=2,scope=it-${image},mode=${mode},ignore-error=true`);
        } else {
          expect(build).not.toContain('--cache-to');
        }
      }
      expect(lines.filter(line => line.startsWith('sleep'))).toEqual(
        scenario.failures === 0 ? [] : ['sleep 10', 'sleep 20'],
      );
      const summary = fs.readFileSync(path.join(dir, 'summary'), 'utf8');
      const count = scenario.exportCache === 'true' ? 1 : 0;
      expect(summary).toContain(`Cached steps: ${count}`);
      expect(summary).toContain(`Cache imports: ${count}`);
      expect(summary).toContain(`Cache exports: ${count}`);
      expect(summary).toContain(`exit status: ${scenario.status}`);
      expect(summary.match(/### /g)).toHaveLength(scenario.expectedBuilds);
      expect(step('build-image', 'Build local containers').shell).toBe('bash');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { log: '#3 exporting cache\\n#3 DONE 1.0s', warning: false },
    { log: '#3 preparing build cache for export\\n#3 writing layer sha256:abc 12.34MB done\\n#3 DONE 1.0s', warning: false },
    { log: '#3 ERROR: failed to export cache: timeout', warning: true },
    { log: '#3 preparing build cache for export\\n#3 ERROR: maximum timeout reached', warning: true },
    { log: '#3 preparing build cache for export\\n#3 2.5s error writing layer: no space left on device', warning: true },
    { log: '#3 exporting to GitHub Actions Cache\\n#3 ERROR: permission denied', warning: true },
    { log: 'ERROR: failed to solve: cache export failed', warning: true },
    { log: '#3 error writing layer: timeout', warning: true },
    { log: '#1 importing cache manifest\\n#1 ERROR: cache not found', warning: false },
    { log: '#2 WARNING: compiler warning', warning: false },
    {
      log: '#13 [squid-builder 6/6] RUN CFLAGS="-Werror=format-security" ./configure --localstatedir=/var/cache && make\\n' +
        '#13 1.0 checking for dlerror... (cached) yes\\n' +
        '#13 525.2 libtool --mode=link g++ -Werror=format-security -export-dynamic -o squid CacheDigest.o\\n' +
        '#22 exporting to GitHub Actions Cache\\n#22 preparing build cache for export\\n' +
        '#22 sending cache export 23.5s done\\n#22 DONE 35.1s',
      warning: false,
    },
    {
      log: '#11 [stage-4 5/19] RUN echo "ERROR: expected npm" && export cache_dir=/tmp\\n' +
        '#11 DONE 1.0s',
      warning: false,
    },
    { log: '#3 exporting cache\\n#3 error: failed to upload', warning: true },
    {
      log: Array.from({ length: 105 }, (_, index) => `#3 writing layer layer-${index} 12.34MB done`).join('\\n'),
      warning: false,
    },
  ])('surfaces ignored cache export errors without failing a successful image build: %j', scenario => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-workflow-'));
    try {
      const result = spawnSync('bash', ['-e', '-o', 'pipefail'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          BUILD_IMAGE: 'agent',
          EXPORT_BUILD_CACHE: 'true',
          CACHE_LOG: scenario.log,
          RUNNER_TEMP: dir,
          GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
        },
        input: `
          docker() { printf '%b\\n' "$CACHE_LOG"; }
          ${step('build-image', 'Build local containers').run}
        `,
      });
      expect(result.status).toBe(0);
      expect(result.stdout.includes('::warning::')).toBe(scenario.warning);
      const summary = fs.readFileSync(path.join(dir, 'summary'), 'utf8');
      expect(summary).toContain('Cache scope: it-agent; mode: max');
      if (scenario.log.includes('12.34MB')) expect(summary).toContain('12.34MB');
      if (scenario.log.includes('layer-104')) {
        expect(summary.match(/writing layer/g)).toHaveLength(100);
        expect(summary).toContain('layer-99 ');
        expect(summary).not.toContain('layer-100 ');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { saveStatus: 0, loadStatus: 0, inspectStatus: 0 },
    { saveStatus: 1, loadStatus: 0, inspectStatus: 0 },
    { saveStatus: 0, loadStatus: 1, inspectStatus: 0 },
    { saveStatus: 0, loadStatus: 0, inspectStatus: 1 },
  ].flatMap(scenario =>
    ['individual', 'shared'].map(stage => ({ ...scenario, stage })),
  ))('collects image archives into the shared artifact and fails closed on Docker errors: %j', scenario => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-workflow-'));
    try {
      const run = (script: string, inspectStatus = 0, image = '', injectErrors = true) => spawnSync('bash', ['-e', '-o', 'pipefail'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          BUILD_IMAGE: image,
          RUNNER_TEMP: dir,
          GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
          SAVE_STATUS: String(injectErrors ? scenario.saveStatus : 0),
          LOAD_STATUS: String(injectErrors ? scenario.loadStatus : 0),
          INSPECT_STATUS: String(injectErrors ? inspectStatus : 0),
        },
        input: `
          docker() {
            case "$1" in
              save) printf 'image archive fixture'; return "$SAVE_STATUS" ;;
              load) cat > "$RUNNER_TEMP/loaded"; return "$LOAD_STATUS" ;;
              image) return "$INSPECT_STATUS" ;;
              images) return 0 ;;
              *) return 1 ;;
            esac
          }
          ${script}
        `,
      });
      const individual = scenario.stage === 'individual';
      for (const image of images) {
        const saveImage = run(step('build-image', 'Save integration image').run!, 0, image, individual);
        expect(saveImage.status).toBe(individual ? scenario.saveStatus : 0);
        if (saveImage.status !== 0) return;
        expect(fs.statSync(path.join(dir, `integration-image/${image}.tar.gz`)).size).toBeGreaterThan(0);
      }
      const collect = run(step('build-images', 'Load individual integration images').run!, scenario.inspectStatus, '', individual);
      expect(collect.status).toBe(individual ? scenario.loadStatus || scenario.inspectStatus : 0);
      if (collect.status !== 0) return;
      const save = run(step('build-images', 'Save integration images').run!);
      expect(save.status).toBe(scenario.saveStatus);
      if (save.status !== 0) return;
      expect(fs.statSync(path.join(dir, 'integration-images/images.tar.gz')).size).toBeGreaterThan(0);
      expect(fs.readFileSync(path.join(dir, 'summary'), 'utf8')).toContain('Compressed bytes:');
      const load = run(step('test-domain-core', 'Load integration images').run!, scenario.inspectStatus);
      expect(load.status).toBe(scenario.loadStatus || scenario.inspectStatus);
      expect(fs.readFileSync(path.join(dir, 'loaded'), 'utf8')).toBe('image archive fixture');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ...['missing', 'empty', 'corrupt'].map(archive => ({
      job: 'test-domain-core', archive, directory: 'integration-images', filename: 'images.tar.gz',
    })),
    ...images.flatMap(image => ['missing', 'empty', 'corrupt'].map(archive => ({
      job: 'build-images', archive, directory: 'integration-image', filename: `${image}.tar.gz`,
    }))),
  ])('rejects invalid shared or individual image archives: %j', ({ job, archive, directory, filename }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-workflow-'));
    try {
      fs.mkdirSync(path.join(dir, directory));
      if (job === 'build-images') {
        const gzip = spawnSync('gzip', ['-c'], { input: 'image archive fixture' });
        expect(gzip.status).toBe(0);
        for (const image of images) {
          if (`${image}.tar.gz` !== filename) {
            fs.writeFileSync(path.join(dir, directory, `${image}.tar.gz`), gzip.stdout);
          }
        }
      }
      if (archive !== 'missing') {
        fs.writeFileSync(path.join(dir, directory, filename), archive === 'empty' ? '' : 'not gzip');
      }
      const result = spawnSync('bash', ['-e', '-o', 'pipefail'], {
        encoding: 'utf8',
        env: { ...process.env, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: path.join(dir, 'summary') },
        input: `
          docker() {
            if [ "$1" = load ]; then cat > /dev/null; else touch "$RUNNER_TEMP/inspected"; fi
          }
          ${step(job, job === 'build-images' ? 'Load individual integration images' : 'Load integration images').run}
        `,
      });
      expect(result.status).not.toBe(0);
      expect(fs.existsSync(path.join(dir, 'inspected'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
