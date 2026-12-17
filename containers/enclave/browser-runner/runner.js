'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const DEFAULT_CONTROL_PORT = 9223;
const DEFAULT_PROXY_URL = 'http://127.0.0.1:3128';
const DEFAULT_USER_DATA_DIR = '/tmp/chromium-profile';
const MAX_REQUEST_BYTES = 512 * 1024;
const MAX_DIALOGS = 64;
const MAX_CONSOLE_ERRORS = 64;
const MAX_PAGE_ERRORS = 64;
const MAX_DOM_BYTES = 64 * 1024;
const DEFAULT_DOM_BYTES = 32 * 1024;
const DEFAULT_DOM_DEPTH = 8;
const MAX_TOTAL_TIMEOUT_MS = 120_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 60_000;
const MAX_STEP_TIMEOUT_MS = 30_000;
const DEFAULT_STEP_TIMEOUT_MS = 5_000;
const MAX_SCREENSHOT_BASE64_BYTES = 512 * 1024;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function validateRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return undefined;
  if (!value.startsWith('/') || value.startsWith('//')) return undefined;
  if (value.includes('\\') || CONTROL_CHAR_RE.test(value)) return undefined;
  try {
    const resolved = new URL(value, 'http://127.0.0.1');
    if (
      resolved.protocol !== 'http:'
      || resolved.origin !== 'http://127.0.0.1'
      || resolved.username
      || resolved.password
      || resolved.pathname.startsWith('//')
    ) {
      return undefined;
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return undefined;
  }
}

function truncateUtf8(str, maxBytes) {
  const input = typeof str === 'string' ? str : '';
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return { text: input, truncated: false };
  }
  let out = '';
  let bytes = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return { text: out, truncated: true };
}

function extractRelativePath(urlString, targetOrigin) {
  if (typeof urlString !== 'string' || urlString.length === 0) return '';
  try {
    const parsed = new URL(urlString);
    if (parsed.origin === targetOrigin) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch {
    // Ignore unparseable URLs.
  }
  return '';
}

/**
 * Builds deterministic, hardened Chromium launch options.
 *
 * `--proxy-bypass-list=<-loopback>` is mandatory because Chromium bypasses
 * loopback (`127.0.0.1`) proxies by default, and the paired Target Server
 * Enclave is addressed at `http://127.0.0.1:<server.port>`.
 */
function buildChromiumLaunchOptions({ proxyUrl, executablePath }) {
  const args = [
    `--proxy-server=${proxyUrl}`,
    '--proxy-bypass-list=<-loopback>',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-translate',
    '--metrics-recording-only',
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    '--no-sandbox',
  ];
  return {
    headless: true,
    proxy: { server: proxyUrl },
    args,
    ...(executablePath ? { executablePath } : {}),
  };
}

async function defaultCreateBrowserSession({ userDataDir, proxyUrl, executablePath }) {
  // Loaded lazily so unit tests can inject a mock Playwright session without
  // installing a Chromium binary on the developer machine.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { chromium } = require('playwright-core');
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  const options = buildChromiumLaunchOptions({ proxyUrl, executablePath });
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...options,
    acceptDownloads: false,
    bypassCSP: false,
    javaScriptEnabled: true,
  });
  const page = context.pages()[0] || await context.newPage();
  return {
    context,
    page,
    async close() {
      try {
        await context.close();
      } finally {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      }
    },
  };
}

function selectorForStep(step) {
  if (step.selector) return step.selector;
  if (step.ref) {
    const escaped = String(step.ref).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `[data-awf-ref="${escaped}"], [aria-label="${escaped}"]`;
  }
  return undefined;
}

async function captureDomSnapshot(page, maxDepth, maxBytes) {
  const raw = await page.evaluate((depthLimit) => {
    function serialize(node, depth) {
      if (!node) return '';
      if (node.nodeType === 3) {
        const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
        return text;
      }
      if (node.nodeType !== 1) return '';
      const tag = String(node.tagName || '').toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript') return '';
      const attrs = [];
      for (const attr of ['id', 'name', 'role', 'type', 'href', 'action', 'aria-label', 'data-awf-ref']) {
        const val = node.getAttribute && node.getAttribute(attr);
        if (val) attrs.push(`${attr}=${JSON.stringify(val.slice(0, 128))}`);
      }
      const open = attrs.length ? `<${tag} ${attrs.join(' ')}>` : `<${tag}>`;
      if (depth >= depthLimit) return `${open}...</${tag}>`;
      const parts = [];
      const children = node.childNodes || [];
      for (let i = 0; i < children.length && i < 200; i += 1) {
        const piece = serialize(children[i], depth + 1);
        if (piece) parts.push(piece);
      }
      return `${open}${parts.join('')}</${tag}>`;
    }
    const root = document.body || document.documentElement;
    return root ? serialize(root, 0) : '';
  }, maxDepth);
  return truncateUtf8(typeof raw === 'string' ? raw : '', maxBytes);
}

