import { promises as fsPromises } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { WrapperConfig } from '../types';
import * as enclaveLifecycle from '../enclave/cloud-hypervisor-lifecycle';
import * as runtimeValidation from './runtime-validation';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import { runCloudHypervisorPreflight } from './preflight';
import {
  cloudHypervisorRuntimeTestHelpers,
  createCloudHypervisorRuntimeBackend,
} from '../cloud-hypervisor-runtime-backend';
import {
  createCloudHypervisorRuntimeBackend as createCloudHypervisorRuntimeBackendFromModule,
} from './runtime-backend';
import {
  createCloudHypervisorInfrastructureSnapshot as infrastructure,
} from './test-fixtures.test-utils';
import { config, createBackend, harness, preflightResult, useHostEligibilityMock } from './runtime-backend.test-utils';

describe('Cloud Hypervisor runtime backend', () => {
  const getEligibilitySpy = useHostEligibilityMock();

  describe('gated internal enclave facade composition', () => {
    let ready: jest.SpyInstance;
    let admissions: jest.SpyInstance;
    let drain: jest.SpyInstance;
    let compatibility: jest.SpyInstance;

    beforeEach(() => {
      // Only this unit boundary bypasses compatibility; production gates are
      // asserted independently in unified-lifecycle and workflow tests.
      compatibility = jest.spyOn(runtimeValidation, 'assertCloudHypervisorRuntimeCompatibility')
        .mockImplementation(() => undefined);
      ready = jest.spyOn(enclaveLifecycle, 'assertCloudHypervisorEnclaveLifecycleReady')
        .mockResolvedValue(undefined);
      admissions = jest.spyOn(enclaveLifecycle, 'closeCloudHypervisorEnclaveAdmissions')
        .mockImplementation(() => undefined);
      drain = jest.spyOn(enclaveLifecycle, 'stopCloudHypervisorEnclaveLifecycle')
        .mockResolvedValue(undefined);
    });

    afterEach(() => {
      ready.mockRestore();
      admissions.mockRestore();
      drain.mockRestore();
      compatibility.mockRestore();
    });

    function unifiedConfig(): WrapperConfig {
      return config({
        enclaves: normalizeEnclavesConfig([{
          script: {}, runtime: 'cloud-hypervisor',
          repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
        }]),
      });
    }

    async function startUnified() {
      const result = harness();
      result.deps.startInfrastructure = jest.fn(async (_work, _domains, _logs, _pull, _network, hook) => {
        await hook?.();
      });
      const backend = createBackend(unifiedConfig(), result.deps);
      await backend.start('/tmp/awf', ['github.com'], undefined, true, undefined, async () => undefined);
      return { ...result, backend };
    }

    it('rechecks enclave liveness before executing the primary command', async () => {
      const { backend, manager } = await startUnified();
      ready.mockRejectedValueOnce(new Error('host executor drained'));
      await expect(backend.exec('/tmp/awf', ['github.com'])).rejects.toThrow('host executor drained');
      expect(manager.execute).toHaveBeenCalledTimes(2); // network and connectivity only
      await backend.stop();
    });

    it.each(['stop', 'preserve'] as const)(
      'closes admissions and drains invocation VMs once during concurrent %s', async (operation) => {
        const { backend, manager } = await startUnified();
        await Promise.all([backend[operation](), backend[operation]()]);
        expect(admissions).toHaveBeenCalled();
        expect(manager.stop).toHaveBeenCalledTimes(1);
        expect(drain).toHaveBeenCalledTimes(1);
        expect(admissions.mock.invocationCallOrder[0])
          .toBeLessThan(manager.stop.mock.invocationCallOrder[0]);
        expect(manager.stop.mock.invocationCallOrder[0])
          .toBeLessThan(drain.mock.invocationCallOrder[0]);
        await expect(backend.exec('/tmp/awf', ['github.com'])).rejects.toThrow(/not ready/);
      },
    );

    it('still drains enclave VMs if primary termination fails', async () => {
      const { backend, manager } = await startUnified();
      manager.stop.mockRejectedValueOnce(new Error('primary cleanup uncertain'));
      await expect(backend.stop()).rejects.toThrow('primary cleanup uncertain');
      expect(drain).toHaveBeenCalledTimes(1);
    });

    it('propagates invocation cleanup failure instead of declaring the runtime stopped', async () => {
      const { backend } = await startUnified();
      drain.mockRejectedValueOnce(new Error('invocation cleanup uncertain'));
      await expect(backend.stop()).rejects.toThrow('invocation cleanup uncertain');
    });
  });

  describe('startup and preflight', () => {
    it('publishes primary preflight phase/profile through the real runtime caller', async () => {
      const { deps } = harness({
        preflight: (options, overrides) => runCloudHypervisorPreflight({
          ...options, kernelPath: undefined,
        }, { ...overrides, uid: 1000 }),
      });
      await expect(createBackend(config(), deps).preflight()).rejects.toThrow('requires guest kernel');
      expect(deps.logger.debug).toHaveBeenCalledWith('[cloud-hypervisor] host preflight',
        expect.objectContaining({ schemaVersion: 2, phase: 'preflight', profile: 'primary' }));
      expect(deps.logger.warn).toHaveBeenCalledWith('[cloud-hypervisor] host preflight failed',
        expect.objectContaining({ checks: expect.arrayContaining([
          expect.objectContaining({ id: 'artifact-configuration', result: 'failed' }),
        ]) }));
    });

    it('constructs default backend dependencies and manager policy', async () => {
      const startInfrastructure = jest.fn();
      const defaults = cloudHypervisorRuntimeTestHelpers.defaultDependencies(startInfrastructure);
      const previousWorkspace = process.env.GITHUB_WORKSPACE;
      process.env.GITHUB_WORKSPACE = process.cwd();
      try {
        await expect(defaults.resolveExports('workspace-only')).resolves.toEqual(expect.arrayContaining([
          expect.objectContaining({ tag: 'workspace', target: '/workspace', mode: 'rw' }),
        ]));
        expect(defaults.identity()).toEqual({
          uid: expect.any(Number),
          gid: expect.any(Number),
        });
        expect(defaults.createManager(
          {
            ...config().cloudHypervisor!,
            sha256: preflightResult.artifactDigests,
          },
          '/tmp/awf',
          infrastructure(),
          [{ tag: 'workspace', source: '/workspace', target: '/workspace', mode: 'rw' }],
          { uid: 1000, gid: 1000 },
          undefined,
          preflightResult,
        )).toBeDefined();
        expect(createCloudHypervisorRuntimeBackend(config(), startInfrastructure))
          .toEqual(expect.objectContaining({ runtime: 'cloud-hypervisor' }));
        expect(createCloudHypervisorRuntimeBackendFromModule(config(), startInfrastructure))
          .toEqual(expect.objectContaining({ runtime: 'cloud-hypervisor' }));
      } finally {
        if (previousWorkspace === undefined) delete process.env.GITHUB_WORKSPACE;
        else process.env.GITHUB_WORKSPACE = previousWorkspace;
      }
    });

    it('boots a custom guest from the verified snapshot with the normal host isolation policy', async () => {
      const { deps, infra } = harness();
      const primary = config();
      primary.cloudHypervisor = {
        ...primary.cloudHypervisor!,
        customRootfsPath: '/opt/custom.ext4',
        customRootfsSha256: preflightResult.artifactDigests.rootfs,
        customRootfsAttestationRepo: 'octo/images',
        customRootfsSignerWorkflow: 'octo/images/.github/workflows/build.yml',
      };
      const backend = createBackend(primary, deps);
      await backend.start('/tmp/awf', ['github.com']);
      expect(deps.resolveExports).toHaveBeenCalledWith('workspace-only');
      expect(infra.revalidate).toHaveBeenCalled();
      expect(deps.createManager).toHaveBeenCalledWith(
        expect.objectContaining({ rootfsPath: '/snapshot/rootfs.ext4', sha256: preflightResult.artifactDigests }),
        '/tmp/awf', infra,
        [{ tag: 'workspace', source: '/workspace-host', target: '/workspace', mode: 'rw' }],
        { uid: 1000, gid: 1000 }, undefined, preflightResult,
      );
      await backend.stop();
    });

    it('plans filesystem.allowWrite before any boot attempt and passes it to the manager', async () => {
      const directory = await fsPromises.realpath(
        await fsPromises.mkdtemp(path.join(os.tmpdir(), 'ch-backend-write-')),
      );
      try {
        const workspaceSource = path.join(directory, 'workspace');
        const ghAwSource = path.join(directory, 'gh-aw');
        await fsPromises.mkdir(path.join(ghAwSource, 'agent'), { recursive: true });
        await fsPromises.mkdir(path.join(ghAwSource, 'mcp-logs'), { recursive: true });
        await fsPromises.mkdir(path.join(ghAwSource, 'sandbox', 'firewall', 'logs'), { recursive: true });
        await fsPromises.mkdir(path.join(ghAwSource, 'sandbox', 'firewall', 'audit'), { recursive: true });
        const unclassifiedPath = path.join(ghAwSource, 'new-output');
        await fsPromises.mkdir(unclassifiedPath);
        await fsPromises.mkdir(workspaceSource, { recursive: true });
        const auditDir = path.join(directory, 'audit');
        const resolved = [
          { tag: 'workspace', source: workspaceSource, target: '/workspace', mode: 'rw' as const },
          { tag: 'tmp-gh-aw', source: ghAwSource, target: '/tmp/gh-aw', mode: 'rw' as const },
        ];
        const { deps } = harness({ resolveExports: jest.fn().mockResolvedValue(resolved) });
        const backend = createBackend(
          config({ filesystemAllowWrite: ['/tmp/gh-aw/agent'], auditDir }),
          deps,
        );

        await backend.start('/tmp/awf', ['github.com']);

        expect(deps.resolveExports).toHaveBeenCalledWith('workspace-only');
        expect(deps.createManager).toHaveBeenCalledWith(
          expect.objectContaining({
            cloudHypervisorBinary: '/snapshot/cloud-hypervisor',
            kernelPath: '/snapshot/vmlinux.bin',
            rootfsPath: '/snapshot/rootfs.ext4',
            supervisorPath: '/snapshot/awf-supervisor',
            sha256: preflightResult.artifactDigests,
          }),
          '/tmp/awf',
          expect.anything(),
          [
            { ...resolved[0], mode: 'ro' },
            { ...resolved[1], mode: 'rw' },
          ],
          { uid: 1000, gid: 1000 },
          {
            plans: [
              { tag: 'workspace', writableOverlays: [] },
              {
                tag: 'tmp-gh-aw',
                writableOverlays: [{
                  source: path.join(ghAwSource, 'agent'),
                  destination: path.join(ghAwSource, 'agent'),
                  kind: 'directory',
                }],
                maskedPaths: [
                  { destination: path.join(ghAwSource, 'mcp-logs') },
                  { destination: path.join(ghAwSource, 'sandbox', 'firewall', 'logs') },
                  { destination: path.join(ghAwSource, 'sandbox', 'firewall', 'audit') },
                ],
              },
            ],
          },
          preflightResult,
        );
        expect(deps.logger.info).toHaveBeenCalledWith(
          '[cloud-hypervisor] stage=filesystem-write-policy boundary /workspace=ro ' +
          '/tmp/gh-aw=ro except /tmp/gh-aw/agent ' +
          '(writes outside these paths fail with EROFS; for paths under originally writable exports, ' +
          'widen filesystem.allowWrite to permit them)',
        );
        const audit = JSON.parse(
          await fsPromises.readFile(path.join(auditDir, 'sensitive-paths.json'), 'utf8'),
        );
        expect(audit.runtime).toBe('cloud-hypervisor');
        expect(audit.maskedPaths.map((entry: { id: string }) => entry.id))
          .toEqual(['mcp-logs', 'firewall-logs', 'firewall-audit']);
        expect(audit.unclassifiedPaths).toEqual([unclassifiedPath]);
        expect(audit.exemptions[0].path).toBe('/tmp/gh-aw/mcp-payloads');
        expect(deps.logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`unclassified /tmp/gh-aw children: ${unclassifiedPath}`),
        );
      } finally {
        await fsPromises.rm(directory, { recursive: true, force: true });
      }
    });

    it('passes no enforcement argument when filesystem.allowWrite is undefined', async () => {
      const { deps } = harness();
      const backend = createBackend(config(), deps);

      await backend.start('/tmp/awf', ['github.com']);

      const call = (deps.createManager as jest.Mock).mock.calls[0];
      expect(call[3]).toEqual([
        { tag: 'workspace', source: '/workspace-host', target: '/workspace', mode: 'rw' },
      ]);
      expect(call[5]).toBeUndefined();
      expect(call[6]).toBe(preflightResult);
      expect(call).toHaveLength(7);
      expect(deps.logger.info).not.toHaveBeenCalledWith(
        expect.stringContaining('stage=filesystem-write-policy'),
      );
    });

    it('reuses and cleans the snapshot created by the explicit preflight phase', async () => {
      const { deps } = harness();
      const backend = createBackend(config(), deps);

      await backend.preflight();
      await backend.start('/tmp/awf', ['github.com']);
      await backend.stop();

      expect(deps.preflight).toHaveBeenCalledTimes(1);
      expect(deps.removeArtifactSnapshot).toHaveBeenCalledWith('/snapshot');
    });

    it('fails closed on an unmatched allowlist path before creating a manager', async () => {
      const { deps } = harness();
      const backend = createBackend(
        config({ filesystemAllowWrite: ['/workspace/does-not-exist'] }),
        deps,
      );

      await expect(backend.start('/tmp/awf', ['github.com']))
        .rejects.toThrow('filesystem.allowWrite path is not an existing path within a writable');
      expect(deps.createManager).not.toHaveBeenCalled();
    });

    it('starts infrastructure, revalidates it, boots and probes before execution', async () => {
      const { order, manager, deps, stdin } = harness();
      const backend = createBackend(config(), deps);

      await backend.start('/tmp/awf', ['github.com']);
      const execution = backend.exec('/tmp/awf', ['github.com'], undefined, 1);
      stdin.end('input');
      await expect(execution).resolves.toEqual({ exitCode: 23, outcome: 'exited' });
      await backend.stop();

      expect(order).toEqual([
        'preflight',
        'compose',
        'revalidate',
        'vm-config',
        'vm-start',
        'network-ready',
        'probe',
        'vm-stop',
      ]);
      expect(getEligibilitySpy()).toHaveBeenCalled();
      expect(manager.execute).toHaveBeenNthCalledWith(3, expect.objectContaining({
        argv: ['/bin/sh', '-lc', 'printf hello'],
        cwd: '/workspace',
        uid: 1000,
        gid: 1000,
        timeoutMs: 60_000,
        filterWorkflowCommands: true,
      }));
      expect(manager.execute).toHaveBeenNthCalledWith(
        1,
        expect.not.objectContaining({ filterWorkflowCommands: true }),
      );
      expect(manager.execute).toHaveBeenNthCalledWith(
        2,
        expect.not.objectContaining({ filterWorkflowCommands: true }),
      );
      expect(manager.writeStdin).toHaveBeenCalledWith(
        Buffer.from('input'),
        expect.stringMatching(/^agent-/),
      );
      expect(manager.collectGuestOutputAudit).not.toHaveBeenCalled();
    });

    it('reuses the CLI preflight snapshot when workflow startup begins', async () => {
      const { deps, manager } = harness();
      const backend = createBackend(config(), deps);

      await backend.preflight();
      await backend.start('/tmp/awf', ['github.com']);
      await backend.stop();

      expect(deps.preflight).toHaveBeenCalledTimes(1);
      expect(deps.createManager).toHaveBeenCalledWith(
        expect.anything(),
        '/tmp/awf',
        expect.anything(),
        expect.anything(),
        expect.anything(),
        undefined,
        preflightResult,
      );
      expect(deps.removeArtifactSnapshot).toHaveBeenCalledWith('/snapshot');
      expect(manager.completeCleanupRecord).toHaveBeenCalledTimes(1);
      expect((deps.removeArtifactSnapshot as jest.Mock).mock.invocationCallOrder[0])
        .toBeLessThan(manager.completeCleanupRecord.mock.invocationCallOrder[0]);
    });

    it('persists bounded raw guest output when an audit directory is configured', async () => {
      const { manager, deps, stdin } = harness();
      const backend = createBackend(config({ auditDir: '/tmp/audit' }), deps);

      await backend.start('/tmp/awf', ['github.com']);
      const execution = backend.exec('/tmp/awf', ['github.com']);
      stdin.end();
      await expect(execution).resolves.toEqual({ exitCode: 23, outcome: 'exited' });

      expect(manager.collectGuestOutputAudit).toHaveBeenCalledWith(
        '/tmp/audit/cloud-hypervisor',
      );
    });

    it('persists raw guest output after a failed agent execution', async () => {
      const { manager, deps, stdin } = harness();
      manager.execute.mockReset().mockImplementationOnce(async (request) => ({
        requestId: request.requestId,
        exitCode: 0,
        signal: null,
        timedOut: false,
      })).mockImplementationOnce(async (request) => ({
        requestId: request.requestId,
        exitCode: 0,
        signal: null,
        timedOut: false,
      })).mockRejectedValueOnce(new Error('guest transport failed'));
      const backend = createBackend(config({ auditDir: '/tmp/audit' }), deps);

      await backend.start('/tmp/awf', ['github.com']);
      const execution = backend.exec('/tmp/awf', ['github.com']);
      stdin.end();
      await expect(execution).rejects.toThrow('guest transport failed');

      expect(manager.collectGuestOutputAudit).toHaveBeenCalledWith(
        '/tmp/audit/cloud-hypervisor',
      );
    });

    it('discovers and probes trusted topology peers before agent execution', async () => {
      const { manager, deps } = harness();
      const peerInfrastructure = {
        ...infrastructure(),
        topologyPeerIps: { 'awmg-mcpg': '172.30.0.60' },
      };
      (deps.resolveInfrastructure as jest.Mock).mockResolvedValue(peerInfrastructure);
      const backend = createBackend(
        config({ topologyAttach: ['awmg-mcpg'] }),
        deps,
      );

      await backend.start('/tmp/awf', ['github.com']);
      await backend.stop();

      expect(deps.resolveInfrastructure).toHaveBeenCalledWith(
        true,
        '/usr/bin/ip',
        ['awmg-mcpg'],
      );
      expect(manager.execute).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          argv: expect.arrayContaining([
            expect.stringContaining('nc -v -z -w 60 172.30.0.60 8080'),
          ]),
          env: expect.objectContaining({
            NO_PROXY: expect.stringContaining('awmg-mcpg'),
            no_proxy: expect.stringContaining('172.30.0.60'),
          }),
          timeoutMs: 468_000,
        }),
      );
    });

    it('rejects an ineligible host before infrastructure startup', async () => {
      getEligibilitySpy().mockImplementation(() => {
        throw new Error('Cloud Hypervisor is supported only inside GitHub Actions runs');
      });
      const { deps } = harness();
      const backend = createBackend(config(), deps);

      await expect(backend.start('/tmp/awf', ['github.com']))
        .rejects.toThrow(/supported only inside GitHub Actions runs/);
      expect(deps.startInfrastructure).not.toHaveBeenCalled();
    });

    it('rejects timeouts beyond the guest supervisor limit before infrastructure startup', async () => {
      const { deps } = harness();
      const backend = createBackend(config({ agentTimeout: 1441 }), deps);

      await expect(backend.start('/tmp/awf', ['github.com']))
        .rejects.toThrow(/up to 1440 minutes/);
      expect(deps.startInfrastructure).not.toHaveBeenCalled();
    });

  });
});
