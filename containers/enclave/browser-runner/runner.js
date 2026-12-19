'use strict';

const http = require('node:http');
const { buildObservation, extractRelativePath, truncateUtf8 } = require('./page-capture');
const {
  DEFAULT_PROXY_URL,
  DEFAULT_USER_DATA_DIR,
  buildChromiumLaunchOptions,
  defaultCreateBrowserSession,
  initSession,
} = require('./session');
const { executeSingleStep, validateRelativePath } = require('./steps');

const DEFAULT_CONTROL_PORT = 9223;
const MAX_REQUEST_BYTES = 512 * 1024;
const MAX_TOTAL_TIMEOUT_MS = 120_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 60_000;

function withDeadline(promise, timeoutMs, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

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

  let activeSession = null;

  async function handleRun(reqBody) {
    const steps = Array.isArray(reqBody.steps) ? reqBody.steps : [];
    const totalTimeoutMs = Math.min(
      Math.max(100, Number(reqBody.timeout_ms) || DEFAULT_TOTAL_TIMEOUT_MS),
      MAX_TOTAL_TIMEOUT_MS,
    );
    const deadline = Date.now() + totalTimeoutMs;
    const state = await initSession(sessionOptions);
    if (reqBody.include_storage) state.includeStorage = true;
    if (reqBody.include_screenshot) state.includeScreenshot = true;

    const assertions = [];
    const stepResults = [];
    let runError;
    try {
      for (let i = 0; i < steps.length; i += 1) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          const err = new Error('Browser run timed out');
          stepResults.push({ index: i, action: String(steps[i]?.action || 'unknown'), ok: false, error: err.message });
          runError = err.message;
          break;
        }
        const step = steps[i];
        try {
          await withDeadline(
            executeSingleStep(state, step, i, remainingMs, assertions),
            remainingMs,
            'Browser step timed out',
          );
          stepResults.push({ index: i, action: step.action, ok: true });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Browser step failed';
          stepResults.push({ index: i, action: String(step?.action || 'unknown'), ok: false, error: message });
          runError = message;
          break;
        }
      }
      const observation = await buildObservation(state, assertions, stepResults);
      return {
        status: runError ? 'error' : 'ok',
        ...(runError ? { error: runError } : {}),
        observation,
      };
    } finally {
      await state.session.close();
    }
  }

  async function handleOpen(reqBody) {
    if (activeSession) {
      await activeSession.session.close();
      activeSession = null;
    }
    const totalTimeoutMs = Math.min(
      Math.max(100, Number(reqBody.timeout_ms) || DEFAULT_TOTAL_TIMEOUT_MS),
      MAX_TOTAL_TIMEOUT_MS,
    );
    const state = await initSession(sessionOptions);
    activeSession = state;
    const assertions = [];
    const stepResults = [];
    let runError;
    if (reqBody.path) {
      try {
        await withDeadline(
          executeSingleStep(
            state,
            { action: 'goto', path: reqBody.path, ...(reqBody.wait_until ? { wait_until: reqBody.wait_until } : {}) },
            0,
            totalTimeoutMs,
            assertions,
          ),
          totalTimeoutMs,
          'Browser open timed out',
        );
        stepResults.push({ index: 0, action: 'goto', ok: true });
      } catch (err) {
        runError = err instanceof Error ? err.message : 'Browser open failed';
        stepResults.push({ index: 0, action: 'goto', ok: false, error: runError });
      }
    }
    const observation = await buildObservation(state, assertions, stepResults);
    return {
      status: runError ? 'error' : 'ok',
      session_id: state.id,
      ...(runError ? { error: runError } : {}),
      observation,
    };
  }

  async function handleSessionStep(reqBody) {
    if (!activeSession || activeSession.id !== reqBody.session_id) {
      return {
        status: 'error',
        error: 'Unknown or closed browser session',
        observation: {
          path: '',
          title: '',
          dom_snapshot: '',
          dom_truncated: false,
          dialogs: [],
          console_errors: [],
          page_errors: [],
          assertions: [],
          step_results: [],
        },
      };
    }
    const totalTimeoutMs = Math.min(
      Math.max(100, Number(reqBody.timeout_ms) || DEFAULT_TOTAL_TIMEOUT_MS),
      MAX_TOTAL_TIMEOUT_MS,
    );
    const assertions = [];
    const stepResults = [];
    let runError;
    try {
      await withDeadline(
        executeSingleStep(activeSession, reqBody.step, 0, totalTimeoutMs, assertions),
        totalTimeoutMs,
        'Browser step timed out',
      );
      stepResults.push({ index: 0, action: reqBody.step.action, ok: true });
    } catch (err) {
      runError = err instanceof Error ? err.message : 'Browser step failed';
      stepResults.push({ index: 0, action: String(reqBody.step?.action || 'unknown'), ok: false, error: runError });
    }
    const observation = await buildObservation(activeSession, assertions, stepResults);
    return {
      status: runError ? 'error' : 'ok',
      session_id: activeSession.id,
      ...(runError ? { error: runError } : {}),
      observation,
    };
  }

  async function handleClose(reqBody) {
    if (activeSession && (!reqBody.session_id || activeSession.id === reqBody.session_id)) {
      const closing = activeSession;
      activeSession = null;
      await closing.session.close();
    }
    return { status: 'ok', session_id: reqBody.session_id };
  }

  async function dispatchAction(reqBody) {
    switch (reqBody?.action) {
      case 'run':
        return handleRun(reqBody);
      case 'open':
        return handleOpen(reqBody);
      case 'step':
        return handleSessionStep(reqBody);
      case 'close':
        return handleClose(reqBody);
      default:
        throw new Error(`Unsupported runner action: ${String(reqBody?.action)}`);
    }
  }

  function createHttpServer() {
    return http.createServer({ requestTimeout: 10_000 }, async (req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(204).end();
        return;
      }
      if (req.method !== 'POST' || req.url !== '/action') {
        res.writeHead(404).end();
        return;
      }
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_REQUEST_BYTES) {
            res.writeHead(413, { 'Content-Type': 'application/json' })
              .end(JSON.stringify({ status: 'error', error: 'Request payload too large' }));
            return;
          }
          chunks.push(chunk);
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const result = await dispatchAction(parsed);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Browser runner error';
        res.writeHead(400, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ status: 'error', error: message }));
      }
    });
  }

  async function shutdown() {
    if (activeSession) {
      const closing = activeSession;
      activeSession = null;
      await closing.session.close();
    }
  }

  return {
    buildChromiumLaunchOptions: () => buildChromiumLaunchOptions({ proxyUrl, executablePath }),
    createHttpServer,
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
