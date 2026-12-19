import { WrapperConfig } from '../types';
import { baseConfig, mockNetworkConfig } from '../test-helpers/docker-test-fixtures.test-utils';
import { presetSidecarIpEnvVars } from './optional-service-assemblers';
import { filterAgentVolumesForSysroot, finalizeSysrootVolumes } from './optional-service-mounts';

describe('optional-services helpers', () => {
  describe('presetSidecarIpEnvVars', () => {
    it('sets sidecar IP env vars and network-isolation marker when enabled', () => {
      const environment: Record<string, string> = {};
      const config: WrapperConfig = {
        ...baseConfig,
        workDir: '/tmp/awf-work',
        enableApiProxy: true,
        difcProxyHost: 'host.docker.internal:18443',
        networkIsolation: true,
      };

      presetSidecarIpEnvVars(environment, config, {
        ...mockNetworkConfig,
        proxyIp: '172.30.0.30',
        cliProxyIp: '172.30.0.50',
      });

      expect(environment).toMatchObject({
        AWF_API_PROXY_IP: '172.30.0.30',
        AWF_CLI_PROXY_IP: '172.30.0.50',
        AWF_NETWORK_ISOLATION: '1',
      });
    });

    it('does not set sidecar IP env vars when features are disabled', () => {
      const environment: Record<string, string> = {};
      const config: WrapperConfig = {
        ...baseConfig,
        workDir: '/tmp/awf-work',
      };

      presetSidecarIpEnvVars(environment, config, mockNetworkConfig);

      expect(environment.AWF_API_PROXY_IP).toBeUndefined();
      expect(environment.AWF_CLI_PROXY_IP).toBeUndefined();
      expect(environment.AWF_NETWORK_ISOLATION).toBeUndefined();
      expect(environment.AWF_SKIP_IPTABLES_INIT).toBeUndefined();
    });

    it('sets AWF_SKIP_IPTABLES_INIT for gVisor without network isolation', () => {
      const environment: Record<string, string> = {};
      const config: WrapperConfig = {
        ...baseConfig,
        workDir: '/tmp/awf-work',
        containerRuntime: 'gvisor',
      };

      presetSidecarIpEnvVars(environment, config, mockNetworkConfig);

      expect(environment.AWF_SKIP_IPTABLES_INIT).toBe('1');
      // gVisor is not network-isolation (topology) mode
      expect(environment.AWF_NETWORK_ISOLATION).toBeUndefined();
    });
  });

  describe('finalizeSysrootVolumes', () => {
    it('appends and declares the sysroot volume only when staging is active', () => {
      const workspace = '/workspace:/host/workspace:rw';
      const volumes = [workspace];

      expect(finalizeSysrootVolumes(volumes, false)).toBeUndefined();
      expect(volumes).toEqual([workspace]);

      expect(finalizeSysrootVolumes(volumes, true)).toEqual({ sysroot: {} });
      expect(volumes).toEqual([workspace, 'sysroot:/host:rw']);
    });
  });

  describe('filterAgentVolumesForSysroot', () => {
    it('drops workdir, home dot-dir, and sysroot-shadowed mounts', () => {
      const config: WrapperConfig = {
        ...baseConfig,
        workDir: '/tmp/awf-work',
        volumeMounts: ['/home/runner:/home/runner:rw'],
      };

      const filtered = filterAgentVolumesForSysroot(
        [
          '/usr:/host/usr:ro',
          '/tmp/awf-work/squid-logs:/var/log/squid:rw',
          '/home/runner/.cache:/host/home/runner/.cache:rw',
          '/home/runner:/host/home/runner:rw',
          '/home/runner/_work/_temp/gh-aw:/host/home/runner/_work/_temp/gh-aw:rw',
          '/tmp:/tmp:rw',
          '/dev/null:/host/home/runner/.npmrc:ro',
          'bad-volume-entry',
        ],
        config,
        '/home/runner',
      );

      expect(filtered).toEqual([
        '/home/runner:/host/home/runner:rw',
        '/home/runner/_work/_temp/gh-aw:/host/home/runner/_work/_temp/gh-aw:rw',
        '/tmp:/tmp:rw',
        '/dev/null:/host/home/runner/.npmrc:ro',
        'bad-volume-entry',
      ]);
    });

    it('preserves the configured read-only tool cache under a runner home dot-directory', () => {
      const cache = '/home/runner/.cache/tool-cache';
      const config: WrapperConfig = {
        ...baseConfig,
        workDir: '/tmp/awf-work',
        runnerToolCachePath: cache,
      };

      expect(filterAgentVolumesForSysroot([
        `${cache}:/host${cache}:ro`,
        '/home/runner/.cache:/host/home/runner/.cache:rw',
      ], config, '/home/runner')).toEqual([
        `${cache}:/host${cache}:ro`,
      ]);
    });

    it('drops the chroot-home volume but keeps an explicitly mounted writable home', () => {
      const config: WrapperConfig = {
        ...baseConfig,
        workDir: '/tmp/awf-work',
        volumeMounts: ['/home/runner/_work/_temp/gh-aw/home:/home/runner/_work/_temp/gh-aw/home:rw'],
      };
      const home = '/home/runner/_work/_temp/gh-aw/home';

      const filtered = filterAgentVolumesForSysroot(
        [
          `/tmp/awf-work-chroot-home:/host${home}:rw`,
          `${home}:/host${home}:rw`,
          `/dev/null:/host${home}/.npmrc:ro`,
          `/dev/null:${home}/.npmrc:ro`,
        ],
        config,
        home,
      );

      expect(filtered).toEqual([
        `${home}:/host${home}:rw`,
        `/dev/null:/host${home}/.npmrc:ro`,
        `/dev/null:${home}/.npmrc:ro`,
      ]);
    });

    it('does not exempt AWF home mounts that merely share a target with an explicit mount', () => {
      const config: WrapperConfig = {
        ...baseConfig,
        workDir: '/tmp/awf-work',
        volumeMounts: [
          '/daemon/cache:/home/runner/.cache:rw',
          '/home/runner/_work/_temp/gh-aw/home:/home/runner:rw',
        ],
      };

      const filtered = filterAgentVolumesForSysroot(
        [
          '/home/runner/.cache:/host/home/runner/.cache:rw',
          '/daemon/cache:/host/home/runner/.cache:rw',
          '/home/runner/_work/_temp/gh-aw/home:/host/home/runner:rw',
        ],
        config,
        '/home/runner',
      );

      // AWF's own $HOME/.cache bind (runner-side source) is still dropped even
      // though an explicit mount targets the same path.
      expect(filtered).toEqual([
        '/daemon/cache:/host/home/runner/.cache:rw',
        '/home/runner/_work/_temp/gh-aw/home:/host/home/runner:rw',
      ]);
    });

    it('skips /host$HOME credential overlays when no writable /host$HOME survives', () => {
      const config: WrapperConfig = {
        ...baseConfig,
        workDir: '/tmp/awf-work',
      };
      const home = '/home/runner/_work/_temp/gh-aw/home';

      const filtered = filterAgentVolumesForSysroot(
        [
          `/tmp/awf-work-chroot-home:/host${home}:rw`,
          `/dev/null:/host${home}/.npmrc:ro`,
          `/dev/null:${home}/.npmrc:ro`,
          '/tmp:/tmp:rw',
        ],
        config,
        home,
      );

      expect(filtered).toEqual([
        `/dev/null:${home}/.npmrc:ro`,
        '/tmp:/tmp:rw',
      ]);
    });

    it.each(['', '/', '///'])('keeps credential masks with a policy-narrowed home (target suffix=%s)', (suffix) => {
      const home = '/home/runner/_work/_temp/gh-aw/home';
      const config: WrapperConfig = {
        ...baseConfig,
        workDir: '/tmp/awf-work',
        filesystemAllowWrite: ['/workspace'],
        volumeMounts: [`${home}:${home}${suffix}:rw`],
      };

      const volumes = [
        `${home}:/host${home}${suffix}:ro`,
        `/dev/null:/host${home}/.npmrc:ro`,
      ];
      expect(filterAgentVolumesForSysroot(volumes, config, home)).toEqual(volumes);
    });

    it('keeps credential masks backed by an explicit ARC/DinD home subdirectory', () => {
      const home = '/home/runner';
      const config: WrapperConfig = {
        ...baseConfig,
        workDir: '/tmp/awf-work',
        filesystemAllowWrite: ['/workspace'],
        volumeMounts: [`${home}/.aws:${home}/.aws:ro`],
      };

      const volumes = [
        `${home}/.aws:/host${home}/.aws:ro`,
        `/dev/null:/host${home}/.aws/credentials:ro`,
      ];
      expect(filterAgentVolumesForSysroot(volumes, config, home)).toEqual(volumes);
    });

    it('fails closed when an exposed home subdirectory leaves a credential mask unbacked', () => {
      const home = '/home/runner';
      const config: WrapperConfig = {
        ...baseConfig,
        workDir: '/tmp/awf-work',
        filesystemAllowWrite: ['/workspace'],
        volumeMounts: [`${home}/.aws:${home}/.aws:ro`],
      };

      expect(() => filterAgentVolumesForSysroot([
        `${home}/.aws:/host${home}/.aws:ro`,
        `/dev/null:/host${home}/.aws/credentials:ro`,
        `/dev/null:/host${home}/.npmrc:ro`,
      ], config, home)).toThrow('filesystem.allowWrite cannot safely protect');
    });

    it('keeps credential overlays backed by a writable home ancestor mount', () => {
      const home = '/home/runner';
      const config: WrapperConfig = {
        ...baseConfig,
        workDir: '/tmp/awf-work',
        filesystemAllowWrite: ['/home'],
        volumeMounts: ['/shared:/home:rw'],
      };
      const volumes = [
        '/shared:/host/home:rw',
        `/dev/null:/host${home}/.npmrc:ro`,
      ];

      expect(filterAgentVolumesForSysroot(volumes, config, home)).toEqual(volumes);
    });

    it.each(['', '/', '///'])('keeps credential masks backed by a read-only home ancestor (suffix=%s)', (suffix) => {
      const home = '/home/runner';
      const config: WrapperConfig = {
        ...baseConfig,
        workDir: '/tmp/awf-work',
        filesystemAllowWrite: ['/workspace'],
        volumeMounts: [`/shared:/home${suffix}:rw`],
      };

      const volumes = [
        `/shared:/host/home${suffix}:ro`,
        `/dev/null:/host${home}/.npmrc:ro`,
      ];
      expect(filterAgentVolumesForSysroot(volumes, config, home)).toEqual(volumes);
    });

    // Regression test for gh-aw-firewall#7994: `buildAgentVolumes` applies
    // `--docker-host-path-prefix` translation *before* this filter runs, so a
    // volume derived from `workDir`/`effectiveHome` arrives here with a
    // prefixed source (e.g. `/host/tmp/awf-work-chroot-home`). Comparing that
    // against the raw, unprefixed `config.workDir`/`effectiveHome` silently
    // stopped matching, letting the chroot-home mount and $HOME dot-directory
    // binds survive pointing at a path the Docker daemon cannot see — which
    // is what produced the `/dev/null` -> `.npmrc` mountpoint EROFS failure.
    describe('with --docker-host-path-prefix set', () => {
      it('still drops the prefixed chroot-home volume and home dot-dir mounts', () => {
        const config: WrapperConfig = {
          ...baseConfig,
          workDir: '/tmp/awf-work',
          dockerHostPathPrefix: '/host',
        };
        const home = '/home/runner';

        const filtered = filterAgentVolumesForSysroot(
          [
            '/host/usr:/host/usr:ro',
            '/host/tmp/awf-work-chroot-home:/host/home/runner:rw',
            '/host/home/runner/.npm:/host/home/runner/.npm:rw',
            '/host/home/runner/_work/_temp/gh-aw:/host/home/runner/_work/_temp/gh-aw:rw',
            '/host/tmp:/tmp:rw',
            `/dev/null:/host${home}/.npmrc:ro`,
            `/dev/null:/host${home}/.docker/config.json:ro`,
            `/dev/null:/host${home}/.composer/auth.json:ro`,
          ],
          config,
          home,
        );

        expect(filtered).toEqual([
          '/host/home/runner/_work/_temp/gh-aw:/host/home/runner/_work/_temp/gh-aw:rw',
          '/host/tmp:/tmp:rw',
        ]);
      });

      it('keeps the credential overlays when an explicit --mount backs the prefixed home root', () => {
        const home = '/home/runner';
        const config: WrapperConfig = {
          ...baseConfig,
          workDir: '/tmp/awf-work',
          dockerHostPathPrefix: '/host',
          volumeMounts: [`${home}/:/host${home}:rw`],
        };

        const volumes = [
          `/host${home}/:/host${home}:rw`,
          `/dev/null:/host${home}/.npmrc:ro`,
          `/dev/null:/host${home}/.docker/config.json:ro`,
          `/dev/null:/host${home}/.composer/auth.json:ro`,
        ];

        expect(filterAgentVolumesForSysroot(volumes, config, home)).toEqual(volumes);
      });
    });
  });
});
