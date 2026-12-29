/**
 * Tests for log-aggregator module
 */

import { loadAllLogs, loadAndAggregate, logAggregatorTestHelpers } from './log-aggregator';
import { ParsedLogEntry, LogSource } from '../types';
import { createLogEntry, createRawLogLine } from './log-test-fixtures.test-utils';
import execa from 'execa';
import * as fs from 'fs';

const { aggregateLogs } = logAggregatorTestHelpers;

// Mock dependencies
jest.mock('execa');
jest.mock('fs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('../logger', () => require('../test-helpers/mock-logger.test-utils').loggerMockFactory());

const mockedExeca = execa as jest.MockedFunction<typeof execa>;
const mockedFs = fs as jest.Mocked<typeof fs>;

describe('log-aggregator', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('aggregateLogs', () => {
    /** Returns a pair of valid CONNECT tunnel entries used across filtering tests. */
    function validTunnelEntries(): ParsedLogEntry[] {
      return [
        createLogEntry({ domain: 'github.com', url: 'github.com:443', isAllowed: true }),
        createLogEntry({ domain: 'npmjs.org', url: 'npmjs.org:443', isAllowed: true }),
      ];
    }

    /** Returns a benign operational transaction-end-before-headers entry. */
    function transactionEndEntry(overrides: Partial<ParsedLogEntry> = {}): ParsedLogEntry {
      return createLogEntry({
        domain: '-',
        url: 'error:transaction-end-before-headers',
        decision: 'NONE_NONE:HIER_NONE',
        statusCode: 0,
        isAllowed: false,
        ...overrides,
      });
    }

    /** Asserts that stats reflect only the two valid tunnel entries (github.com + npmjs.org). */
    function expectOnlyValidTunnelStats(stats: ReturnType<typeof aggregateLogs>): void {
      expect(stats.totalRequests).toBe(2); // Only actual requests, not benign operational entries
      expect(stats.allowedRequests).toBe(2);
      expect(stats.deniedRequests).toBe(0);
      expect(stats.uniqueDomains).toBe(2);
      expect(stats.byDomain.has('github.com')).toBe(true);
      expect(stats.byDomain.has('npmjs.org')).toBe(true);
      expect(stats.byDomain.has('-')).toBe(false); // Filtered entry not in domain stats
    }

    it('should return empty stats for empty array', () => {
      const stats = aggregateLogs([]);

      expect(stats.totalRequests).toBe(0);
      expect(stats.allowedRequests).toBe(0);
      expect(stats.deniedRequests).toBe(0);
      expect(stats.uniqueDomains).toBe(0);
      expect(stats.byDomain.size).toBe(0);
      expect(stats.timeRange).toBeNull();
    });

    it('should count allowed and denied requests correctly', () => {
      const entries: ParsedLogEntry[] = [
        createLogEntry({ domain: 'github.com', isAllowed: true }),
        createLogEntry({ domain: 'github.com', isAllowed: true }),
        createLogEntry({ domain: 'evil.com', isAllowed: false }),
      ];

      const stats = aggregateLogs(entries);

      expect(stats.totalRequests).toBe(3);
      expect(stats.allowedRequests).toBe(2);
      expect(stats.deniedRequests).toBe(1);
    });

    it('should group by domain correctly', () => {
      const entries: ParsedLogEntry[] = [
        createLogEntry({ domain: 'github.com', isAllowed: true }),
        createLogEntry({ domain: 'github.com', isAllowed: true }),
        createLogEntry({ domain: 'github.com', isAllowed: false }),
        createLogEntry({ domain: 'npmjs.org', isAllowed: true }),
      ];

      const stats = aggregateLogs(entries);

      expect(stats.uniqueDomains).toBe(2);
      expect(stats.byDomain.get('github.com')).toEqual({
        domain: 'github.com',
        allowed: 2,
        denied: 1,
        total: 3,
      });
      expect(stats.byDomain.get('npmjs.org')).toEqual({
        domain: 'npmjs.org',
        allowed: 1,
        denied: 0,
        total: 1,
      });
    });

    it('should calculate time range correctly', () => {
      const entries: ParsedLogEntry[] = [
        createLogEntry({ timestamp: 1000.5 }),
        createLogEntry({ timestamp: 2000.5 }),
        createLogEntry({ timestamp: 1500.5 }),
      ];

      const stats = aggregateLogs(entries);

      expect(stats.timeRange).toEqual({
        start: 1000.5,
        end: 2000.5,
      });
    });

    it('should handle entries with missing domain', () => {
      const entries: ParsedLogEntry[] = [
        createLogEntry({ domain: '-', isAllowed: true }),
        createLogEntry({ domain: 'github.com', isAllowed: true }),
      ];

      const stats = aggregateLogs(entries);

      expect(stats.uniqueDomains).toBe(2);
      expect(stats.byDomain.has('-')).toBe(true);
      expect(stats.byDomain.has('github.com')).toBe(true);
    });

    it('should filter out transaction-end-before-headers entries', () => {
      const [first, second] = validTunnelEntries();
      const entries: ParsedLogEntry[] = [
        first,
        transactionEndEntry(),
        second,
      ];

      const stats = aggregateLogs(entries);

      expectOnlyValidTunnelStats(stats);
    });

    it('should filter out NONE_* Squid preflight entries', () => {
      const [first, second] = validTunnelEntries();
      const entries: ParsedLogEntry[] = [
        first,
        createLogEntry({
          domain: 'allowed.example.com',
          url: 'allowed.example.com:443',
          decision: 'NONE_NONE:HIER_NONE',
          statusCode: 0,
          isAllowed: false,
        }),
        second,
      ];

      const stats = aggregateLogs(entries);

      expectOnlyValidTunnelStats(stats);
    });

    it('should handle multiple transaction-end-before-headers entries', () => {
      const [first, second] = validTunnelEntries();
      const entries: ParsedLogEntry[] = [
        first,
        transactionEndEntry({ clientIp: '::1' }), // healthcheck from localhost
        second,
        transactionEndEntry({ clientIp: '172.30.0.20' }), // shutdown-time connection closure
      ];

      const stats = aggregateLogs(entries);

      expectOnlyValidTunnelStats(stats);
    });

    it('should filter out ssl_bump step1 and other NONE decision entries', () => {
      const [first, second] = validTunnelEntries();
      const entries: ParsedLogEntry[] = [
        first,
        createLogEntry({
          domain: 'github.com',
          url: 'github.com:443',
          decision: 'NONE_NONE:HIER_NONE',
          statusCode: 0,
          isAllowed: false,
        }),
        second,
        createLogEntry({
          domain: 'upstream-blocked.example',
          url: 'error:transaction-end-before-headers',
          decision: 'NONE_MISS:HIER_DIRECT',
          statusCode: 0,
          isAllowed: false,
        }),
      ];

      const stats = aggregateLogs(entries);

      expectOnlyValidTunnelStats(stats);
    });

    it('should still count time range from all entries including filtered ones', () => {
      const entries: ParsedLogEntry[] = [
        createLogEntry({ 
          timestamp: 1200.0,
          domain: 'github.com', 
          url: 'github.com:443',
          isAllowed: true 
        }),
        createLogEntry({ 
          timestamp: 1000.0,
          domain: '-', 
          url: 'error:transaction-end-before-headers',
          decision: 'NONE_NONE:HIER_NONE',
          statusCode: 0,
          isAllowed: false 
        }),
        createLogEntry({ 
          timestamp: 1800.0,
          domain: 'npmjs.org', 
          url: 'npmjs.org:443',
          isAllowed: true 
        }),
        transactionEndEntry({ timestamp: 2000.0 }),
      ];

      const stats = aggregateLogs(entries);

      // Time range should span all entries, even filtered ones
      expect(stats.timeRange).toEqual({
        start: 1000.0,
        end: 2000.0,
      });
      expectOnlyValidTunnelStats(stats);
    });
  });

  describe('loadAllLogs', () => {
    it('should load logs from a running container', async () => {
      const mockLogContent = [
        '1761074374.646 172.30.0.20:39748 api.github.com:443 140.82.114.22:443 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT api.github.com:443 "-"',
        '1761074375.123 172.30.0.20:39749 evil.com:443 -:- 1.1 CONNECT 403 TCP_DENIED:HIER_NONE evil.com:443 "curl/7.81.0"',
      ].join('\n');

      mockedExeca.mockResolvedValue({
        stdout: mockLogContent,
        stderr: '',
        exitCode: 0,
      } as never);

      const source: LogSource = {
        type: 'running',
        containerName: 'awf-squid',
      };

      const entries = await loadAllLogs(source);

      expect(entries).toHaveLength(2);
      expect(entries[0].domain).toBe('api.github.com');
      expect(entries[0].isAllowed).toBe(true);
      expect(entries[1].domain).toBe('evil.com');
      expect(entries[1].isAllowed).toBe(false);
    });

    it('should load logs from a file', async () => {
      const mockLogContent = [
        createRawLogLine(),
      ].join('\n');

      mockedFs.existsSync.mockReturnValue(true);
      mockedFs.readFileSync.mockReturnValue(mockLogContent);

      const source: LogSource = {
        type: 'preserved',
        path: '/tmp/squid-logs-123',
      };

      const entries = await loadAllLogs(source);

      expect(entries).toHaveLength(1);
      expect(entries[0].domain).toBe('api.github.com');
      expect(mockedFs.readFileSync).toHaveBeenCalledWith(
        '/tmp/squid-logs-123/access.log',
        'utf-8'
      );
    });

    it('should return empty array if file does not exist', async () => {
      mockedFs.existsSync.mockReturnValue(false);

      const source: LogSource = {
        type: 'preserved',
        path: '/tmp/squid-logs-missing',
      };

      const entries = await loadAllLogs(source);

      expect(entries).toHaveLength(0);
    });

    it('should return empty array if container command fails', async () => {
      mockedExeca.mockRejectedValue(new Error('Container not found'));

      const source: LogSource = {
        type: 'running',
        containerName: 'awf-squid',
      };

      const entries = await loadAllLogs(source);

      expect(entries).toHaveLength(0);
    });

    it('should skip unparseable lines', async () => {
      const mockLogContent = [
        createRawLogLine(),
        'invalid line that cannot be parsed',
        '',
        '1761074375.123 172.30.0.20:39749 npmjs.org:443 104.16.0.0:443 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT npmjs.org:443 "-"',
      ].join('\n');

      mockedFs.existsSync.mockReturnValue(true);
      mockedFs.readFileSync.mockReturnValue(mockLogContent);

      const source: LogSource = {
        type: 'preserved',
        path: '/tmp/squid-logs-123',
      };

      const entries = await loadAllLogs(source);

      expect(entries).toHaveLength(2);
      expect(entries[0].domain).toBe('api.github.com');
      expect(entries[1].domain).toBe('npmjs.org');
    });
  });

  describe('blocked domain aggregation', () => {
    it('should correctly aggregate multiple blocked domains', () => {
      const entries: ParsedLogEntry[] = [
        createLogEntry({ domain: 'evil.com', isAllowed: false, decision: 'TCP_DENIED:HIER_NONE', statusCode: 403 }),
        createLogEntry({ domain: 'malware.io', isAllowed: false, decision: 'TCP_DENIED:HIER_NONE', statusCode: 403 }),
        createLogEntry({ domain: 'evil.com', isAllowed: false, decision: 'TCP_DENIED:HIER_NONE', statusCode: 403 }),
      ];

      const stats = aggregateLogs(entries);

      expect(stats.totalRequests).toBe(3);
      expect(stats.allowedRequests).toBe(0);
      expect(stats.deniedRequests).toBe(3);
      expect(stats.uniqueDomains).toBe(2);
      expect(stats.byDomain.get('evil.com')).toEqual({
        domain: 'evil.com',
        allowed: 0,
        denied: 2,
        total: 2,
      });
      expect(stats.byDomain.get('malware.io')).toEqual({
        domain: 'malware.io',
        allowed: 0,
        denied: 1,
        total: 1,
      });
    });

    it('should correctly aggregate mixed allowed and denied for same domain', () => {
      const entries: ParsedLogEntry[] = [
        createLogEntry({ domain: 'github.com', isAllowed: true }),
        createLogEntry({ domain: 'github.com', isAllowed: false, decision: 'TCP_DENIED:HIER_NONE', statusCode: 403 }),
        createLogEntry({ domain: 'github.com', isAllowed: true }),
      ];

      const stats = aggregateLogs(entries);

      expect(stats.byDomain.get('github.com')).toEqual({
        domain: 'github.com',
        allowed: 2,
        denied: 1,
        total: 3,
      });
    });

    it('should handle only denied entries with no allowed entries', () => {
      const entries: ParsedLogEntry[] = [
        createLogEntry({ domain: 'blocked1.com', isAllowed: false }),
        createLogEntry({ domain: 'blocked2.com', isAllowed: false }),
      ];

      const stats = aggregateLogs(entries);

      expect(stats.totalRequests).toBe(2);
      expect(stats.allowedRequests).toBe(0);
      expect(stats.deniedRequests).toBe(2);
      expect(stats.uniqueDomains).toBe(2);
    });
  });

  describe('AWF-internal domain filtering', () => {
    it('should filter denied entries for AWF Docker network IPs', () => {
      const entries: ParsedLogEntry[] = [
        createLogEntry({ domain: 'github.com', isAllowed: true }),
        createLogEntry({ domain: '172.30.0.30', isAllowed: false, decision: 'TCP_DENIED:HIER_NONE', statusCode: 403 }),
        createLogEntry({ domain: '172.30.0.1', isAllowed: false, decision: 'TCP_DENIED:HIER_NONE', statusCode: 403 }),
      ];

      const stats = aggregateLogs(entries);

      expect(stats.totalRequests).toBe(1);
      expect(stats.allowedRequests).toBe(1);
      expect(stats.deniedRequests).toBe(0);
      expect(stats.byDomain.has('172.30.0.30')).toBe(false);
      expect(stats.byDomain.has('172.30.0.1')).toBe(false);
    });

    it('should filter denied entries for MCP Gateway hostname (awmgmcpg)', () => {
      const entries: ParsedLogEntry[] = [
        createLogEntry({ domain: 'github.com', isAllowed: true }),
        createLogEntry({ domain: 'awmgmcpg', isAllowed: false, decision: 'TCP_DENIED:HIER_NONE', statusCode: 403 }),
        createLogEntry({ domain: 'awmg-mcpg', isAllowed: false, decision: 'TCP_DENIED:HIER_NONE', statusCode: 403 }),
        createLogEntry({ domain: 'evil.com', isAllowed: false, decision: 'TCP_DENIED:HIER_NONE', statusCode: 403 }),
      ];

      const stats = aggregateLogs(entries);

      expect(stats.totalRequests).toBe(2); // github.com + evil.com
      expect(stats.allowedRequests).toBe(1);
      expect(stats.deniedRequests).toBe(1);
      expect(stats.byDomain.has('awmgmcpg')).toBe(false);
      expect(stats.byDomain.has('awmg-mcpg')).toBe(false);
      expect(stats.byDomain.has('evil.com')).toBe(true);
    });

    it('should not filter ALLOWED entries for internal domains (explicit allowlist)', () => {
      // When an operator explicitly adds a topology peer to the allowlist,
      // allowed traffic to that peer should still appear in stats.
      const entries: ParsedLogEntry[] = [
        createLogEntry({ domain: 'awmg-mcpg', isAllowed: true }),
      ];

      const stats = aggregateLogs(entries);

      // Allowed internal-domain traffic is NOT filtered — only denied entries are
      expect(stats.totalRequests).toBe(1);
      expect(stats.byDomain.has('awmg-mcpg')).toBe(true);
    });

    it('should still track time range from filtered internal-domain entries', () => {
      const entries: ParsedLogEntry[] = [
        createLogEntry({ timestamp: 1200.0, domain: 'github.com', isAllowed: true }),
        createLogEntry({ timestamp: 1000.0, domain: 'awmgmcpg', isAllowed: false, decision: 'TCP_DENIED:HIER_NONE', statusCode: 403 }),
        createLogEntry({ timestamp: 1800.0, domain: 'npmjs.org', isAllowed: true }),
        createLogEntry({ timestamp: 2000.0, domain: 'awmgmcpg', isAllowed: false, decision: 'TCP_DENIED:HIER_NONE', statusCode: 403 }),
      ];

      const stats = aggregateLogs(entries);

      // Time range includes all entries, even filtered ones
      expect(stats.timeRange).toEqual({ start: 1000.0, end: 2000.0 });
      // But filtered entries don't count toward requests
      expect(stats.totalRequests).toBe(2);
      expect(stats.allowedRequests).toBe(2);
      expect(stats.deniedRequests).toBe(0);
      expect(stats.byDomain.has('awmgmcpg')).toBe(false);
    });

    it('should produce zero deniedRequests when all blocked traffic is AWF-internal', () => {
      const entries: ParsedLogEntry[] = [
        createLogEntry({ domain: 'github.com', isAllowed: true }),
        createLogEntry({ domain: 'awmgmcpg', isAllowed: false, decision: 'TCP_DENIED:HIER_NONE', statusCode: 403 }),
        createLogEntry({ domain: '172.30.0.30', isAllowed: false, decision: 'TCP_DENIED:HIER_NONE', statusCode: 403 }),
      ];

      const stats = aggregateLogs(entries);

      expect(stats.deniedRequests).toBe(0);
      expect(stats.totalRequests).toBe(1);
    });
  });

  describe('loadAndAggregate', () => {
    it('should correctly detect blocked domains from real log lines', async () => {
      const mockLogContent = [
        '1761074374.646 172.30.0.20:39748 api.github.com:443 140.82.114.22:443 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT api.github.com:443 "-"',
        '1761074375.123 172.30.0.20:39749 evil.com:443 -:- 1.1 CONNECT 403 TCP_DENIED:HIER_NONE evil.com:443 "curl/7.81.0"',
        '1761074376.456 172.30.0.20:39750 malware.io:443 -:- 1.1 CONNECT 403 TCP_DENIED:HIER_NONE malware.io:443 "python-requests/2.28"',
        '1761074377.789 172.30.0.20:39751 npmjs.org:443 104.16.0.0:443 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT npmjs.org:443 "-"',
        '1761074378.012 172.30.0.20:39752 evil.com:443 -:- 1.1 CONNECT 403 TCP_DENIED:HIER_NONE evil.com:443 "curl/7.81.0"',
      ].join('\n');

      mockedFs.existsSync.mockReturnValue(true);
      mockedFs.readFileSync.mockReturnValue(mockLogContent);

      const source: LogSource = {
        type: 'preserved',
        path: '/tmp/squid-logs-blocked-test',
      };

      const stats = await loadAndAggregate(source);

      expect(stats.totalRequests).toBe(5);
      expect(stats.allowedRequests).toBe(2);
      expect(stats.deniedRequests).toBe(3);
      expect(stats.uniqueDomains).toBe(4);

      // Verify blocked domains are correctly identified
      const evilStats = stats.byDomain.get('evil.com');
      expect(evilStats).toBeDefined();
      expect(evilStats!.denied).toBe(2);
      expect(evilStats!.allowed).toBe(0);

      const malwareStats = stats.byDomain.get('malware.io');
      expect(malwareStats).toBeDefined();
      expect(malwareStats!.denied).toBe(1);
      expect(malwareStats!.allowed).toBe(0);

      // Verify allowed domains
      const githubStats = stats.byDomain.get('api.github.com');
      expect(githubStats).toBeDefined();
      expect(githubStats!.allowed).toBe(1);
      expect(githubStats!.denied).toBe(0);
    });

    it('distinguishes upstream HTTP 403 responses from Squid policy denials', async () => {
      const mockLogContent = [
        '1761074374.646 172.30.0.20:39748 example.com:80 93.184.216.34:80 1.1 GET 200 TCP_MISS:HIER_DIRECT http://example.com/ "-"',
        '1761074374.900 172.30.0.20:39748 example.com:80 93.184.216.34:80 1.1 GET 403 TCP_MISS:HIER_DIRECT http://example.com/private "-"',
        '1761074375.123 172.30.0.20:39749 blocked.com:80 -:- 1.1 GET 403 TCP_DENIED:HIER_NONE http://blocked.com/exfil "-"',
      ].join('\n');

      mockedFs.existsSync.mockReturnValue(true);
      mockedFs.readFileSync.mockReturnValue(mockLogContent);

      const source: LogSource = {
        type: 'preserved',
        path: '/tmp/squid-logs-http-blocked',
      };

      const stats = await loadAndAggregate(source);

      expect(stats.totalRequests).toBe(3);
      expect(stats.allowedRequests).toBe(2);
      expect(stats.deniedRequests).toBe(1);

      expect(stats.byDomain.get('example.com')).toEqual({ domain: 'example.com', allowed: 2, denied: 0, total: 2 });
      expect(stats.byDomain.get('blocked.com')).toEqual({ domain: 'blocked.com', allowed: 0, denied: 1, total: 1 });
    });

    it('should load and aggregate logs in one call', async () => {
      const mockLogContent = [
        createRawLogLine(),
        createRawLogLine({
          timestamp: 1761074375.123,
          clientPort: '39749',
        }),
        createRawLogLine({
          timestamp: 1761074376.456,
          clientPort: '39750',
          host: 'evil.com:443',
          destIp: '-',
          destPort: '-',
          statusCode: 403,
          decision: 'TCP_DENIED:HIER_NONE',
          url: 'evil.com:443',
          userAgent: 'curl/7.81.0',
        }),
      ].join('\n');

      mockedFs.existsSync.mockReturnValue(true);
      mockedFs.readFileSync.mockReturnValue(mockLogContent);

      const source: LogSource = {
        type: 'preserved',
        path: '/tmp/squid-logs-123',
      };

      const stats = await loadAndAggregate(source);

      expect(stats.totalRequests).toBe(3);
      expect(stats.allowedRequests).toBe(2);
      expect(stats.deniedRequests).toBe(1);
      expect(stats.uniqueDomains).toBe(2);
    });

    it('should include startup diagnostics when no access.log exists', async () => {
      const source: LogSource = {
        type: 'preserved',
        path: '/tmp/squid-logs-startup',
        hasAccessLog: false,
      };
      mockedFs.existsSync.mockImplementation((p) => (
        p === '/tmp/squid-logs-startup/awf-startup-error.json'
      ));
      mockedFs.readFileSync.mockReturnValue(JSON.stringify({
        timestamp: '2026-09-02T12:45:57.000Z',
        phase: 'startup',
        message: 'Refusing to use symlink as bind mountpoint: /usr/local/bin/npm',
      }));

      const stats = await loadAndAggregate(source);

      expect(stats.totalRequests).toBe(0);
      expect(stats.startupDiagnostics).toEqual([{
        timestamp: '2026-09-02T12:45:57.000Z',
        phase: 'startup',
        message: 'Refusing to use symlink as bind mountpoint: /usr/local/bin/npm',
      }]);
    });
  });
});
