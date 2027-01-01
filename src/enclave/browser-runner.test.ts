import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

const {
  buildChromiumLaunchOptions,
  createBrowserRunnerApp,
// eslint-disable-next-line @typescript-eslint/no-require-imports
} = require('../../containers/enclave/browser-runner/runner');

type Handler = (...args: any[]) => any;

function createMockPlaywrightSession(options: {
  initialTitle?: string;
  domText?: string;
  emitDialogOnGoto?: { type: string; message: string };
  delayMs?: number;
} = {}) {
  const listeners = new Map<string, Handler[]>();
  const routedUrls: Array<{ url: string; outcome: 'continue' | 'abort' }> = [];
  let currentUrl = 'about:blank';
  let routeHandler: ((route: any) => Promise<void>) | undefined;
  let closed = false;

  const page = {
    url: () => currentUrl,
    title: async () => options.initialTitle ?? 'Mock SPA',
    on(event: string, fn: Handler) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    async route(_pattern: string, fn: (route: any) => Promise<void>) {
      routeHandler = fn;
    },
    async goto(url: string) {
      if (options.delayMs) {
        await new Promise((r) => setTimeout(r, options.delayMs));
      }
      currentUrl = url;
      if (options.emitDialogOnGoto) {
        let dismissed = false;
        const dialog = {
          type: () => options.emitDialogOnGoto!.type,
          message: () => options.emitDialogOnGoto!.message,
          dismiss: async () => { dismissed = true; },
        };
        for (const fn of listeners.get('dialog') ?? []) {
          await fn(dialog);
        }
        expect(dismissed).toBe(true);
      }
    },
    async click(_selector: string) { /* no-op */ },
    async fill(_selector: string, _value: string) { /* no-op */ },
    async waitForSelector(_selector: string) { /* no-op */ },
    async waitForFunction(_fn: unknown, _arg: unknown) { /* no-op */ },
    async evaluate(fn: any, arg?: any) {
      const src = String(fn);
      if (src.includes('localStorage')) {
        return { local_storage_keys: ['auth_flag'], session_storage_keys: ['draft_id'] };
      }
      if (src.includes('textMatched')) {
        const text = options.domText ?? 'hello world';
        return {
          exists: true,
          textMatched: arg?.textContains === undefined ? true : text.includes(arg.textContains),
        };
      }
      return options.domText ?? '<div>hello world</div>';
    },
    async screenshot() {
      return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    },
  };

  const context = {
    cookies: async () => [
      { name: 'session', value: 'TOP_SECRET_NEVER_EXPOSE', httpOnly: true, secure: true, sameSite: 'Strict', path: '/' },
    ],
    close: async () => { closed = true; },
  };

  return {
    context,
    page,
    async testRoute(url: string) {
      if (!routeHandler) throw new Error('route handler not registered');
      await routeHandler({
        request: () => ({ url: () => url }),
        continue: async () => { routedUrls.push({ url, outcome: 'continue' }); },
        abort: async () => { routedUrls.push({ url, outcome: 'abort' }); },
      });
      return routedUrls[routedUrls.length - 1];
    },
    emitConsoleError(text: string) {
      for (const fn of listeners.get('console') ?? []) {
        fn({ type: () => 'error', text: () => text });
      }
    },
    emitPageError(err: Error) {
      for (const fn of listeners.get('pageerror') ?? []) {
        fn(err);
      }
    },
    isClosed: () => closed,
  };
}

