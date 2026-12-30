import { buildConfig } from './build-config';
import { mapAwfFileConfigToCliOptions } from '../config-mapper';
import { buildProviderTargetEnv } from '../services/api-proxy-env-config';
import { buildMinimalBuildConfigInput as makeInputs, useBuildConfigEnv } from '../test-helpers/build-config.test-utils';
import { logger } from '../logger';

describe('buildConfig', () => {
  useBuildConfigEnv();

  describe('blockedDomains handling', () => {
    it('should set blockedDomains to undefined when empty', () => {
      const config = buildConfig(makeInputs({ blockedDomains: [] }));
      expect(config.blockedDomains).toBeUndefined();
    });

    it('should set blockedDomains when non-empty', () => {
      const config = buildConfig(makeInputs({ blockedDomains: ['evil.com'] }));
      expect(config.blockedDomains).toEqual(['evil.com']);
    });
  });

  describe('additionalEnv handling', () => {
    it('should set additionalEnv to undefined when empty', () => {
      const config = buildConfig(makeInputs({ additionalEnv: {} }));
      expect(config.additionalEnv).toBeUndefined();
    });

    it('should set additionalEnv when non-empty', () => {
      const config = buildConfig(makeInputs({ additionalEnv: { FOO: 'bar' } }));
      expect(config.additionalEnv).toEqual({ FOO: 'bar' });
    });
  });

  describe('excludeEnv handling', () => {
    it('should set excludeEnv to undefined when empty array', () => {
      const config = buildConfig(makeInputs({ options: { ...makeInputs().options, excludeEnv: [] } }));
      expect(config.excludeEnv).toBeUndefined();
    });

    it('should set excludeEnv when non-empty array', () => {
      const config = buildConfig(makeInputs({ options: { ...makeInputs().options, excludeEnv: ['SECRET'] } }));
      expect(config.excludeEnv).toEqual(['SECRET']);
    });

    it('should set excludeEnv to undefined when option not set', () => {
      const config = buildConfig(makeInputs());
      expect(config.excludeEnv).toBeUndefined();
    });
  });

  describe('tty handling', () => {
    it('should default tty to false when not set', () => {
      const config = buildConfig(makeInputs({ options: { ...makeInputs().options, tty: undefined } }));
      expect(config.tty).toBe(false);
    });

    it('should set tty to true when enabled', () => {
      const config = buildConfig(makeInputs({ options: { ...makeInputs().options, tty: true } }));
      expect(config.tty).toBe(true);
    });
  });

  describe('diagnosticLogs handling', () => {
    it('should default diagnosticLogs to false when not set', () => {
      const config = buildConfig(makeInputs({ options: { ...makeInputs().options, diagnosticLogs: undefined } }));
      expect(config.diagnosticLogs).toBe(false);
    });
  });

  describe('pass-through fields', () => {
    it('should pass through volumeMounts', () => {
      const config = buildConfig(makeInputs({ volumeMounts: ['/host/path:/container/path'] }));
      expect(config.volumeMounts).toEqual(['/host/path:/container/path']);
    });

    it('should pass through filesystemAllowWrite', () => {
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options,
          filesystemAllowWrite: ['/workspace'],
        },
      }));
      expect(config.filesystemAllowWrite).toEqual(['/workspace']);
    });

    it('should pass through upstreamProxy', () => {
      const proxy = { host: 'proxy.example.com', port: 3128 };
      const config = buildConfig(makeInputs({ upstreamProxy: proxy as any }));
      expect(config.upstreamProxy).toEqual(proxy);
    });

    it('should pass through dnsServers', () => {
      const config = buildConfig(makeInputs({ dnsServers: ['1.1.1.1', '1.0.0.1'] }));
      expect(config.dnsServers).toEqual(['1.1.1.1', '1.0.0.1']);
    });

    it('should pass through dockerHostPathPrefix', () => {
      const config = buildConfig(makeInputs({ dockerHostPathPrefix: '/host' }));
      expect(config.dockerHostPathPrefix).toBe('/host');
    });

    it('should pass through runnerToolCachePath', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, runnerToolCachePath: '/opt/hostedtoolcache' },
      }));
      expect(config.runnerToolCachePath).toBe('/opt/hostedtoolcache');
    });

    it('should pass through runnerTopology', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, runnerTopology: 'arc-dind' },
      }));
      expect(config.runnerTopology).toBe('arc-dind');
    });

    it('should pass through sysrootImage', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, sysrootImage: 'ghcr.io/my-org/sysroot:v1' },
      }));
      expect(config.sysrootImage).toBe('ghcr.io/my-org/sysroot:v1');
    });

    it('should pass through chroot identity fields', () => {
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options,
          chrootIdentityHome: '/tmp/gh-aw/home',
          chrootIdentityUser: 'runner',
          chrootIdentityUid: '1001',
          chrootIdentityGid: '1001',
        },
      }));
      expect(config.chrootIdentity).toEqual({
        home: '/tmp/gh-aw/home',
        user: 'runner',
        uid: 1001,
        gid: 1001,
      });
    });

    it('should pass through chroot binaries source path', () => {
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options,
          chrootBinariesSourcePath: '/tmp/gh-aw/runner-bin',
        },
      }));
      expect(config.chrootBinariesSourcePath).toBe('/tmp/gh-aw/runner-bin');
    });

    it('should ignore non-positive chroot identity uid/gid values', () => {
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options,
          chrootIdentityUid: '0',
          chrootIdentityGid: '-1',
        },
      }));
      expect(config.chrootIdentity).toBeUndefined();
    });

    it('should pass through dind bootstrap fields', () => {
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options,
          dindPreStageDirs: true,
          dindWorkDir: '/tmp/gh-aw',
          dindStagingImage: 'ghcr.io/github/gh-aw-firewall/agent:latest',
          dindStageEngineBinaryPath: '/usr/local/bin/copilot',
          dindStageEngineBinaryTargetPath: '/usr/local/bin/copilot',
        },
      }));
      expect(config.dind).toEqual({
        preStageDirs: true,
        workDir: '/tmp/gh-aw',
        stagingImage: 'ghcr.io/github/gh-aw-firewall/agent:latest',
        stageEngineBinary: {
          path: '/usr/local/bin/copilot',
          targetPath: '/usr/local/bin/copilot',
        },
      });
    });

    it('should pass through modelAliases', () => {
      const aliases = { 'gpt-4': ['gpt-4-turbo'] };
      const config = buildConfig(makeInputs({ modelAliases: aliases }));
      expect(config.modelAliases).toEqual(aliases);
    });

    it('should pass through resolvedCopilotApiTarget', () => {
      const config = buildConfig(makeInputs({ resolvedCopilotApiTarget: 'https://copilot.example.com' }));
      expect(config.copilotApiTarget).toBe('https://copilot.example.com');
    });

    it.each(['copilot', 'threat-detect --engine copilot'])('preserves BYOM headers for %s', (agentCommand) => {
      const extraHeaders = { 'x-example-registration-id': 'run-42' };
      const mapped = mapAwfFileConfigToCliOptions({
        apiProxy: { targets: { copilot: { extraHeaders } } },
      });
      const config = buildConfig(makeInputs({
        agentCommand,
        options: { ...makeInputs().options, ...mapped, enableApiProxy: true },
      }), {
        COPILOT_PROVIDER_TYPE: 'openai',
        COPILOT_PROVIDER_BASE_URL: 'https://gateway.example.com/openai/',
      });
      expect(config.copilotByokExtraHeaders).toEqual(extraHeaders);
      expect(buildProviderTargetEnv(config).AWF_BYOK_EXTRA_HEADERS).toBe(JSON.stringify(extraHeaders));
    });

    it('should pass through copilotByokExtraBodyFields', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, copilotByokExtraBodyFields: { session_id: 'run-42' } },
      }));
      expect(config.copilotByokExtraBodyFields).toEqual({ session_id: 'run-42' });
    });

    it('should pass through copilotByokSessionId', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, copilotByokSessionId: 'run-42' },
      }));
      expect(config.copilotByokSessionId).toBe('run-42');
    });

    it('should prefer config options over COPILOT_PROVIDER_TYPE/BASE_URL env vars', () => {
      process.env.COPILOT_PROVIDER_TYPE = 'env-type';
      process.env.COPILOT_PROVIDER_BASE_URL = 'https://env-router.example.com/v1';
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options,
          copilotProviderType: 'azure',
          copilotProviderBaseUrl: 'https://config-router.example.com/v1',
        },
      }));
      expect(config.copilotProviderType).toBe('azure');
      expect(config.copilotProviderBaseUrl).toBe('https://config-router.example.com/v1');
    });

    it.each(['summary', 'redacted', 'full'])('should ignore and warn about environment capture mode %s', (mode) => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        process.env.AWF_CAPTURE_BLOCKED_LLM_REQUESTS = mode;
        const config = buildConfig(makeInputs());
        expect(config.captureBlockedRequests).toBeUndefined();
        expect(warn).toHaveBeenCalledWith(
          'Ignoring AWF_CAPTURE_BLOCKED_LLM_REQUESTS because blocked-request capture now requires explicit --capture-blocked-requests opt-in.',
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('should not log an invalid environment capture value', () => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        process.env.AWF_CAPTURE_BLOCKED_LLM_REQUESTS = 'sensitive-invalid-value';
        const config = buildConfig(makeInputs());
        expect(config.captureBlockedRequests).toBeUndefined();
        expect(warn).toHaveBeenCalledWith(
          'Ignoring invalid AWF_CAPTURE_BLOCKED_LLM_REQUESTS value. Valid values are: summary, redacted, full.',
        );
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('sensitive-invalid-value'));
      } finally {
        warn.mockRestore();
      }
    });

    it('should prefer options.captureBlockedRequests over AWF_CAPTURE_BLOCKED_LLM_REQUESTS', () => {
      process.env.AWF_CAPTURE_BLOCKED_LLM_REQUESTS = 'summary';
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, captureBlockedRequests: 'full' },
      }));
      expect(config.captureBlockedRequests).toBe('full');
    });

    it('should leave captureBlockedRequests undefined when neither option nor env var is set', () => {
      const config = buildConfig(makeInputs());
      expect(config.captureBlockedRequests).toBeUndefined();
    });

    it('should read AWF_MAX_BLOCKED_CAPTURE_BYTES from process.env', () => {
      process.env.AWF_MAX_BLOCKED_CAPTURE_BYTES = '500000';
      const config = buildConfig(makeInputs());
      expect(config.maxCapturedBytes).toBe(500000);
    });

    it('should prefer options.maxCapturedBytes over AWF_MAX_BLOCKED_CAPTURE_BYTES', () => {
      process.env.AWF_MAX_BLOCKED_CAPTURE_BYTES = '100000';
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, maxCapturedBytes: 250000 },
      }));
      expect(config.maxCapturedBytes).toBe(250000);
    });

    it('should leave maxCapturedBytes undefined when neither option nor env var is set', () => {
      const config = buildConfig(makeInputs());
      expect(config.maxCapturedBytes).toBeUndefined();
    });
  });
});
