import { buildAgentVolumes } from './volume-builder';
import { makeAgentVolumeConfig } from './agent-volumes.test-utils';
import * as workspaceMounts from './workspace-mounts';
import * as credentialHiding from './credential-hiding';
import * as writePolicy from './filesystem-write-policy';
import type { LocalSourceResolver } from './mount-topology';

jest.mock('../../host-identity', () => ({
  getRealUserHome: () => '/runner/home',
  getSafeHostUid: () => '1000',
  getSafeHostGid: () => '1000',
}));
jest.mock('./system-mounts', () => ({ buildSystemMounts: () => [] }));
jest.mock('./home-strategy', () => ({ buildHomeMounts: () => [] }));
jest.mock('./etc-mounts', () => ({ buildEtcMounts: () => [] }));
jest.mock('./hosts-file', () => ({ generateHostsFileMount: () => '/runner/hosts:/host/etc/hosts:ro' }));
jest.mock('./docker-socket', () => ({ buildDockerSocketMount: () => [] }));
jest.mock('./ssl-mounts', () => ({ buildSslMounts: () => [] }));
jest.mock('./exposed-home-secrets', () => ({ buildExposedHomeSecretOverlays: () => [] }));
jest.mock('./host-executables', () => ({
  hostExecutableRoots: () => [],
  protectHostExecutables: (volumes: string[]) => volumes,
}));

describe('buildAgentVolumes source provenance', () => {
  beforeEach(() => {
    jest.spyOn(workspaceMounts, 'buildWorkspaceMounts').mockReturnValue([
      '/runner/workspace:/host/workspace:rw',
    ]);
    jest.spyOn(credentialHiding, 'buildCredentialHidingOverlays').mockReturnValue([]);
    jest.spyOn(credentialHiding, 'pruneUnmountableCredentialOverlays')
      .mockImplementation((volumes) => volumes);
    jest.spyOn(writePolicy, 'applyFilesystemWritePolicy').mockImplementation((volumes) => volumes);
  });

  afterEach(() => jest.restoreAllMocks());

  function build(dockerHostPathPrefix: string, filtered: boolean, volumeMounts: string[]) {
    const prepareNestedMountpoints = jest.fn<string[], [string[], number, number, LocalSourceResolver]>(() => []);
    const volumes = buildAgentVolumes({
      config: makeAgentVolumeConfig({ dockerHostPathPrefix, volumeMounts }),
      projectRoot: '/runner/repo',
      effectiveHome: '/runner/home',
      workspaceDir: '/runner/workspace',
      agentLogsPath: '/runner/logs',
      sessionStatePath: '/runner/session',
      initSignalDir: '/runner/init',
      prepareNestedMountpoints,
      filterVolumes: filtered ? (mounts) => mounts : undefined,
    });
    const resolve = prepareNestedMountpoints.mock.calls[0][3] as LocalSourceResolver;
    const credentialResolver = jest.mocked(credentialHiding.buildCredentialHidingOverlays)
      .mock.calls[0][2]!;
    return { volumes, resolve, credentialResolver };
  }

  it.each([false, true])('normalizes trailing-slash custom provenance (filtered=%s)', (filtered) => {
    const { resolve, credentialResolver } = build('/daemon', filtered, ['/runner/share/:/data:rw']);

    expect(credentialResolver('/daemon/runner/share/child')).toBe('/runner/share/child');
    expect(resolve('/daemon/runner/share/child')).toBe('/runner/share/child');
  });

  it.each([false, true])('uses actual shared-prefix runner paths in every pass (filtered=%s)', (filtered) => {
    const { volumes, resolve, credentialResolver } = build('/tmp/', filtered, [
      '/runner/share/:/data:rw',
      '/tmp/shared/:/shared:rw',
    ]);

    expect(volumes).toContain('/tmp/runner/workspace:/host/workspace:rw');
    expect(credentialResolver('/runner/workspace/child')).toBe('/tmp/runner/workspace/child');
    expect(credentialResolver('/tmp/runner/share/child')).toBe('/tmp/runner/share/child');
    expect(credentialResolver('/tmp/shared/child')).toBe('/tmp/shared/child');
    expect(resolve(`${filtered ? '/tmp' : ''}/runner/workspace/child`))
      .toBe('/tmp/runner/workspace/child');
    expect(resolve('/tmp/runner/share/child')).toBe('/tmp/runner/share/child');
    const localRoots = jest.mocked(writePolicy.applyFilesystemWritePolicy).mock.calls[0][3]!;
    expect(localRoots.get('/runner/workspace:/host/workspace:rw')).toBe('/tmp/runner/workspace');
    expect(localRoots.get('/tmp/runner/share/:/host/data:rw')).toBe('/tmp/runner/share/');
  });
});
