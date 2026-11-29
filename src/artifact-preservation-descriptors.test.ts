// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('./test-helpers/mock-execa.test-utils').execaMockFactory());
jest.mock('os', () => ({
  ...jest.requireActual<typeof import('os')>('os'),
  tmpdir: jest.fn(),
}));
jest.mock('fs', () => {
  const real = jest.requireActual<typeof import('fs')>('fs');
  return { ...real, renameSync: jest.fn(real.renameSync) };
});
jest.mock('./artifact-permissions', () => ({
  ...jest.requireActual<typeof import('./artifact-permissions')>('./artifact-permissions'),
  fixArtifactPermissionsForRootless: jest.fn().mockReturnValue(true),
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { preserveCleanupArtifacts } from './artifact-preservation';
import { fixArtifactPermissionsForRootless } from './artifact-permissions';
import { logger } from './logger';
import { mockExecaSync } from './test-helpers/mock-execa.test-utils';

describe('artifact preservation category rules', () => {
  let scratch: string;
  let workDir: string;
  let destinations: string;
  let info: jest.SpyInstance;
  const extraCleanup: string[] = [];
  const workCategories = [
    ['agent-logs', 'awf-agent-logs', 'Agent logs'],
    ['agent-session-state', 'awf-agent-session-state', 'Agent session state'],
    ['api-proxy-logs', 'api-proxy-logs', 'API proxy logs'],
    ['router-logs', 'router-logs', 'Router logs'],
    ['cli-proxy-logs', 'cli-proxy-logs', 'CLI proxy logs'],
    ['squid-logs', 'squid-logs', 'Squid logs'],
    ['audit', 'awf-audit', 'Audit artifacts'],
    ['diagnostics', 'awf-diagnostics', 'Diagnostic logs'],
  ] as const;

  function writeLog(directory: string): void {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'out.log'), directory);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(fs.renameSync).mockImplementation(jest.requireActual<typeof fs>('fs').renameSync);
    mockExecaSync.mockReturnValue({ stdout: '', stderr: '', exitCode: 0 });
    const systemTmpDir = jest.requireActual<typeof os>('os').tmpdir();
    scratch = fs.mkdtempSync(path.join(systemTmpDir, 'awf-preservation-rules-'));
    workDir = path.join(scratch, 'awf-run');
    destinations = path.join(scratch, 'preserved');
    fs.mkdirSync(workDir);
    fs.mkdirSync(destinations);
    jest.mocked(os.tmpdir).mockReturnValue(destinations);
    info = jest.spyOn(logger, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    info.mockRestore();
    for (const directory of [scratch, ...extraCleanup.splice(0)]) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('preserves default destinations in order and repairs only Squid, audit, and diagnostics', () => {
    for (const [subdir] of workCategories) writeLog(path.join(workDir, subdir));

    preserveCleanupArtifacts(workDir);
    fs.rmSync(workDir, { recursive: true });

    for (const [subdir, baseName] of workCategories) {
      expect(fs.readFileSync(path.join(destinations, `${baseName}-run`, 'out.log'), 'utf8'))
        .toBe(path.join(workDir, subdir));
    }
    expect(info.mock.calls.map(([message]) => message)).toEqual(
      workCategories.map(([, baseName, label]) =>
        `${label} preserved at: ${path.join(destinations, `${baseName}-run`)}`),
    );
    expect(mockExecaSync.mock.calls).toEqual([
      ['chmod', ['-R', 'a+rX', path.join(destinations, 'squid-logs-run')]],
      ['chmod', ['-R', 'a+rX', path.join(destinations, 'awf-audit-run')]],
      ['chmod', ['-R', 'a+rX', path.join(destinations, 'awf-diagnostics-run')]],
    ]);
  });

  it.each(['missing', 'empty'])('skips %s work-directory artifacts', (state) => {
    if (state === 'empty') {
      for (const [subdir] of workCategories) fs.mkdirSync(path.join(workDir, subdir));
    }

    preserveCleanupArtifacts(workDir);

    expect(fs.readdirSync(destinations)).toEqual([]);
    expect(fs.renameSync).not.toHaveBeenCalled();
    expect(mockExecaSync).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it.each([undefined, '/host', '/tmp'])(
    'uses the correct raw and runner-visible runtime paths with prefix %s',
    (dockerHostPathPrefix) => {
      const proxyLogsDir = fs.mkdtempSync(path.join('/var/tmp', 'awf-preservation-runtime-'));
      extraCleanup.push(proxyLogsDir);
      const runnerLogsDir = dockerHostPathPrefix === '/tmp'
        ? path.join('/tmp', proxyLogsDir) : proxyLogsDir;
      if (runnerLogsDir !== proxyLogsDir) extraCleanup.push(runnerLogsDir);
      for (const root of new Set([proxyLogsDir, runnerLogsDir])) {
        writeLog(root);
        for (const subdir of ['api-proxy-logs', 'cli-proxy-logs', 'router-logs', 'enclave-startup']) {
          writeLog(path.join(root, subdir));
        }
      }
      const sessionStateDir = path.join(proxyLogsDir, 'session-state');
      const auditDir = path.join(proxyLogsDir, 'audit');
      writeLog(sessionStateDir);
      writeLog(auditDir);
      writeLog(path.join(workDir, 'diagnostics'));
      for (const [subdir] of workCategories.slice(0, 6)) writeLog(path.join(workDir, subdir));

      preserveCleanupArtifacts(workDir, { proxyLogsDir, sessionStateDir, auditDir, dockerHostPathPrefix });

      expect(info).toHaveBeenCalledWith(`Agent logs preserved at: ${path.join(destinations, 'awf-agent-logs-run')}`);
      expect(info).toHaveBeenCalledWith(`Agent session state available at: ${sessionStateDir}`);
      expect(info).toHaveBeenCalledWith(`API proxy logs available at: ${path.join(runnerLogsDir, 'api-proxy-logs')}`);
      expect(info).toHaveBeenCalledWith(`Router logs available at: ${path.join(proxyLogsDir, 'router-logs')}`);
      expect(info).toHaveBeenCalledWith(`CLI proxy logs available at: ${path.join(runnerLogsDir, 'cli-proxy-logs')}`);
      expect(info).toHaveBeenCalledWith(`Squid logs available at: ${runnerLogsDir}`);
      expect(info).toHaveBeenCalledWith(`Audit artifacts available at: ${auditDir}`);
      expect(info).toHaveBeenCalledWith(`Diagnostic logs available at: ${path.join(auditDir, 'diagnostics')}`);
      const startupMessage = `Host enclave startup diagnostics available at: ${path.join(proxyLogsDir, 'enclave-startup')}`;
      if (dockerHostPathPrefix === '/tmp') expect(info).toHaveBeenCalledWith(startupMessage);
      else expect(info).not.toHaveBeenCalledWith(startupMessage);
      expect(mockExecaSync.mock.calls).toEqual([
        ['chmod', ['-R', 'a+rX', sessionStateDir]],
        ['chmod', ['-R', 'a+rX', path.join(runnerLogsDir, 'cli-proxy-logs')]],
        ['chmod', ['a+rX', runnerLogsDir]],
        ['chmod', ['a+rX', path.join(runnerLogsDir, 'out.log')]],
        ['chmod', ['-R', 'a+rX', auditDir]],
        ['chmod', ['-R', 'a+rX', path.join(auditDir, 'diagnostics')]],
      ]);
      for (const [subdir] of workCategories.slice(1, 6)) {
        expect(fs.existsSync(path.join(workDir, subdir, 'out.log'))).toBe(true);
      }
      expect(jest.mocked(fixArtifactPermissionsForRootless).mock.calls[0][0])
        .toEqual([auditDir, sessionStateDir]);
      expect(jest.mocked(fixArtifactPermissionsForRootless).mock.invocationCallOrder[0])
        .toBeGreaterThan(info.mock.invocationCallOrder[info.mock.calls.length - 1]);
    },
  );

  it('does not fall back to work directories when configured runtime directories are missing', () => {
    for (const [subdir] of workCategories.slice(1, 6)) writeLog(path.join(workDir, subdir));
    const proxyLogsDir = path.join(scratch, 'missing-logs');
    const sessionStateDir = path.join(scratch, 'missing-state');

    preserveCleanupArtifacts(workDir, { proxyLogsDir, sessionStateDir });

    expect(fs.readdirSync(destinations)).toEqual([]);
    expect(mockExecaSync).not.toHaveBeenCalled();
    for (const [subdir] of workCategories.slice(1, 6)) {
      expect(fs.existsSync(path.join(workDir, subdir, 'out.log'))).toBe(true);
    }
  });

  it('continues preserving later categories after an agent log rename fails', () => {
    writeLog(path.join(workDir, 'agent-logs'));
    writeLog(path.join(workDir, 'api-proxy-logs'));
    jest.mocked(fs.renameSync).mockImplementationOnce(() => {
      throw new Error('EXDEV');
    });

    expect(() => preserveCleanupArtifacts(workDir)).not.toThrow();

    expect(fs.existsSync(path.join(workDir, 'agent-logs', 'out.log'))).toBe(true);
    expect(fs.existsSync(path.join(destinations, 'api-proxy-logs-run', 'out.log'))).toBe(true);
    expect(jest.mocked(fixArtifactPermissionsForRootless)).toHaveBeenCalledTimes(1);
  });
});
