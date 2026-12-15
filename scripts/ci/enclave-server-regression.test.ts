import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import Ajv2020 from 'ajv/dist/2020';
import { assertCloudHypervisorSelection } from '../../src/cloud-hypervisor/runtime-validation';
import { buildConfig } from '../../src/commands/build-config';
import { mapAwfFileConfigToCliOptions } from '../../src/config-mapper';
import { buildMinimalBuildConfigInput } from '../../src/test-helpers/build-config.test-utils';
import { normalizeEnclavesConfig } from '../../src/parsers/enclave-parser';
import { validateRunSandboxBackend } from '../../src/enclave/run-backend';

/* eslint-disable @typescript-eslint/no-require-imports */
const {
  SERVER_IMAGE, WRITABLE_PATH, TMPFS_LIMIT, FORWARDED_HOST, FORWARDED_FOR, FORWARDED_HEADER,
  configuration, validateServerContainer, validateHttpProbe,
} = require('./run-enclave-server-regression');
const live = require('./cloud-hypervisor-enclave-live-smoke');
const collector = require('./collect-enclave-smoke-debug.cjs');
/* eslint-enable @typescript-eslint/no-require-imports */

const root = path.resolve(__dirname, '../..');
const source = 'a'.repeat(40);
const ajv = new Ajv2020({ allErrors: true });
ajv.addKeyword({ keyword: 'version' });
const validate = ajv.compile(JSON.parse(fs.readFileSync(path.join(root, 'docs/awf-config.schema.json'), 'utf8')));

interface Step {
  name: string;
  run?: string;
  if?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  name?: string;
  steps: Step[];
  needs?: string[];
  if?: string;
  permissions?: Record<string, string>;
}

const workflow = yaml.load(fs.readFileSync(path.join(root,
  '.github/workflows/daily-agent-runtime-regression.yml'), 'utf8')) as { jobs: Record<string, Job> };
const job = workflow.jobs['enclave-server-regression'];
const find = (name: string) => {
  const found = job.steps.find(step => step.name === name);
  if (!found) throw new Error(`Missing step: ${name}`);
  return found;
};

describe('daily server enclave regression workflow wiring', () => {
  it('runs server enclave regression from the shared pinned build with minimal permissions', () => {
    expect(job.name).toBe('server / enclave-docker');
    expect(job.needs).toEqual(['build']);
    expect(job.if).toBe("${{ !cancelled() && needs.build.result == 'success' }}");
    expect(job.permissions).toEqual({ contents: 'read' });
    expect(find('Checkout main').with?.ref).toBe('main');
    expect(find('Pin build source commit').run).toContain('git fetch --no-tags origin "$SOURCE_SHA"');
    expect(find('Pin build source commit').run).toContain('git checkout --detach FETCH_HEAD');
    expect(find('Download shared AWF build').with?.name).toBe('agent-runtime-awf-build');
    expect(find('Load the shared CLI and images').run).toContain('docker tag "awf-regression/$image:$SOURCE_SHA"');
    expect(find('Ensure static BusyBox for server enclave relay').run).toContain('busybox-static');
    const runs = job.steps.map(step => step.run ?? '').join('\n');
    expect(runs).not.toMatch(/docker (build|pull)|npm (ci|install|run build)/);
    const run = find('Run server enclave regression');
    expect(run.run).toContain('run-enclave-server-regression.js');
    expect(run.env).toEqual({
      RUNTIME: 'docker',
      SOURCE_SHA: '${{ needs.build.outputs.source_sha }}',
    });
    expect(workflow.jobs['report-failures'].needs).toContain('enclave-server-regression');
  });

  it('collects protected public diagnostics with short retention', () => {
    expect(find('Prepare protected public enclave diagnostics').run).toContain(
      'sudo install -m 0600 -o root -g root scripts/ci/collect-enclave-smoke-debug.cjs /var/lib/awf-enclave-smoke-export/collector.cjs',
    );
    expect(find('Collect protected public enclave diagnostics').if).toBe('always()');
    const upload = find('Upload enclave regression evidence');
    expect(upload.if).toBe('always()');
    expect(upload.with?.name).toBe('agent-enclave-server-docker');
    expect(upload.with?.['retention-days']).toBe(1);
    expect(String(upload.with?.path)).toContain('/upload/');
  });
});

