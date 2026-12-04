import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadAwfConfig } from './config-file';
import { applyConfigFilePrecedence } from './commands/preflight';
import { logger } from './logger';

describe('AWF_CONFIG', () => {
  const originalEnv = process.env;
  let testDir: string;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.AWF_CONFIG;
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-config-env-test-'));
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('loads JSON text with escaped quotes, backslashes, newlines, and Unicode', () => {
    process.env.AWF_CONFIG = String.raw`{"container":{"workDir":"/tmp/awf \"quoted\" \\ path\nline \u263a"}}`;

    expect(loadAwfConfig()?.container?.workDir).toBe('/tmp/awf "quoted" \\ path\nline ☺');
  });

  it('uses the shared normalization and configuration mapping', () => {
    process.env.AWF_CONFIG = JSON.stringify({
      network: { allowDomains: ['github.com', 'example.com'] },
      apiProxy: { maxAiCredits: '20K' },
      container: { pidsLimit: 256 },
      logging: { logLevel: 'debug' },
    });
    const options = {};

    applyConfigFilePrecedence(options, () => 'default');

    expect(options).toEqual({
      allowDomains: 'github.com,example.com',
      maxAiCredits: 20_000,
      pidsLimit: '256',
      logLevel: 'debug',
    });
  });

  it.each([undefined, '', ' \t\r\n'])('ignores absent or empty input: %p', value => {
    if (value !== undefined) process.env.AWF_CONFIG = value;
    const options = { logLevel: 'info' };
    const readFile = jest.spyOn(fs, 'readFileSync');

    expect(loadAwfConfig()).toBeUndefined();
    applyConfigFilePrecedence(options, () => 'default');

    expect(options).toEqual({ logLevel: 'info' });
    expect(readFile).not.toHaveBeenCalled();
  });

  it('preserves explicit CLI flags and their aliases', () => {
    process.env.AWF_CONFIG = JSON.stringify({
      network: { allowDomains: ['example.com'] },
      logging: { logLevel: 'debug' },
      apiProxy: { steering: { budget: false } },
    });
    const options = { allowDomains: 'github.com', steeringBudget: true };

    applyConfigFilePrecedence(options, name =>
      ['allowDomains', 'enableTokenSteering'].includes(name) ? 'cli' : 'default');

    expect(options).toEqual({
      allowDomains: 'github.com',
      steeringBudget: true,
      logLevel: 'debug',
    });
  });

  it.each([
    ['awf.json', '{"logging":{"logLevel":"warn"}}'],
    ['awf.yaml', 'logging:\n  logLevel: warn\n'],
  ])('prefers an explicit %s file without parsing or merging AWF_CONFIG', (name, content) => {
    process.env.AWF_CONFIG = 'invalid JSON that must be ignored';
    const configPath = path.join(testDir, name);
    fs.writeFileSync(configPath, content);
    const options = { config: configPath };

    applyConfigFilePrecedence(options, () => 'default');

    expect(options).toEqual({ config: configPath, logLevel: 'warn' });
  });

  it('does not merge AWF_CONFIG into an explicit configuration document', () => {
    process.env.AWF_CONFIG = '{"network":{"allowDomains":["example.com"]}}';
    const configPath = path.join(testDir, 'awf.json');
    fs.writeFileSync(configPath, '{"logging":{"logLevel":"warn"}}');

    expect(loadAwfConfig(configPath)).toEqual({ logging: { logLevel: 'warn' } });
  });

  it('prefers explicit stdin input without parsing AWF_CONFIG', () => {
    process.env.AWF_CONFIG = 'invalid JSON that must be ignored';
    const readFile = jest.spyOn(fs, 'readFileSync')
      .mockReturnValueOnce('network:\n  allowDomains:\n    - github.com\n');
    const options = { config: '-' };

    applyConfigFilePrecedence(options, () => 'default');

    expect(readFile).toHaveBeenCalledWith(process.stdin.fd, 'utf8');
    expect(options).toEqual({ config: '-', allowDomains: 'github.com' });
  });

  it('does not fall back to AWF_CONFIG when the explicit file cannot be loaded', () => {
    process.env.AWF_CONFIG = '{}';

    expect(() => loadAwfConfig(path.join(testDir, 'missing.json'))).toThrow('ENOENT');
  });

  it.each([
    'private-config-marker',
    '{"logging":"private-config-marker",}',
    'logging:\n  logLevel: debug\n# private-config-marker',
    'eyJsb2dnaW5nIjp7ImxvZ0xldmVsIjoiZGVidWcifX0=',
  ])('rejects non-JSON input without echoing it: %p', content => {
    process.env.AWF_CONFIG = content;

    expect(() => loadAwfConfig()).toThrow(
      'Failed to parse AWF config from AWF_CONFIG environment variable: expected valid JSON');
    expect(() => loadAwfConfig()).not.toThrow('private-config-marker');
  });

  it.each([
    'null',
    '[]',
    '"private-config-marker"',
    '{"private-config-marker":true}',
    '{"logging":{"logLevel":"private-config-marker"}}',
    '{"network":{"allowDomains":"private-config-marker"}}',
    '{"container":{"agentTimeout":-1}}',
    '{"apiProxy":{"maxAiCredits":"private-config-marker"}}',
    '{"apiProxy":{"enableTokenSteering":true,"steering":{"budget":false}}}',
  ])('rejects schema-invalid or semantically invalid JSON without echoing it: %p', content => {
    process.env.AWF_CONFIG = content;

    expect(() => loadAwfConfig()).toThrow(
      'Invalid AWF config at AWF_CONFIG environment variable');
    expect(() => loadAwfConfig()).not.toThrow('private-config-marker');
  });

  it.each(['private-config-marker', '{"private-config-marker":true}'])(
    'exits during preflight with a source-specific, content-free diagnostic',
    content => {
      process.env.AWF_CONFIG = content;
      const errorLog = jest.spyOn(logger, 'error').mockImplementation();
      const exit = jest.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit called');
      });

      expect(() => applyConfigFilePrecedence({}, () => undefined)).toThrow('process.exit called');

      expect(exit).toHaveBeenCalledWith(1);
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('AWF_CONFIG environment variable'));
      expect(errorLog.mock.calls.flat().join(' ')).not.toContain('private-config-marker');
    });
});
