'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { extractRelativePath } = require('./page-capture');

const DEFAULT_PROXY_URL = 'http://127.0.0.1:3128';
const DEFAULT_USER_DATA_DIR = '/tmp/chromium-profile';
const MAX_DIALOGS = 64;
const MAX_CONSOLE_ERRORS = 64;
const MAX_PAGE_ERRORS = 64;
const DEFAULT_DOM_BYTES = 32 * 1024;
const DEFAULT_DOM_DEPTH = 8;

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

async function initSession({ targetOrigin, proxyUrl, baseUserDataDir, executablePath, createBrowserSession }) {
  const profileDir = path.join(baseUserDataDir, `profile-${crypto.randomBytes(8).toString('hex')}`);
  const session = await createBrowserSession({
    userDataDir: profileDir,
    proxyUrl,
    executablePath,
  });
  const state = {
    targetOrigin,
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

module.exports = {
  DEFAULT_PROXY_URL,
  DEFAULT_USER_DATA_DIR,
  buildChromiumLaunchOptions,
  defaultCreateBrowserSession,
  initSession,
};
