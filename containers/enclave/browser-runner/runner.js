'use strict';

const { createActionHandlers } = require('./action-handlers');
const { createHttpServer } = require('./http-transport');
const { extractRelativePath, truncateUtf8 } = require('./page-capture');
const {
  DEFAULT_PROXY_URL,
  DEFAULT_USER_DATA_DIR,
  buildChromiumLaunchOptions,
  defaultCreateBrowserSession,
} = require('./session');
const { validateRelativePath } = require('./steps');

const DEFAULT_CONTROL_PORT = 9223;

function createBrowserRunnerApp(options = {}) {
  const targetOrigin = options.targetOrigin
    || process.env.AWF_BROWSER_TARGET_ORIGIN
    || 'http://127.0.0.1:8080';
  const proxyUrl = options.proxyUrl
    || process.env.AWF_BROWSER_PROXY_URL
    || process.env.HTTP_PROXY
    || DEFAULT_PROXY_URL;
  const baseUserDataDir = options.userDataDir
    || process.env.AWF_BROWSER_USER_DATA_DIR
    || DEFAULT_USER_DATA_DIR;
  const executablePath = options.executablePath || process.env.AWF_BROWSER_EXECUTABLE_PATH;
  const createBrowserSession = options.createBrowserSession || defaultCreateBrowserSession;
  const sessionOptions = { targetOrigin, proxyUrl, baseUserDataDir, executablePath, createBrowserSession };
  const holder = { activeSession: null };
  const { dispatchAction, shutdown } = createActionHandlers(sessionOptions, holder);

  return {
    buildChromiumLaunchOptions: () => buildChromiumLaunchOptions({ proxyUrl, executablePath }),
    createHttpServer: () => createHttpServer(dispatchAction),
    dispatchAction,
    shutdown,
  };
}

if (require.main === module) {
  const port = Number(process.env.AWF_BROWSER_CONTROL_PORT || DEFAULT_CONTROL_PORT);
  const app = createBrowserRunnerApp();
  const server = app.createHttpServer();
  const stop = async () => {
    server.close();
    await app.shutdown();
    process.exit(0);
  };
  process.on('SIGTERM', () => { void stop(); });
  process.on('SIGINT', () => { void stop(); });
  server.listen(port, '127.0.0.1');
}

module.exports = {
  DEFAULT_CONTROL_PORT,
  DEFAULT_PROXY_URL,
  DEFAULT_USER_DATA_DIR,
  buildChromiumLaunchOptions,
  createBrowserRunnerApp,
  extractRelativePath,
  truncateUtf8,
  validateRelativePath,
};
