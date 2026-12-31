'use strict';

const crypto = require('node:crypto');

const MAX_SCREENSHOT_BASE64_BYTES = 512 * 1024;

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

function createObservation({ state, assertions = [], stepResults = [], currentUrl, title = '', dom } = {}) {
  return {
    path: extractRelativePath(currentUrl, state?.targetOrigin),
    title,
    dom_snapshot: dom?.text ?? '',
    dom_truncated: dom?.truncated ?? false,
    dialogs: state ? [...state.dialogs] : [],
    console_errors: state ? [...state.consoleErrors] : [],
    page_errors: state ? [...state.pageErrors] : [],
    assertions,
    step_results: stepResults,
  };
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
  let dom;
  try {
    dom = await captureDomSnapshot(page, state.snapshotDepth, state.snapshotBytes);
  } catch {
    dom = { text: '', truncated: false };
  }
  const observation = createObservation({ state, assertions, stepResults, currentUrl, title, dom });
  if (state.includeStorage) {
    observation.storage_summary = await captureRedactedStorage(context, page);
  }
  if (state.includeScreenshot) {
    const screenshot = await captureScreenshot(page);
    if (screenshot) observation.screenshot = screenshot;
  }
  return observation;
}

module.exports = {
  buildObservation,
  emptyObservation: () => createObservation(),
  captureDomSnapshot,
  captureRedactedStorage,
  captureScreenshot,
  extractRelativePath,
  truncateUtf8,
};
