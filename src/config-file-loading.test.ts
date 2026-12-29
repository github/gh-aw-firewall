import * as fs from 'fs';
import * as path from 'path';
import { useTempDir } from './test-helpers/docker-test-fixtures.test-utils';
import { loadAwfFileConfig } from './config-file';

describe('loadAwfFileConfig', () => {
  const { getDir } = useTempDir('awf-config-file-test-', null);
  let testDir: string;

  beforeEach(() => {
    testDir = getDir();
  });

  it('loads JSON config files', () => {
    const filePath = path.join(testDir, 'awf.json');
    fs.writeFileSync(filePath, JSON.stringify({ logging: { logLevel: 'debug' } }));

    const result = loadAwfFileConfig(filePath);

    expect(result.logging?.logLevel).toBe('debug');
  });

  it('loads YAML config files', () => {
    const filePath = path.join(testDir, 'awf.yaml');
    fs.writeFileSync(filePath, 'network:\n  allowDomains:\n    - github.com\n');

    const result = loadAwfFileConfig(filePath);

    expect(result.network?.allowDomains).toEqual(['github.com']);
  });

  it('loads YML config files', () => {
    const filePath = path.join(testDir, 'awf.yml');
    fs.writeFileSync(filePath, 'logging:\n  logLevel: warn\n');

    const result = loadAwfFileConfig(filePath);

    expect(result.logging?.logLevel).toBe('warn');
  });

  it('loads config from stdin when path is "-"', () => {
    const result = loadAwfFileConfig('-', () => '{"network":{"allowDomains":["github.com"]}}');

    expect(result.network?.allowDomains).toEqual(['github.com']);
  });

  it('loads YAML from stdin when JSON parse fails', () => {
    const yamlContent = 'network:\n  allowDomains:\n    - example.com\n';
    const result = loadAwfFileConfig('-', () => yamlContent);

    expect(result.network?.allowDomains).toEqual(['example.com']);
  });

  it.each<[string, string, string, number]>([
    ['JSON file', 'awf.json', JSON.stringify({ apiProxy: { maxAiCredits: '20K' }, logging: { logLevel: 'debug' } }), 20_000],
    ['YAML file', 'awf.yaml', 'apiProxy:\n  maxAiCredits: 100m\nlogging:\n  logLevel: debug\n', 100_000_000],
  ])('normalizes suffixed maxAiCredits from %s', (_input, fileName, contents, expected) => {
    const filePath = path.join(testDir, fileName);
    fs.writeFileSync(filePath, contents);

    expect(loadAwfFileConfig(filePath)).toEqual({
      apiProxy: { maxAiCredits: expected },
      logging: { logLevel: 'debug' },
    });
  });

  it.each<[string, number]>([
    ['{"apiProxy":{"maxAiCredits":"20k"}}', 20_000],
    ['apiProxy:\n  maxAiCredits: 100M\n', 100_000_000],
  ])('normalizes suffixed maxAiCredits from stdin', (contents, expected) => {
    expect(loadAwfFileConfig('-', () => contents).apiProxy?.maxAiCredits).toBe(expected);
  });

  it('reports an actionable error for an overflowing maxAiCredits suffix from stdin', () => {
    expect(() => loadAwfFileConfig('-', () => '{"apiProxy":{"maxAiCredits":"10000000000000000M"}}'))
      .toThrow('maxAiCredits must resolve to a positive safe integer');
  });

  it('loads extensionless config file as JSON', () => {
    const filePath = path.join(testDir, 'awfconfig');
    fs.writeFileSync(filePath, JSON.stringify({ logging: { logLevel: 'error' } }));

    const result = loadAwfFileConfig(filePath);

    expect(result.logging?.logLevel).toBe('error');
  });

  it('loads extensionless config file as YAML when JSON fails', () => {
    const filePath = path.join(testDir, 'awfconfig');
    fs.writeFileSync(filePath, 'logging:\n  logLevel: info\n');

    const result = loadAwfFileConfig(filePath);

    expect(result.logging?.logLevel).toBe('info');
  });

  it('throws helpful validation errors', () => {
    const filePath = path.join(testDir, 'awf.json');
    fs.writeFileSync(filePath, JSON.stringify({ container: { agentTimeout: -1 } }));

    expect(() => loadAwfFileConfig(filePath)).toThrow('config.container.agentTimeout must be a positive integer');
  });

  it('throws on invalid JSON file', () => {
    const filePath = path.join(testDir, 'awf.json');
    fs.writeFileSync(filePath, '{invalid json}');

    expect(() => loadAwfFileConfig(filePath)).toThrow('Failed to parse AWF config from');
  });

  it('rejects YAML in a JSON file while accepting it in a YAML file', () => {
    const yamlContent = 'logging:\n  logLevel: debug\n';
    const yamlPath = path.join(testDir, 'awf.yaml');
    const jsonPath = path.join(testDir, 'awf.json');
    fs.writeFileSync(yamlPath, yamlContent);
    fs.writeFileSync(jsonPath, yamlContent);

    expect(loadAwfFileConfig(yamlPath).logging?.logLevel).toBe('debug');
    expect(() => loadAwfFileConfig(jsonPath)).toThrow(`Failed to parse AWF config from ${jsonPath}:`);
  });

  it('reports the source and syntax error for an invalid YAML file', () => {
    const filePath = path.join(testDir, 'awf.yaml');
    fs.writeFileSync(filePath, ': invalid yaml\n  bad indent:\n');

    expect(() => loadAwfFileConfig(filePath))
      .toThrow(`Failed to parse AWF config from ${filePath}: bad indentation of a mapping entry`);
  });

  it('includes path in validation error message', () => {
    const filePath = path.join(testDir, 'awf.json');
    fs.writeFileSync(filePath, JSON.stringify({ unknown: true }));

    expect(() => loadAwfFileConfig(filePath)).toThrow(`Invalid AWF config at ${filePath}`);
  });

  it('includes "stdin" in validation error message for stdin input', () => {
    expect(() => loadAwfFileConfig('-', () => '{"unknown": true}')).toThrow('Invalid AWF config at stdin');
  });
});