describe('server enclave regression configuration and assertions', () => {
  it('produces a schema-valid server enclave config aligned with the docker backend', () => {
    const config = configuration('docker', source, '/private/work');
    expect(validate(config)).toBe(true);
    expect(validate.errors).toBeNull();
    const normalized = normalizeEnclavesConfig(config.enclaves)!;
    expect(validateRunSandboxBackend(config.container.containerRuntime, normalized)).toEqual([]);
    expect(config.enclaves[0].server).toMatchObject({
      image: SERVER_IMAGE,
      runtime: 'docker',
      port: 80,
      healthcheck: '/health',
      readiness_timeout: 30,
      writable_paths: [WRITABLE_PATH],
      receipts: true,
      limits: { tmpfs_limit: TMPFS_LIMIT },
    });
    expect(() => configuration('cloud-hypervisor', source, '/private/work')).toThrow();
    expect(() => configuration('docker', 'not-a-sha', '/private/work')).toThrow();
  });

  it('passes backend selection without opting the custom server image into public debug', () => {
    const file = configuration('docker', source, '/private/work');
    const input = buildMinimalBuildConfigInput();
    const config = buildConfig({
      ...input,
      options: { ...input.options, ...mapAwfFileConfigToCliOptions(file) },
    });
    expect(() => assertCloudHypervisorSelection(config)).not.toThrow();
    expect(() => assertCloudHypervisorSelection({ ...config, enclaveDebugPublic: true }))
      .toThrow(/Public enclave debug requires/);
  });

  it('accepts server-only MCP tool profiles and public diagnostic projections', () => {
    const listing = (names: string[]) => ({
      jsonrpc: '2.0', id: 2, result: { tools: names.map(name => ({ name })) },
    });
    expect(() => live.assertProfileTools(listing(['enclave_http_request']), 'server-only', 2)).not.toThrow();
    expect(() => live.assertProfileTools(listing(['enclave_run_agent']), 'server-only', 2)).toThrow(/configured executors/);

    const finalization = {
      schemaVersion: 1, backend: 'docker', agent: 'server', resultValidated: true,
      checks: {
        result: ['passed', 'none'],
        'awf-stop': ['passed', 'none'],
        'awf-exit': ['passed', 'none'],
        'audit-presence': ['not-required', 'none'],
        'audit-schema': ['not-required', 'none'],
        'audit-invocation': ['not-required', 'none'],
        'awf-cleanup': ['passed', 'none'],
        'gateway-cleanup': ['passed', 'none'],
        'stop-file-cleanup': ['passed', 'none'],
        'diagnostic-retention': ['passed', 'none'],
      },
      primaryFailure: null,
      secondaryFailures: [],
    };
    const projected = JSON.parse(collector.projectFinalization(finalization, 'docker').toString('utf8'));
    expect(projected).toMatchObject({ agent: 'server', backend: 'docker', resultValidated: true });
  });

  it('validates server container isolation invariants', () => {
    const valid = {
      HostConfig: {
        NetworkMode: 'none',
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        Tmpfs: {
          '/tmp': `rw,nosuid,nodev,noexec,size=${TMPFS_LIMIT}`,
          [WRITABLE_PATH]: `rw,nosuid,nodev,noexec,size=${TMPFS_LIMIT}`,
        },
      },
      NetworkSettings: { Ports: {} },
      Mounts: [{ Source: '/usr/bin/busybox', Destination: '/busybox', RW: false }],
    };
    expect(() => validateServerContainer(valid)).not.toThrow();
    expect(() => validateServerContainer({
      ...valid, HostConfig: { ...valid.HostConfig, NetworkMode: 'bridge' },
    })).toThrow();
    expect(() => validateServerContainer({
      ...valid, NetworkSettings: { Ports: { '80/tcp': [{ HostPort: '8080' }] } },
    })).toThrow();
    expect(() => validateServerContainer({
      ...valid, HostConfig: { ...valid.HostConfig, ReadonlyRootfs: false },
    })).toThrow();
    expect(() => validateServerContainer({
      ...valid, Mounts: [{ Source: '/usr/bin/busybox', Destination: '/busybox', RW: true }],
    })).toThrow();
    expect(() => validateServerContainer({
      ...valid, HostConfig: { ...valid.HostConfig, Tmpfs: { '/tmp': `rw,noexec,size=${TMPFS_LIMIT}` } },
    })).toThrow();
  });

  it('validates stateful HTTP probes, forwarded headers, receipts, and blocked header rejection', () => {
    const toolResult = (id: number, structuredContent: Record<string, unknown>, isError = false) => ({
      jsonrpc: '2.0',
      id,
      result: {
        ...(isError ? { isError: true } : {}),
        content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
        structuredContent,
      },
    });
    const binary = { status: 200, body: '/wCA', bodyEncoding: 'base64', receipt: { requestSha256: 'a'.repeat(64) } };
    const validResponses = {
      initialHealth: toolResult(3, { status: 200, body: '', receipt: { requestId: '1' } }),
      setUnhealthy: toolResult(4, { status: 200, body: '' }),
      statefulHealth: toolResult(5, { status: 503, body: '' }),
      forwardedHeaders: toolResult(6, {
        status: 200,
        body: `Host: ${FORWARDED_HOST}\nX-Forwarded-For: ${FORWARDED_FOR}\nForwarded: ${FORWARDED_HEADER}\n`,
      }),
      blockedHeader: toolResult(7, { status: 'error', reason: 'invalid_request' }, true),
      binary: toolResult(8, binary),
      repeated: toolResult(9, binary),
      raw: toolResult(10, { status: 307, headers: { location: '/health' } }),
      invalid: toolResult(11, { status: 'error', reason: 'invalid_request' }, true),
    };
    expect(() => validateHttpProbe(validResponses)).not.toThrow();
    for (const mismatch of [
      { binary: toolResult(8, { ...binary, body: 'AAAA' }) },
      { repeated: toolResult(9, { ...binary, receipt: { requestSha256: 'b'.repeat(64) } }) },
      { raw: toolResult(10, { status: 301, headers: { location: '/health' } }) },
      { raw: toolResult(10, { status: 307, headers: { location: '/' } }) },
      { raw: toolResult(10, { status: 503 }) },
      { invalid: toolResult(11, { status: 200 }) },
    ]) expect(() => validateHttpProbe({ ...validResponses, ...mismatch })).toThrow();
    expect(() => validateHttpProbe({
      ...validResponses,
      statefulHealth: toolResult(5, { status: 200, body: '' }),
    })).toThrow();
    expect(() => validateHttpProbe({
      ...validResponses,
      forwardedHeaders: toolResult(6, { status: 200, body: 'Host: localhost\n' }),
    })).toThrow();
    expect(() => validateHttpProbe({
      ...validResponses,
      blockedHeader: toolResult(7, { status: 200, body: '' }),
    })).toThrow();
  });
});
