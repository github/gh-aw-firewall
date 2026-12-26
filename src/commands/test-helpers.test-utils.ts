/**
 * Shared test helpers for log command tests (stats, summary)
 */

import { useProcessExitSpy } from '../test-helpers/process-exit.test-utils';
import * as logDiscovery from '../logs/log-discovery';
import * as logAggregator from '../logs/log-aggregator';
import * as statsFormatter from '../logs/stats-formatter';
import type { LogSource, LogStatsFormat } from '../types';
import { logger } from '../logger';
import { preservedLogSource } from '../logs/log-fixtures.test-utils';
import { AggregatedStats } from '../logs/log-aggregator';

// Import this helper before the command so its dependencies are mocked first.
jest.mock('../logs/log-discovery');
jest.mock('../logs/log-aggregator');
jest.mock('../logs/stats-formatter');
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('../logger', () => require('../test-helpers/mock-logger.test-utils').loggerMockFactory());

const EMPTY_STATS: AggregatedStats = {
  totalRequests: 0,
  allowedRequests: 0,
  deniedRequests: 0,
  uniqueDomains: 0,
  byDomain: new Map(),
  timeRange: null,
};

function createEmptyStats(): AggregatedStats {
  return {
    ...EMPTY_STATS,
    byDomain: new Map(),
  };
}

/**
 * Creates typed mock references and registers shared beforeEach/afterEach
 * hooks for log command tests. Call once at the top of a describe block.
 *
 * @returns Harness with typed mock references and spy instances (mockExit and
 *          mockConsoleLog are populated before each test runs).
 */
function createLogCommandTestHarness() {
  const harness = {
    mockedDiscovery: logDiscovery as jest.Mocked<typeof logDiscovery>,
    mockedAggregator: logAggregator as jest.Mocked<typeof logAggregator>,
    mockedFormatter: statsFormatter as jest.Mocked<typeof statsFormatter>,
    // Populated in beforeEach before each test runs; typed as non-null for
    // convenient use in test assertions without optional chaining.
    mockExit: undefined as unknown as jest.SpyInstance,
    mockConsoleLog: undefined as unknown as jest.SpyInstance,
  };

  const getExit = useProcessExitSpy();

  beforeEach(() => {
    jest.clearAllMocks();
    harness.mockExit = getExit();
    harness.mockConsoleLog = jest.spyOn(console, 'log').mockImplementation();
  });

  afterEach(() => {
    harness.mockConsoleLog.mockRestore();
  });

  return harness;
}

type LogCommandTestHarness = ReturnType<typeof createLogCommandTestHarness>;

function setupEmptyStatsHarness(harness: LogCommandTestHarness, source: LogSource): void {
  harness.mockedDiscovery.discoverLogSources.mockResolvedValue([source]);
  harness.mockedDiscovery.selectMostRecent.mockReturnValue(source);
  harness.mockedAggregator.loadAndAggregate.mockImplementation(async () => createEmptyStats());
  harness.mockedFormatter.formatStats.mockReturnValue('');
}

/**
 * Generates a shared suite of parameterised tests that are common to every log
 * sub-command (stats, summary). Call at the top level of a test file (outside
 * any `describe`) — Jest will register the tests under their own describe block.
 *
 * @param commandName  - Short name used in the describe label ("stats" / "summary")
 * @param runCommand   - The command handler under test
 * @param defaultFormat - The command's default output format string
 * @param infoFormats  - Formats that should log source selection
 */