async function captureRedactedStorage(context, page) {
  let rawCookies = [];
  if (typeof context.cookies === 'function') {
    try {
      rawCookies = await context.cookies();
    } catch {
      rawCookies = [];
    }
  }
  // Never emit cookie values or storage values — metadata and keys only.
  const cookies = rawCookies.slice(0, 64).map((cookie) => ({
    name: String(cookie.name || ''),
    httpOnly: Boolean(cookie.httpOnly),
    secure: Boolean(cookie.secure),
    sameSite: String(cookie.sameSite || 'None'),
    ...(cookie.path ? { path: String(cookie.path) } : {}),
  }));
  let storageKeys = { local_storage_keys: [], session_storage_keys: [] };
  try {
    storageKeys = await page.evaluate(() => ({
      local_storage_keys: (() => {
        try { return Object.keys(window.localStorage).slice(0, 128); } catch { return []; }
      })(),
      session_storage_keys: (() => {
        try { return Object.keys(window.sessionStorage).slice(0, 128); } catch { return []; }
      })(),
    }));
  } catch {
    // Ignore storage access failures on opaque pages.
  }
  return {
    cookies,
    local_storage_keys: Array.isArray(storageKeys?.local_storage_keys) ? storageKeys.local_storage_keys : [],
    session_storage_keys: Array.isArray(storageKeys?.session_storage_keys) ? storageKeys.session_storage_keys : [],
  };
}

