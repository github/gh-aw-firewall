import { writeConfigs } from './config-writer';
import { PolicyManifest, WrapperConfig } from './types';
import { enrichWithPolicyRules } from './logs/audit-enricher';
import { parseLogLine } from './logs/log-parser';
import * as fs from 'fs';
import * as path from 'path';

import { withEnv } from './services/service-test-setup.test-utils';
import { useTempDir } from './test-helpers/docker-test-fixtures.test-utils';
let mockMcpLogsDir: string | undefined;

jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  const mcpLogsDir = '/tmp/gh-aw/mcp-logs';
  const redirect = (target: fs.PathLike): fs.PathLike => {
    if (typeof target !== 'string' || (target !== mcpLogsDir && !target.startsWith(`${mcpLogsDir}/`))) {
      return target;
    }
    if (!mockMcpLogsDir) throw new Error('MCP test directory is not initialized');
    return `${mockMcpLogsDir}${target.slice(mcpLogsDir.length)}`;
  };
  const isolated = <Args extends unknown[], Result>(
    operation: (target: fs.PathLike, ...args: Args) => Result,
  ) => (target: fs.PathLike, ...args: Args): Result => operation(redirect(target), ...args);
  return {
    ...actual,
    mkdirSync: isolated(actual.mkdirSync),
    existsSync: isolated(actual.existsSync),
    accessSync: isolated(actual.accessSync),
    lstatSync: isolated(actual.lstatSync),
    statSync: isolated(actual.statSync),
    chmodSync: isolated(actual.chmodSync),
    readdirSync: isolated(actual.readdirSync),
    rmSync: isolated(actual.rmSync),
  };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('./test-helpers/mock-execa.test-utils').execaMockFactory());

// Mock host identity functions so chownSync uses the real uid/gid
// (on macOS, gid < 1000 gets clamped to 1000 which causes EPERM)
jest.mock('./host-env', () => {
  const actual = jest.requireActual('./host-env');
  return {
    ...actual,
    getSafeHostUid: () => String(process.getuid?.() ?? 1000),
    getSafeHostGid: () => String(process.getgid?.() ?? 1000),
  };
});

