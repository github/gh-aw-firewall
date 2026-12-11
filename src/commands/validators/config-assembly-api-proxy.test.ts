import {
  assembleAndValidateConfig,
  buildConfig,
  buildRateLimitConfig,
  callAssembleWith,
  createMinimalAgentOptions,
  createMinimalLogAndLimits,
  createMinimalNetworkOptions,
  logger,
  mockBuildConfigOnce,
  setupConfigAssemblyTestSuite,
  validateRateLimitFlags,
} from './config-assembly.test-utils';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as githubEnv from '../../github-env';
import { normalizeEnclavesConfig } from '../../parsers/enclave-parser';
import { validateApiProxyConfig } from '../../api-proxy-config';
import { validateApiProxyConfig as validateCredentials } from '../../api-proxy-config-validation';

describe('config-assembly', () => {
  setupConfigAssemblyTestSuite();

  it.each([false, true])('handles ineligible Cloud Hypervisor hosts with selfHosted=%s', (selfHosted) => {
    const previousGithubActions = process.env.GITHUB_ACTIONS;
    delete process.env.GITHUB_ACTIONS;
    try {
      mockBuildConfigOnce({
        containerRuntime: 'cloud-hypervisor',
        networkIsolation: true,
        legacySecurity: false,
        enableApiProxy: true,
        cloudHypervisor: {
          previewEnabled: true,
          selfHosted,
          mountPolicy: 'workspace-only',
          cloudHypervisorBinary: '/opt/cloud-hypervisor',
          kernelPath: '/opt/kernel',
          rootfsPath: '/opt/rootfs',
          supervisorPath: '/opt/supervisor',
          artifactManifestPath: '/opt/manifest.json',
          artifactManifestBundlePath: '/opt/manifest.sigstore.jsonl',
          artifactReleaseTag: 'v0.23.1',
          vcpuCount: 2,
          memoryMib: 512,
          apiTimeoutMs: 5000,
        },
      });

      if (selfHosted) {
        expect(() => callAssembleWith()).toThrow('process.exit(1)');
        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining('falling back to the standard Docker backend'),
        );
        return;
      }

      const result = callAssembleWith();
      expect(result.containerRuntime).toBeUndefined();
      expect(result.cloudHypervisor).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('falling back to the standard Docker backend'),
      );
    } finally {
      if (previousGithubActions === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = previousGithubActions;
    }
  });

  it('never falls back when an enclave selects Cloud Hypervisor', () => {
    const previousGithubActions = process.env.GITHUB_ACTIONS;
    delete process.env.GITHUB_ACTIONS;
    try {
      mockBuildConfigOnce({
        containerRuntime: 'docker',
        networkIsolation: true,
        legacySecurity: false,
        enableApiProxy: false,
        enclaves: normalizeEnclavesConfig([{
          script: {},
          runtime: 'cloud-hypervisor',
          repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
        }]),
        cloudHypervisor: {
          previewEnabled: true,
          mountPolicy: 'workspace-only',
          cloudHypervisorBinary: '/opt/cloud-hypervisor',
          kernelPath: '/opt/kernel',
          rootfsPath: '/opt/rootfs',
          supervisorPath: '/opt/supervisor',
          artifactManifestPath: '/opt/manifest.json',
          artifactManifestBundlePath: '/opt/manifest.sigstore.jsonl',
          artifactReleaseTag: 'v0.23.1',
          vcpuCount: 2,
          memoryMib: 512,
          apiTimeoutMs: 5000,
        },
      });

      expect(() => callAssembleWith()).toThrow('process.exit(1)');
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('falling back to the standard Docker backend'),
      );
    } finally {
      if (previousGithubActions === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = previousGithubActions;
    }
  });

  describe('rate limit validation', () => {
    it('should exit if rate limit config build fails', () => {
      mockBuildConfigOnce({
        enableApiProxy: true,
      });

      (buildRateLimitConfig as jest.Mock).mockReturnValueOnce({
        error: 'Invalid rate limit configuration',
      });

      expect(() => {
        callAssembleWith();
      }).toThrow('process.exit(1)');

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Invalid rate limit configuration'),
      );
    });

    // Note: "rate limit flags without --enable-api-proxy" scenario cannot occur
    // in production (API proxy is always enabled), but we test the validation
    // path for completeness.
    it('should exit if rate limit flags are invalid', () => {
      mockBuildConfigOnce({
        enableApiProxy: true,
      });

      (validateRateLimitFlags as jest.Mock).mockReturnValueOnce({
        valid: false,
        error: '--rate-limit-rpm requires --enable-api-proxy',
      });

      expect(() => {
        callAssembleWith();
      }).toThrow('process.exit(1)');

      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('--rate-limit-rpm requires --enable-api-proxy'),
      );
    });

    it('should set rate limit config when API proxy is enabled', () => {
      const mockRateLimitConfig = {
        enabled: true,
        rpm: 100,
        rph: 1000,
        bytesPm: 10000,
      };

      (buildRateLimitConfig as jest.Mock).mockReturnValueOnce({
        config: mockRateLimitConfig,
      });

      const result = callAssembleWith();

      expect(result.rateLimitConfig).toEqual(mockRateLimitConfig);
      expect(logger.debug).toHaveBeenCalledWith(
        expect.stringContaining('Rate limiting: enabled=true'),
      );
    });
  });

  describe('API proxy configuration', () => {
    it('recognizes Azure OIDC for an explicit Anthropic gateway without a static key', () => {
      jest.mocked(validateApiProxyConfig).mockImplementationOnce(validateCredentials);
      mockBuildConfigOnce({
        enableApiProxy: true,
        authType: 'github-oidc',
        authProvider: 'azure',
        authAzureTenantId: 'tenant',
        authAzureClientId: 'client',
        anthropicApiTarget: 'gateway.example.com',
      });
      callAssembleWith();
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Anthropic=true (azure-oidc)'));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('no API keys found'));
    });

    it('recognizes Azure OIDC from --env with the sidecar Azure provider default', () => {
      jest.mocked(validateApiProxyConfig).mockImplementationOnce(validateCredentials);
      mockBuildConfigOnce({
        enableApiProxy: true,
        additionalEnv: {
          AWF_AUTH_TYPE: 'github-oidc',
          AWF_AUTH_AZURE_TENANT_ID: 'tenant',
          AWF_AUTH_AZURE_CLIENT_ID: 'client',
          ANTHROPIC_API_TARGET: 'gateway.example.com',
        },
      });
      callAssembleWith();
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Anthropic=true (azure-oidc)'));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('no API keys found'));
    });

    it('skips an unreadable env file during Azure OIDC pre-flight detection', () => {
      jest.mocked(validateApiProxyConfig).mockImplementationOnce(validateCredentials);
      mockBuildConfigOnce({
        enableApiProxy: true,
        envFile: '/nonexistent/awf-preflight.env',
        authType: 'github-oidc',
        authAzureTenantId: 'tenant',
        authAzureClientId: 'client',
        anthropicApiTarget: 'gateway.example.com',
      });
      callAssembleWith();
      expect(logger.debug).toHaveBeenCalledWith(
        expect.stringContaining('Skipping unreadable env file during API proxy pre-flight: /nonexistent/awf-preflight.env (ENOENT)'),
      );
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Anthropic=true (azure-oidc)'));
    });

    it('reads Azure OIDC settings from readable entries of an env-file array', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-preflight-'));
      try {
        const envFilePath = path.join(dir, 'azure.env');
        fs.writeFileSync(envFilePath, [
          'AWF_AUTH_TYPE=github-oidc',
          'AWF_AUTH_AZURE_TENANT_ID=tenant',
          'AWF_AUTH_AZURE_CLIENT_ID=client',
          'ANTHROPIC_API_TARGET=gateway.example.com',
        ].join('\n'));
        jest.mocked(validateApiProxyConfig).mockImplementationOnce(validateCredentials);
        mockBuildConfigOnce({
          enableApiProxy: true,
          envFile: [path.join(dir, 'missing.env'), envFilePath] as unknown as string,
        });
        callAssembleWith();
        expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Anthropic=true (azure-oidc)'));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('propagates unexpected env-file read errors during Azure OIDC pre-flight detection', () => {
      const readSpy = jest.spyOn(githubEnv, 'readEnvFile').mockImplementation(() => {
        throw new Error('unexpected parser failure');
      });
      try {
        mockBuildConfigOnce({ enableApiProxy: true, envFile: '/tmp/awf-preflight.env' });
        expect(() => callAssembleWith()).toThrow('unexpected parser failure');
      } finally {
        readSpy.mockRestore();
      }
    });

    it('does not report Azure OIDC for an Anthropic target refused by the sidecar', () => {
      jest.mocked(validateApiProxyConfig).mockImplementationOnce(validateCredentials);
      mockBuildConfigOnce({
        enableApiProxy: true,
        authType: 'github-oidc',
        authAzureTenantId: 'tenant',
        authAzureClientId: 'client',
        anthropicApiTarget: 'api.anthropic.com',
      });
      callAssembleWith();
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Anthropic=false'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no API keys found'));
    });

    it('should log API proxy status when enabled', () => {
      mockBuildConfigOnce({
        enableApiProxy: true,
        openaiApiKey: 'sk-test',
        anthropicApiKey: 'test-key',
      });

      (buildRateLimitConfig as jest.Mock).mockReturnValueOnce({
        config: { enabled: false },
      });

      callAssembleWith();

      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('API proxy enabled: OpenAI=true, Anthropic=true'),
      );
    });
  });

  describe('filesystem write policy compatibility', () => {
    it('accepts DinD after strict security disables it', () => {
      mockBuildConfigOnce({
        legacySecurity: false,
        enableDind: true,
        filesystemAllowWrite: ['/workspace'],
      });

      expect(callAssembleWith().enableDind).toBe(false);
    });

    it('rejects DinD when legacy security leaves it enabled', () => {
      mockBuildConfigOnce({
        legacySecurity: true,
        enableDind: true,
        filesystemAllowWrite: ['/workspace'],
      });

      expect(() => callAssembleWith()).toThrow('process.exit(1)');
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('filesystem.allowWrite cannot be combined with Docker-in-Docker access'),
      );
    });
  });

  describe('model policy config assembly handoff', () => {
    it('passes allowedModels and disallowedModels from logAndLimits into buildConfig', () => {
      const logAndLimits = {
        ...createMinimalLogAndLimits(),
        allowedModels: ['gpt-5.6-sol', 'claude-sonnet-*'],
        disallowedModels: ['gpt-4*'],
      };

      assembleAndValidateConfig(
        {},
        'echo test',
        logAndLimits,
        createMinimalNetworkOptions(),
        createMinimalAgentOptions(),
      );

      const buildConfigArgs = (buildConfig as jest.Mock).mock.calls[0][0];
      expect(buildConfigArgs.allowedModels).toEqual(['gpt-5.6-sol', 'claude-sonnet-*']);
      expect(buildConfigArgs.disallowedModels).toEqual(['gpt-4*']);
    });
  });
});