async function captureScreenshot(page) {
  if (typeof page.screenshot !== 'function') return undefined;
  const buffer = await page.screenshot({ type: 'png', fullPage: false });
  const png = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const sha256 = crypto.createHash('sha256').update(png).digest('hex');
  const b64 = png.toString('base64');
  return {
    sha256,
    mime_type: 'image/png',
    byte_length: png.length,
    ...(b64.length <= MAX_SCREENSHOT_BASE64_BYTES ? { bytes_base64: b64 } : {}),
  };
}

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

  let activeSession = null;

  async function initSession() {
    const profileDir = path.join(baseUserDataDir, `profile-${crypto.randomBytes(8).toString('hex')}`);
    const session = await createBrowserSession({
      userDataDir: profileDir,
      proxyUrl,
      executablePath,
    });
    const state = {
      id: `sess_${crypto.randomBytes(12).toString('hex')}`,
      session,
      dialogs: [],
      consoleErrors: [],
      pageErrors: [],
      snapshotDepth: DEFAULT_DOM_DEPTH,
      snapshotBytes: DEFAULT_DOM_BYTES,
      includeStorage: false,
      includeScreenshot: false,
    };

    const { page } = session;
    // Defense-in-depth origin pin inside the browser runner alongside the host forward proxy.
    if (typeof page.route === 'function') {
      await page.route('**/*', async (route) => {
        const reqUrl = route.request().url();
        try {
          const parsed = new URL(reqUrl);
          if (parsed.origin === targetOrigin) {
            await route.continue();
            return;
          }
        } catch {
          // Abort unparseable URLs.
        }
        await route.abort('blockedbyclient');
      });
    }

    if (typeof page.on === 'function') {
      page.on('dialog', async (dialog) => {
        if (state.dialogs.length < MAX_DIALOGS) {
          state.dialogs.push({
            type: typeof dialog.type === 'function' ? String(dialog.type()) : 'alert',
            message: typeof dialog.message === 'function' ? String(dialog.message()) : '',
            url: extractRelativePath(typeof page.url === 'function' ? page.url() : '', targetOrigin),
          });
        }
        try {
          await dialog.dismiss();
        } catch {
          // Dialog may already be dismissed when page navigates or closes.
        }
      });
      page.on('console', (msg) => {
        if (typeof msg?.type === 'function' && msg.type() === 'error' && state.consoleErrors.length < MAX_CONSOLE_ERRORS) {
          state.consoleErrors.push(typeof msg.text === 'function' ? String(msg.text()) : String(msg));
        }
      });
      page.on('pageerror', (err) => {
        if (state.pageErrors.length < MAX_PAGE_ERRORS) {
          state.pageErrors.push(err instanceof Error ? err.message : String(err));
        }
      });
    }

    return state;
  }

  async function executeSingleStep(state, step, stepIndex, remainingMs, assertions) {
    const { page } = state.session;
    const stepTimeout = Math.max(100, Math.min(step.timeout_ms || DEFAULT_STEP_TIMEOUT_MS, MAX_STEP_TIMEOUT_MS, remainingMs));

    switch (step.action) {
      case 'goto': {
        const relPath = validateRelativePath(step.path);
        if (!relPath) throw new Error('goto.path must be an origin-relative path starting with /');
        const targetUrl = new URL(relPath, targetOrigin).toString();
        await page.goto(targetUrl, {
          waitUntil: step.wait_until || 'load',
          timeout: Math.max(stepTimeout, Math.min(remainingMs, MAX_STEP_TIMEOUT_MS)),
        });
        return;
      }
      case 'click': {
        const selector = selectorForStep(step);
        if (!selector) throw new Error('click requires selector or ref');
        await page.click(selector, { timeout: stepTimeout });
        return;
      }
      case 'fill': {
        const selector = selectorForStep(step);
        if (!selector) throw new Error('fill requires selector or ref');
        await page.fill(selector, String(step.value ?? ''), { timeout: stepTimeout });
        return;
      }
      case 'submit': {
        if (step.selector) {
          await page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (!el) throw new Error(`Element not found: ${sel}`);
            const form = el.tagName === 'FORM' ? el : el.closest('form');
            if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
            else if (form && typeof form.submit === 'function') form.submit();
            else if (typeof el.click === 'function') el.click();
          }, step.selector);
        } else {
          await page.evaluate(() => {
            const form = document.querySelector('form');
            if (!form) throw new Error('No form found to submit');
            if (typeof form.requestSubmit === 'function') form.requestSubmit();
            else form.submit();
          });
        }
        return;
      }
      case 'wait_for': {
        if (step.selector) {
          await page.waitForSelector(step.selector, { timeout: stepTimeout });
        }
        if (step.text) {
          await page.waitForFunction(
            (expectedText) => Boolean(document.body && document.body.innerText && document.body.innerText.includes(expectedText)),
            step.text,
            { timeout: stepTimeout },
          );
        }
        return;
      }
      case 'snapshot': {
        if (step.max_depth !== undefined) state.snapshotDepth = step.max_depth;
        if (step.max_bytes !== undefined) state.snapshotBytes = Math.min(step.max_bytes, MAX_DOM_BYTES);
        if (step.include_storage !== undefined) state.includeStorage = Boolean(step.include_storage);
        if (step.include_screenshot !== undefined) state.includeScreenshot = Boolean(step.include_screenshot);
        return;
      }
      case 'assert_dialog': {
        const minCount = step.min_count ?? 1;
        const matching = state.dialogs.filter((d) => {
          if (step.type && d.type !== step.type) return false;
          if (step.message_contains && !d.message.includes(step.message_contains)) return false;
          return true;
        });
        const passed = matching.length >= minCount;
        const detail = passed
          ? `Matched ${matching.length} dialog(s) (min ${minCount})`
          : `Expected at least ${minCount} matching dialog(s), found ${matching.length}`;
        assertions.push({ step_index: stepIndex, action: 'assert_dialog', passed, detail });
        if (!passed) throw new Error(detail);
        return;
      }
      case 'assert_dom': {
        const existsExpected = step.exists ?? true;
        const check = await page.evaluate(({ selector, textContains }) => {
          const target = selector ? document.querySelector(selector) : document.body;
          if (!target) return { exists: false, textMatched: false };
          const text = target.innerText || target.textContent || '';
          const textMatched = textContains === undefined ? true : text.includes(textContains);
          return { exists: true, textMatched };
        }, { selector: step.selector, textContains: step.text_contains });
        const passed = existsExpected ? (check.exists && check.textMatched) : !check.exists;
        const detail = passed
          ? 'DOM assertion satisfied'
          : `DOM assertion failed (exists=${check.exists}, textMatched=${check.textMatched})`;
        assertions.push({ step_index: stepIndex, action: 'assert_dom', passed, detail });
        if (!passed) throw new Error(detail);
        return;
      }
      default:
        throw new Error(`Unsupported step action: ${step.action}`);
    }
  }

  async function buildObservation(state, assertions, stepResults) {
    const { context, page } = state.session;
    const currentUrl = typeof page.url === 'function' ? page.url() : '';
    let title = '';
    try {
      title = typeof page.title === 'function' ? await page.title() : '';
    } catch {
      title = '';
    }
    let dom = { text: '', truncated: false };
    try {
      dom = await captureDomSnapshot(page, state.snapshotDepth, state.snapshotBytes);
    } catch {
      dom = { text: '', truncated: false };
    }
    const observation = {
      path: extractRelativePath(currentUrl, targetOrigin),
      title,
      dom_snapshot: dom.text,
      dom_truncated: dom.truncated,
      dialogs: [...state.dialogs],
      console_errors: [...state.consoleErrors],
      page_errors: [...state.pageErrors],
      assertions,
      step_results: stepResults,
    };
    if (state.includeStorage) {
      observation.storage_summary = await captureRedactedStorage(context, page);
    }
    if (state.includeScreenshot) {
      const screenshot = await captureScreenshot(page);
      if (screenshot) observation.screenshot = screenshot;
    }
    return observation;
  }

  async function handleRun(reqBody) {
    const steps = Array.isArray(reqBody.steps) ? reqBody.steps : [];
    const totalTimeoutMs = Math.min(
      Math.max(100, Number(reqBody.timeout_ms) || DEFAULT_TOTAL_TIMEOUT_MS),
      MAX_TOTAL_TIMEOUT_MS,
    );
    const deadline = Date.now() + totalTimeoutMs;
    const state = await initSession();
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
    const state = await initSession();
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