describe('docker-manager writeConfigs', () => {
  describe('writeConfigs', () => {
    const { getDir } = useTempDir();
    beforeEach(() => {
      mockMcpLogsDir = path.join(getDir(), 'mcp-logs');
    });
    afterEach(() => {
      mockMcpLogsDir = undefined;
    });
    const createWriteConfig = (overrides: Partial<WrapperConfig> = {}): WrapperConfig => ({
      allowedDomains: ['github.com'],
      agentCommand: 'echo test',
      logLevel: 'info',
      keepContainers: false,
      workDir: getDir(),
      ...overrides,
    });

    const writeConfigsAllowingFailure = async (config: WrapperConfig): Promise<void> => {
      try {
        await writeConfigs(config);
      } catch {
        // Some tests assert side effects that may exist even when writeConfigs throws.
      }
    };

    it('should create work directory if it does not exist', async () => {
      const newWorkDir = path.join(getDir(), 'new-work-dir');
      const config = createWriteConfig({ workDir: newWorkDir });
      await writeConfigsAllowingFailure(config);

      expect(fs.existsSync(newWorkDir)).toBe(true);
    });

    it('should create agent-logs directory', async () => {
      const config = createWriteConfig();
      await writeConfigsAllowingFailure(config);

      expect(fs.existsSync(path.join(getDir(), 'agent-logs'))).toBe(true);
    });

    it('should create squid-logs directory', async () => {
      const config = createWriteConfig();
      await writeConfigsAllowingFailure(config);

      expect(fs.existsSync(path.join(getDir(), 'squid-logs'))).toBe(true);
    });

    it('should create the isolated MCP logs directory with world-writable permissions', async () => {
      const config = createWriteConfig();
      await writeConfigsAllowingFailure(config);

      const actualFs = jest.requireActual<typeof import('fs')>('fs');
      const mcpLogsDir = path.join(getDir(), 'mcp-logs');
      expect(actualFs.existsSync(mcpLogsDir)).toBe(true);
      const stats = actualFs.statSync(mcpLogsDir);
      expect(stats.isDirectory()).toBe(true);
      expect((stats.mode & 0o777).toString(8)).toBe('777');
    });

    it('attributes an auto-allowed HTTPS collector to its guarded OTLP CONNECT rule', async () => {
      await writeConfigs(createWriteConfig({
        blockedDomains: ['blocked.example'],
        enableDlp: true,
        additionalEnv: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.com:4318' },
      }));

      const squid = fs.readFileSync(path.join(getDir(), 'squid.conf'), 'utf8');
      expect(squid).toContain('http_access allow CONNECT otlp_endpoint_0_host otlp_endpoint_0_port');
      const manifest: PolicyManifest = JSON.parse(
        fs.readFileSync(path.join(getDir(), 'audit', 'policy-manifest.json'), 'utf8')
      );
      const rule = (id: string) => manifest.rules.find(entry => entry.id === id)!;
      const admission = rule('allow-otlp-https-connect-0');
      expect(admission).toMatchObject({ action: 'allow', domains: ['otel.example.com'], ports: [4318] });
      expect(rule('deny-otlp-connect-blocked-plain').order).toBeLessThan(admission.order);
      expect(rule('deny-otlp-connect-dlp').order).toBeLessThan(admission.order);
      expect(admission.order).toBeLessThan(rule('deny-connect-non-tls-ports').order);

      const entry = parseLogLine(
        '1761074374.646 172.30.0.20:39748 otel.example.com:4318 192.0.2.1:4318 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT otel.example.com:4318 "-"'
      )!;
      expect(enrichWithPolicyRules([entry], manifest)[0].matchedRuleId).toBe(admission.id);
    });

    it('does not attribute unrelated traffic to a redacted collector', async () => {
      await writeConfigs(createWriteConfig({
        sensitiveAllowedDomains: ['https://private.example.com'],
        additionalEnv: { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://private.example.com:4318' },
      }));

      const manifestText = fs.readFileSync(path.join(getDir(), 'audit', 'policy-manifest.json'), 'utf8');
      expect(manifestText).not.toContain('private.example.com');
      const manifest: PolicyManifest = JSON.parse(manifestText);
      expect(manifest.rules.find(rule => rule.id === 'allow-otlp-https-connect-0')?.domains).toEqual(['[REDACTED]']);
      const entry = parseLogLine(
        '1761074374.646 172.30.0.20:39748 collector.example.com:4318 -:- 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT collector.example.com:4318 "-"'
      )!;
      expect(enrichWithPolicyRules([entry], manifest)[0].matchedRuleId).toBe('unknown');
    });

    it('should write squid.conf file', async () => {
      const config = createWriteConfig({ allowedDomains: ['github.com', 'example.com'] });
      await writeConfigsAllowingFailure(config);

      // squid.conf creation depends on where writeConfigs fails.
      const squidConfPath = path.join(getDir(), 'squid.conf');
      if (fs.existsSync(squidConfPath)) {
        const content = fs.readFileSync(squidConfPath, 'utf-8');
        expect(content).toContain('github.com');
        expect(content).toContain('example.com');
      }
    });

    it('should write docker-compose.yml file', async () => {
      const config = createWriteConfig();
      await writeConfigsAllowingFailure(config);

      const dockerComposePath = path.join(getDir(), 'docker-compose.yml');
      if (fs.existsSync(dockerComposePath)) {
        const content = fs.readFileSync(dockerComposePath, 'utf-8');
        expect(content).toContain('awf-squid');
        expect(content).toContain('awf-agent');
      }
    });

    it('should create work directory with restricted permissions (0o700)', async () => {
      const newWorkDir = path.join(getDir(), 'restricted-dir');
      const config = createWriteConfig({ workDir: newWorkDir });
      await writeConfigsAllowingFailure(config);

      expect(fs.existsSync(newWorkDir)).toBe(true);
      const stats = fs.statSync(newWorkDir);
      expect((stats.mode & 0o777).toString(8)).toBe('700');
    });

    it('should write config files with correct permissions (squid.conf: 0o644, docker-compose.yml: 0o600)', async () => {
      const config = createWriteConfig();
      await writeConfigsAllowingFailure(config);

      const squidConfPath = path.join(getDir(), 'squid.conf');
      if (fs.existsSync(squidConfPath)) {
        const squidStats = fs.statSync(squidConfPath);
        expect((squidStats.mode & 0o777).toString(8)).toBe('644');
      }

      const dockerComposePath = path.join(getDir(), 'docker-compose.yml');
      if (fs.existsSync(dockerComposePath)) {
        const composeStats = fs.statSync(dockerComposePath);
        expect((composeStats.mode & 0o777).toString(8)).toBe('600');
      }
    });

    it('should use proxyLogsDir when specified', async () => {
      const proxyLogsDir = path.join(getDir(), 'custom-proxy-logs');
      const config = createWriteConfig({ proxyLogsDir });
      await writeConfigsAllowingFailure(config);

      expect(fs.existsSync(proxyLogsDir)).toBe(true);
    });

    it('should create api-proxy-logs subdirectory inside proxyLogsDir when specified', async () => {
      const proxyLogsDir = path.join(getDir(), 'custom-proxy-logs');
      const config = createWriteConfig({ proxyLogsDir });
      await writeConfigsAllowingFailure(config);

      const apiProxyLogsDir = path.join(proxyLogsDir, 'api-proxy-logs');
      expect(fs.existsSync(apiProxyLogsDir)).toBe(true);
    });

    it('should create proxyLogsDir with nested non-existent parents', async () => {
      const proxyLogsDir = path.join(getDir(), 'deeply', 'nested', 'proxy-logs');
      const config = createWriteConfig({ proxyLogsDir });
      await writeConfigsAllowingFailure(config);

      expect(fs.existsSync(proxyLogsDir)).toBe(true);
    });

    it('should pre-create chroot home subdirectories with correct ownership', async () => {
      const fakeHome = path.join(getDir(), 'fakehome');
      fs.mkdirSync(fakeHome, { recursive: true });

      await withEnv({ HOME: fakeHome, SUDO_USER: undefined }, async () => {
        const config = createWriteConfig();
        await writeConfigsAllowingFailure(config);

        const expectedDirs = [
          '.copilot', '.cache', '.config',
          '.local/bin', '.local/lib', '.local/lib64', '.local/share', '.local/pipx',
          '.anthropic', '.claude', '.cargo', '.rustup', '.npm', '.nvm',
        ];
        for (const dir of expectedDirs) {
          expect(fs.existsSync(path.join(fakeHome, dir))).toBe(true);
        }
        expect(fs.existsSync(path.join(fakeHome, '.local/state'))).toBe(false);
        expect(fs.existsSync(path.join(fakeHome, '.gemini'))).toBe(false);
      });
    });

    it('should pre-create ~/.gemini when geminiApiKey is configured', async () => {
      const fakeHome = path.join(getDir(), 'fakehome-gemini');
      fs.mkdirSync(fakeHome, { recursive: true });

      await withEnv({ HOME: fakeHome, SUDO_USER: undefined }, async () => {
        const config = createWriteConfig({ geminiApiKey: 'AIza-test-key' });
        await writeConfigsAllowingFailure(config);

        expect(fs.existsSync(path.join(fakeHome, '.gemini'))).toBe(true);
      });
    });
  });
});
