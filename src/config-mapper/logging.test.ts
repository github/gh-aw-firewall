import { mapLoggingConfig } from './logging';

describe('mapLoggingConfig', () => {
  it('maps logging paths and preserves disabled diagnostics', () => {
    expect(mapLoggingConfig({
      logLevel: 'debug',
      diagnosticLogs: false,
      auditDir: '/audit',
      proxyLogsDir: '/proxy',
      sessionStateDir: '/state',
    })).toStrictEqual({
      logLevel: 'debug',
      diagnosticLogs: false,
      auditDir: '/audit',
      proxyLogsDir: '/proxy',
      sessionStateDir: '/state',
    });
  });

  it.each([undefined, {}])('keeps absent logging fields undefined (%j)', (config) => {
    expect(mapLoggingConfig(config)).toStrictEqual({
      logLevel: undefined,
      diagnosticLogs: undefined,
      auditDir: undefined,
      proxyLogsDir: undefined,
      sessionStateDir: undefined,
    });
  });
});
