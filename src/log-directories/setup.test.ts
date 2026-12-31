import * as fs from 'fs';
import { MCP_LOGS_MAX_AGE_MS, prepareLogDirectories } from '../log-directory-setup';
import { logger } from '../logger';

jest.mock('fs');
jest.mock('../host-env', () => ({
  getSafeHostUid: () => '1001',
  getSafeHostGid: () => '1002',
}));
jest.mock('../logger', () => ({ logger: { debug: jest.fn(), warn: jest.fn() } }));

const paths = {
  agentLogs: '/work/agent',
  sessionState: '/work/session',
  squidLogs: '/work/squid',
  apiProxyLogs: '/work/api',
  cliProxyLogs: '/work/cli',
  routerLogs: '/work/router',
};
const mcp = '/tmp/gh-aw/mcp-logs';

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(fs.lstatSync).mockReturnValue({ isSymbolicLink: () => false } as fs.Stats);
  jest.mocked(fs.statSync).mockReturnValue({
    isDirectory: () => true,
    mtimeMs: Date.now() - MCP_LOGS_MAX_AGE_MS - 1,
  } as fs.Stats);
  jest.mocked(fs.readdirSync).mockReturnValue([]);
});

it('prepares directories in order and chmods new proxy directories including shared mirrors', () => {
  jest.mocked(fs.mkdirSync).mockReturnValue('/work');
  prepareLogDirectories(paths, '/tmp');

  const proxies = ['/work/api', '/tmp/work/api', '/tmp/work/cli', '/work/cli'];
  expect(jest.mocked(fs.mkdirSync).mock.calls.map(([dir]) => dir)).toEqual([
    paths.agentLogs, paths.sessionState, paths.squidLogs, ...proxies, mcp,
  ]);
  expect(fs.mkdirSync).toHaveBeenCalledWith(paths.squidLogs, { recursive: true, mode: 0o755 });
  expect(jest.mocked(fs.chmodSync).mock.calls).toEqual([...proxies, mcp].map(dir => [dir, 0o777]));
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(
    'token-usage.jsonl will be written to /tmp/work/api (not /work/api)',
  ));
});

it('retries ownership on existing directories but only changes Squid fallback and MCP modes', () => {
  jest.mocked(fs.chownSync).mockImplementation(() => { throw new Error('not root'); });
  prepareLogDirectories(paths);

  expect(jest.mocked(fs.chownSync).mock.calls).toEqual([
    [paths.agentLogs, 1001, 1002], [paths.sessionState, 1001, 1002], [paths.squidLogs, 13, 13],
  ]);
  expect(jest.mocked(fs.chmodSync).mock.calls).toEqual([[paths.squidLogs, 0o777], [mcp, 0o777]]);
  expect(logger.warn).not.toHaveBeenCalled();
});

it.each(['EPERM', 'EROFS'])('still prunes stale MCP directories after %s on existing logs', code => {
  jest.mocked(fs.chmodSync).mockImplementation(() => { throw Object.assign(new Error(), { code }); });
  (fs.readdirSync as jest.Mock).mockReturnValue([{ name: 'old', isDirectory: () => true }]);

  prepareLogDirectories(paths);
  expect(fs.rmSync).toHaveBeenCalledWith(`${mcp}/old`, { recursive: true, force: true });
});

it('propagates unexpected chmod errors on existing MCP logs before pruning', () => {
  jest.mocked(fs.chmodSync).mockImplementation(() => { throw new Error('unexpected'); });
  expect(() => prepareLogDirectories(paths)).toThrow('unexpected');
  expect(fs.readdirSync).not.toHaveBeenCalled();
});