describe('containers/enclave/browser-runner/runner.js', () => {
  it('copies every runner module into the browser image', () => {
    const dir = path.resolve(__dirname, '../../containers/enclave/browser-runner');
    const dockerfile = fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8');
    const copied = dockerfile.split('\n').filter(line => line.startsWith('COPY ')).join(' ').split(/\s+/);
    expect(copied).toEqual(expect.arrayContaining(fs.readdirSync(dir).filter(file => file.endsWith('.js'))));
  });

  it('accepts exactly 512 KiB and maps oversized and unsupported actions to HTTP errors', async () => {
    const app = createBrowserRunnerApp();
    const server = app.createHttpServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/action`;
    const post = (body: string) => fetch(url, { method: 'POST', body });
    try {
      const body = '{"action":"close"}'.padEnd(512 * 1024);
      expect((await post(body)).status).toBe(200);
      const oversized = await post(body + ' ');
      expect(oversized.status).toBe(413);
      expect(await oversized.json()).toEqual({ status: 'error', error: 'Request payload too large' });
      expect((await post('{}')).status).toBe(400);
    } finally {
      server.close();
      await app.shutdown();
    }
  });

  it('constructs mandatory proxy and loopback-bypass-override Chromium launch flags', () => {
    const opts = buildChromiumLaunchOptions({
      proxyUrl: 'http://127.0.0.1:3128',
      executablePath: '/usr/bin/chromium',
    });
    expect(opts.headless).toBe(true);
    expect(opts.executablePath).toBe('/usr/bin/chromium');
    expect(opts.proxy).toEqual({ server: 'http://127.0.0.1:3128' });
    expect(opts.args).toContain('--proxy-server=http://127.0.0.1:3128');
    expect(opts.args).toContain('--proxy-bypass-list=<-loopback>');
    expect(opts.args).toContain('--disable-extensions');
    expect(opts.args).toContain('--disable-background-networking');
    expect(opts.args).toContain('--no-first-run');
  });

  it('executes declarative steps over loopback HTTP, captures dialogs/errors, redacts storage, truncates DOM, and cleans up ephemeral profiles', async () => {
    const baseProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-runner-prof-'));
    const createdDirs: string[] = [];
    let latestMock: ReturnType<typeof createMockPlaywrightSession> | undefined;

    const app = createBrowserRunnerApp({
      targetOrigin: 'http://127.0.0.1:8080',
      proxyUrl: 'http://127.0.0.1:3128',
      userDataDir: baseProfileDir,
      createBrowserSession: async ({ userDataDir }: { userDataDir: string }) => {
        fs.mkdirSync(userDataDir, { recursive: true });
        createdDirs.push(userDataDir);
        latestMock = createMockPlaywrightSession({
          initialTitle: 'XSS Lab',
          domText: 'X'.repeat(4096),
          emitDialogOnGoto: { type: 'alert', message: 'xss-poc-1' },
        });
        return {
          context: latestMock.context,
          page: latestMock.page,
          async close() {
            await latestMock!.context.close();
            fs.rmSync(userDataDir, { recursive: true, force: true });
          },
        };
      },
    });
    const server = app.createHttpServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;

    try {
      const healthStatus = await new Promise<number>((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/health`, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on('error', reject);
      });
      expect(healthStatus).toBe(204);

      const postAction = (payload: unknown): Promise<{ status: number; json: any }> =>
        new Promise((resolve, reject) => {
          const body = JSON.stringify(payload);
          const req = http.request({
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/action',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
          }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
          });
          req.on('error', reject);
          req.end(body);
        });

      const runRes = await postAction({
        action: 'run',
        include_storage: true,
        include_screenshot: true,
        steps: [
          { action: 'goto', path: '/spa?q=1' },
          { action: 'fill', selector: '#q', value: 'hello' },
          { action: 'click', selector: '#go' },
          { action: 'assert_dialog', type: 'alert', message_contains: 'xss-poc-1', min_count: 1 },
          { action: 'snapshot', max_bytes: 512 },
        ],
      });

      expect(runRes.status).toBe(200);
      expect(runRes.json.status).toBe('ok');
      expect(runRes.json.observation.step_results).toEqual([
        { index: 0, action: 'goto', ok: true },
        { index: 1, action: 'fill', ok: true },
        { index: 2, action: 'click', ok: true },
        { index: 3, action: 'assert_dialog', ok: true },
        { index: 4, action: 'snapshot', ok: true },
      ]);
      expect(runRes.json.observation.path).toBe('/spa?q=1');
      expect(runRes.json.observation.dialogs).toEqual([
        { type: 'alert', message: 'xss-poc-1', url: '/spa?q=1' },
      ]);
      expect(runRes.json.observation.dom_truncated).toBe(true);
      expect(Buffer.byteLength(runRes.json.observation.dom_snapshot, 'utf8')).toBeLessThanOrEqual(512);
      expect(runRes.json.observation.storage_summary).toEqual({
        cookies: [{ name: 'session', httpOnly: true, secure: true, sameSite: 'Strict', path: '/' }],
        local_storage_keys: ['auth_flag'],
        session_storage_keys: ['draft_id'],
      });
      expect(JSON.stringify(runRes.json)).not.toContain('TOP_SECRET_NEVER_EXPOSE');
      expect(runRes.json.observation.screenshot.sha256).toMatch(/^[a-f0-9]{64}$/);

      // Ephemeral profile directory was cleaned up after single-shot run.
      expect(createdDirs).toHaveLength(1);
      expect(fs.existsSync(createdDirs[0])).toBe(false);
      expect(latestMock!.isClosed()).toBe(true);

      // Verify defense-in-depth route interceptor allows target origin and aborts off-origin URLs.
      const openRes = await postAction({ action: 'open', path: '/spa' });
      expect(openRes.status).toBe(200);
      expect(openRes.json.status).toBe('ok');
      expect(openRes.json.session_id).toMatch(/^sess_/);
      expect(openRes.json.observation.step_results).toEqual([{ index: 0, action: 'goto', ok: true }]);
      expect(await latestMock!.testRoute('http://127.0.0.1:8080/api')).toEqual({
        url: 'http://127.0.0.1:8080/api',
        outcome: 'continue',
      });
      expect(await latestMock!.testRoute('https://evil.example/leak')).toEqual({
        url: 'https://evil.example/leak',
        outcome: 'abort',
      });
      latestMock!.emitConsoleError('console boom');
      latestMock!.emitPageError(new Error('page boom'));
      const stepRes = await postAction({
        action: 'step',
        session_id: openRes.json.session_id,
        step: { action: 'snapshot' },
      });
      expect(stepRes.json.status).toBe('ok');
      expect(stepRes.json.observation.step_results).toEqual([{ index: 0, action: 'snapshot', ok: true }]);
      expect(stepRes.json.observation.console_errors).toEqual(['console boom']);
      expect(stepRes.json.observation.page_errors).toEqual(['page boom']);

      const closeRes = await postAction({ action: 'close', session_id: openRes.json.session_id });
      expect(closeRes.json.status).toBe('ok');
      expect(latestMock!.isClosed()).toBe(true);
    } finally {
      await app.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(baseProfileDir, { recursive: true, force: true });
    }
  });

  it('reports failed steps and stops a run before subsequent steps', async () => {
    const mock = createMockPlaywrightSession();
    const app = createBrowserRunnerApp({
      targetOrigin: 'http://127.0.0.1:8080',
      createBrowserSession: async () => ({ ...mock, close: mock.context.close }),
    });
    try {
      const result = await app.dispatchAction({
        action: 'run',
        steps: [{ action: 'snapshot' }, { action: 'click' }, { action: 'snapshot' }],
      });
      expect(result.status).toBe('error');
      expect(result.error).toBe('click requires selector or ref');
      expect(result.observation.step_results).toEqual([
        { index: 0, action: 'snapshot', ok: true },
        { index: 1, action: 'click', ok: false, error: 'click requires selector or ref' },
      ]);
      expect(mock.isClosed()).toBe(true);

      const opened = await app.dispatchAction({ action: 'open' });
      const failed = await app.dispatchAction({
        action: 'step', session_id: opened.session_id, step: { action: 'click' },
      });
      expect(failed.status).toBe('error');
      expect(failed.error).toBe('click requires selector or ref');
      expect(failed.observation.step_results).toEqual([
        { index: 0, action: 'click', ok: false, error: 'click requires selector or ref' },
      ]);
    } finally {
      await app.shutdown();
    }
  });

  it('reports the open-specific timeout in the response and step result', async () => {
    const mock = createMockPlaywrightSession();
    mock.page.goto = async () => new Promise<void>(() => {});
    const app = createBrowserRunnerApp({
      targetOrigin: 'http://127.0.0.1:8080',
      createBrowserSession: async () => ({ ...mock, close: mock.context.close }),
    });
    jest.useFakeTimers();
    try {
      const opening = app.dispatchAction({ action: 'open', path: '/slow', timeout_ms: 100 });
      await jest.advanceTimersByTimeAsync(100);
      const result = await opening;
      expect(result.status).toBe('error');
      expect(result.error).toBe('Browser open timed out');
      expect(result.error_code).toBe('caller_timeout');
      expect(result.observation.step_results).toEqual([
        { index: 0, action: 'goto', ok: false, error: 'Browser open timed out', error_code: 'caller_timeout' },
      ]);
    } finally {
      jest.useRealTimers();
      await app.shutdown();
    }
  });

  it('distinguishes a Playwright step timeout from the caller deadline', async () => {
    const mock = createMockPlaywrightSession();
    mock.page.goto = async () => {
      const error = new Error('navigation timed out');
      error.name = 'TimeoutError';
      throw error;
    };
    const app = createBrowserRunnerApp({
      targetOrigin: 'http://127.0.0.1:8080',
      createBrowserSession: async () => ({ ...mock, close: mock.context.close }),
    });
    try {
      const result = await app.dispatchAction({ action: 'open', path: '/slow', timeout_ms: 60000 });
      expect(result).toMatchObject({ status: 'error', error_code: 'step_timeout' });
    } finally {
      await app.shutdown();
    }
  });

  it('keeps the opened page across steps and rejects steps after close', async () => {
    const mock = createMockPlaywrightSession({ domText: 'a😀b' });
    const app = createBrowserRunnerApp({
      targetOrigin: 'http://127.0.0.1:9090',
      createBrowserSession: async () => ({ ...mock, close: mock.context.close }),
    });
    try {
      const opened = await app.dispatchAction({ action: 'open', path: '/form?q=1' });
      expect(opened.status).toBe('ok');
      const request = {
        action: 'step',
        session_id: opened.session_id,
        step: { action: 'snapshot', max_bytes: 4 },
      };
      expect(await app.dispatchAction(request)).toMatchObject({
        status: 'ok',
        observation: { path: '/form?q=1', dom_snapshot: 'a', dom_truncated: true },
      });
      await app.dispatchAction({ action: 'close', session_id: opened.session_id });
      expect(mock.isClosed()).toBe(true);
      expect(await app.dispatchAction(request)).toEqual({
        status: 'error',
        error: 'Unknown or closed browser session',
        observation: {
          path: '', title: '', dom_snapshot: '', dom_truncated: false,
          dialogs: [], console_errors: [], page_errors: [], assertions: [], step_results: [],
        },
      });
    } finally {
      await app.shutdown();
    }
  });

  it.each([
    { selector: '#ready', text: 'Ready', timeout: 3000, status: 'error', elapsed: 3000 },
    { selector: '#ready', text: 'Ready', timeout: 2000, status: 'error', elapsed: 2000 },
    { selector: '#ready', text: 'Ready', timeout: 5000, status: 'ok', elapsed: 4000 },
    { selector: '#ready', text: undefined, timeout: 3000, status: 'ok', elapsed: 2000 },
    { selector: undefined, text: 'Ready', timeout: 5000, status: 'ok', elapsed: 4000 },
    { selector: undefined, text: 'Ready', timeout: 50, status: 'error', elapsed: 50 },
  ])('bounds wait_for (selector=$selector, text=$text, timeout=$timeout)', async ({ selector, text, timeout, status, elapsed }) => {
    const mock = createMockPlaywrightSession();
    const app = createBrowserRunnerApp({
      targetOrigin: 'http://127.0.0.1:8080',
      createBrowserSession: async () => ({ ...mock, close: mock.context.close }),
    });
    jest.useFakeTimers();
    try {
      const opened = await app.dispatchAction({ action: 'open' });
      const start = performance.now();
      async function waitUntil(readyAt: number, timeout: number) {
        if (timeout === 0) throw new Error('Unexpected unbounded wait');
        const delay = readyAt - (performance.now() - start);
        await new Promise(resolve => setTimeout(resolve, Math.min(delay, timeout)));
        if (delay > timeout) throw new Error('Wait timed out');
      }
      Object.assign(mock.page, {
        waitForSelector: (_selector: string, { timeout }: { timeout: number }) => waitUntil(2000, timeout),
        waitForFunction: (_fn: unknown, _text: string, { timeout }: { timeout: number }) => waitUntil(4000, timeout),
      });
      const result = app.dispatchAction({
        action: 'step', session_id: opened.session_id, timeout_ms: 10000,
        step: { action: 'wait_for', selector, text, timeout_ms: timeout },
      });
      await jest.runAllTimersAsync();
      const response = await result;
      expect(response.status).toBe(status);
      if (status === 'error') expect(response.error).toContain('timed out');
      expect(performance.now() - start).toBe(elapsed);
    } finally {
      jest.useRealTimers();
      await app.shutdown();
    }
  });

  it('enforces total timeout deadline on slow browser steps', async () => {
    const baseProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-runner-to-'));
    const app = createBrowserRunnerApp({
      targetOrigin: 'http://127.0.0.1:8080',
      userDataDir: baseProfileDir,
      createBrowserSession: async () => {
        const mock = createMockPlaywrightSession({ delayMs: 400 });
        return { context: mock.context, page: mock.page, close: async () => { await mock.context.close(); } };
      },
    });
    try {
      const result = await app.dispatchAction({
        action: 'run',
        timeout_ms: 100,
        steps: [{ action: 'goto', path: '/slow' }],
      });
      expect(result.status).toBe('error');
      expect(result.error).toBe('Browser step timed out');
      expect(result.error_code).toBe('caller_timeout');
      expect(result.observation.step_results).toEqual([
        { index: 0, action: 'goto', ok: false, error: 'Browser step timed out', error_code: 'caller_timeout' },
      ]);
    } finally {
      fs.rmSync(baseProfileDir, { recursive: true, force: true });
    }
  });
});
