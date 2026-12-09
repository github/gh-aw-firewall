'use strict';

function createGracefulShutdown({ catalogue, routing, startedServers, registeredAdapters, closeLogStream, otelShutdown, logRequest }) {
  let shuttingDown = false;
  return async function shutdownGracefully(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logRequest('info', 'shutdown', { message: `Received ${signal}, shutting down gracefully` });
    const forceExitMs = Number.parseInt(process.env.AWF_API_PROXY_SHUTDOWN_TIMEOUT_MS || '8000', 10);
    const forceExitTimer = setTimeout(() => {
      logRequest('warn', 'shutdown_force_exit', {
        message: `Forced process exit after ${forceExitMs}ms shutdown timeout`,
      });
      process.exit(0);
    }, Number.isFinite(forceExitMs) && forceExitMs > 0 ? forceExitMs : 8000);
    forceExitTimer.unref();
    await catalogue?.stop();
    await routing?.shutdown().catch(() => {
      logRequest('error', 'model_routing_shutdown_error', { message: 'Model routing shutdown failed' });
    });
    await Promise.all(startedServers.map((server) => {
      if (typeof server.shutdownConnections === 'function') {
        return server.shutdownConnections();
      }
      return Promise.resolve();
    }));
    await Promise.all(startedServers.map((server) => new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    })));
    for (const adapter of registeredAdapters) {
      adapter.shutdown?.();
      if (typeof adapter.getOidcProvider === 'function') {
        adapter.getOidcProvider()?.shutdown();
      }
      if (typeof adapter.getAwsOidcProvider === 'function') {
        adapter.getAwsOidcProvider()?.shutdown();
      }
    }
    await closeLogStream();
    await otelShutdown();
    clearTimeout(forceExitTimer);
    try {
      routing?.completeShutdown?.();
    } catch {
      // 78 is the routing-failure code the CLI reports to the caller.
      process.exit(78);
      return;
    }
    process.exit(0);
  };
}

module.exports = { createGracefulShutdown };