export function createLogCommandTests(
  commandName: string,
  runCommand: (opts: { format: LogStatsFormat; source?: string }) => Promise<void>,
  defaultFormat: LogStatsFormat,
  infoFormats: LogStatsFormat[],
): void {
  describe(`logs-${commandName} command`, () => {
    const harness = createLogCommandTestHarness();

    it('should discover and use most recent log source', async () => {
      const mockSource: LogSource = {
        ...preservedLogSource('/tmp/squid-logs-123'),
        timestamp: Date.now(),
        dateStr: new Date().toLocaleString(),
      };

      harness.mockedDiscovery.discoverLogSources.mockResolvedValue([mockSource]);
      harness.mockedDiscovery.selectMostRecent.mockReturnValue(mockSource);
      harness.mockedAggregator.loadAndAggregate.mockResolvedValue({
        totalRequests: 10,
        allowedRequests: 8,
        deniedRequests: 2,
        uniqueDomains: 3,
        byDomain: new Map(),
        timeRange: { start: 1000, end: 2000 },
      });
      harness.mockedFormatter.formatStats.mockReturnValue('formatted output');

      await runCommand({ format: defaultFormat });

      expect(harness.mockedDiscovery.discoverLogSources).toHaveBeenCalled();
      expect(harness.mockedDiscovery.selectMostRecent).toHaveBeenCalled();
      expect(harness.mockedAggregator.loadAndAggregate).toHaveBeenCalledWith(mockSource, undefined, undefined);
      expect(harness.mockedFormatter.formatStats).toHaveBeenCalledWith(
        expect.anything(), defaultFormat, expect.any(Boolean),
      );
      expect(harness.mockConsoleLog).toHaveBeenCalledWith('formatted output');
    });

    it('should use specified source when provided', async () => {
      const mockSource = preservedLogSource('/custom/path');

      harness.mockedDiscovery.discoverLogSources.mockResolvedValue([]);
      harness.mockedDiscovery.validateSource.mockResolvedValue(mockSource);
      harness.mockedAggregator.loadAndAggregate.mockResolvedValue({
        totalRequests: 5,
        allowedRequests: 5,
        deniedRequests: 0,
        uniqueDomains: 2,
        byDomain: new Map(),
        timeRange: null,
      });
      harness.mockedFormatter.formatStats.mockReturnValue('formatted');

      await runCommand({ format: defaultFormat, source: '/custom/path' });

      expect(harness.mockedDiscovery.validateSource).toHaveBeenCalledWith('/custom/path');
      expect(harness.mockedAggregator.loadAndAggregate).toHaveBeenCalledWith(mockSource, undefined, undefined);
    });

    it('should exit with error if no sources found', async () => {
      harness.mockedDiscovery.discoverLogSources.mockResolvedValue([]);

      await expect(
        runCommand({ format: defaultFormat }),
      ).rejects.toThrow('process.exit called');
      expect(harness.mockExit).toHaveBeenCalledWith(1);
    });

    it('should exit with error if specified source is invalid', async () => {
      harness.mockedDiscovery.discoverLogSources.mockResolvedValue([]);
      harness.mockedDiscovery.validateSource.mockRejectedValue(new Error('Source not found'));

      await expect(
        runCommand({ format: defaultFormat, source: '/invalid/path' }),
      ).rejects.toThrow('process.exit called');
      expect(harness.mockExit).toHaveBeenCalledWith(1);
    });

    it('should handle aggregation errors gracefully', async () => {
      const mockSource: LogSource = { type: 'running', containerName: 'awf-squid' };

      harness.mockedDiscovery.discoverLogSources.mockResolvedValue([mockSource]);
      harness.mockedDiscovery.selectMostRecent.mockReturnValue(mockSource);
      harness.mockedAggregator.loadAndAggregate.mockRejectedValue(new Error('Failed to load'));

      await expect(
        runCommand({ format: defaultFormat }),
      ).rejects.toThrow('process.exit called');
      expect(harness.mockExit).toHaveBeenCalledWith(1);
    });

    const formats: LogStatsFormat[] = ['json', 'markdown', 'pretty'];
    it.each(formats)('passes %s to the formatter', async format => {
      setupEmptyStatsHarness(harness, { type: 'running', containerName: 'awf-squid' });

      await runCommand({ format });
      expect(harness.mockedFormatter.formatStats).toHaveBeenCalledWith(
        expect.anything(),
        format,
        expect.any(Boolean),
      );
    });

    it.each(formats)('applies source-selection logging policy for %s', async format => {
      const source = { ...preservedLogSource('/tmp/squid-logs-123'), dateStr: 'Mon Jan 01 2024' };
      setupEmptyStatsHarness(harness, source);

      await runCommand({ format });
      if (infoFormats.includes(format)) {
        expect(logger.info).toHaveBeenCalledWith(`Using preserved logs from: ${source.path}`);
      } else {
        expect(logger.info).not.toHaveBeenCalled();
      }
    });
  });
}
