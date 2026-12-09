'use strict';

const { createGracefulShutdown } = require('./startup-shutdown');

describe('createGracefulShutdown', () => {
  let exit;

  beforeEach(() => {
    exit = jest.spyOn(process, 'exit').mockImplementation(() => undefined);
  });

  afterEach(() => {
    exit.mockRestore();
    jest.useRealTimers();
  });

  test('drains resources once and exits 78 if routing completion fails', async () => {
    const order = [];
    const record = name => jest.fn(() => { order.push(name); });
    const routing = {
      shutdown: jest.fn(async () => { order.push('routing'); throw new Error('shutdown failed'); }),
      completeShutdown: jest.fn(() => { order.push('complete'); throw new Error('publish failed'); }),
    };
    const logRequest = jest.fn();
    const shutdown = createGracefulShutdown({
      catalogue: { stop: record('catalogue') },
      routing,
      startedServers: [{
        shutdownConnections: record('connections'),
        close: jest.fn(() => { order.push('close'); throw new Error('already closed'); }),
      }],
      registeredAdapters: [{
        shutdown: record('adapter'),
        getOidcProvider: () => ({ shutdown: record('oidc') }),
        getAwsOidcProvider: () => ({ shutdown: record('aws') }),
      }],
      closeLogStream: record('logs'),
      otelShutdown: record('telemetry'),
      logRequest,
    });

    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);
    expect(order).toEqual(['catalogue', 'routing', 'connections', 'close', 'adapter', 'oidc', 'aws', 'logs', 'telemetry', 'complete']);
    expect(logRequest).toHaveBeenCalledWith('error', 'model_routing_shutdown_error', expect.any(Object));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(78);
  });

  test('forces exit if shutdown hangs, using the configured timeout', async () => {
    jest.useFakeTimers();
    const oldTimeout = process.env.AWF_API_PROXY_SHUTDOWN_TIMEOUT_MS;
    process.env.AWF_API_PROXY_SHUTDOWN_TIMEOUT_MS = '25';
    let finish;
    try {
      const shutdown = createGracefulShutdown({
        catalogue: { stop: () => new Promise(resolve => { finish = resolve; }) },
        startedServers: [], registeredAdapters: [],
        closeLogStream: jest.fn(), otelShutdown: jest.fn(), logRequest: jest.fn(),
      });
      const pending = shutdown('SIGTERM');
      jest.advanceTimersByTime(24);
      expect(exit).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(exit).toHaveBeenCalledWith(0);
      finish();
      await pending;
    } finally {
      if (oldTimeout === undefined) delete process.env.AWF_API_PROXY_SHUTDOWN_TIMEOUT_MS;
      else process.env.AWF_API_PROXY_SHUTDOWN_TIMEOUT_MS = oldTimeout;
    }
  });
});
