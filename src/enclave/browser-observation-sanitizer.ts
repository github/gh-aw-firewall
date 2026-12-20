import { createHash } from 'crypto';

import {
  MAX_BROWSER_STEPS, MAX_CONSOLE_ERRORS, MAX_COOKIES, MAX_DIALOGS, MAX_DOM_SNAPSHOT_BYTES,
  MAX_ERROR_ENTRY_BYTES, MAX_PAGE_ERRORS, MAX_SCREENSHOT_BASE64_BYTES, MAX_STORAGE_KEY_BYTES,
  MAX_STORAGE_KEYS, MAX_TITLE_BYTES, MIN_DOM_SNAPSHOT_BYTES,
} from './browser-contract-limits';
import type {
  BrowserAssertionResult, BrowserDialogRecord, BrowserScreenshotSummary, BrowserStepResult,
  RedactedCookieSummary, RedactedStorageSummary, SanitizedBrowserObservation,
} from './browser-contract-types';
import { validateOriginRelativePath } from './browser-step-validation';

const ALLOWED_DIALOG_TYPES = new Set(['alert', 'confirm', 'prompt', 'beforeunload']);
// Strip control chars except \t, \n, \r plus Unicode bidi overrides.
// eslint-disable-next-line no-control-regex
const UNSAFE_OUTPUT_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strips dangerous control/bidi characters and truncates cleanly on UTF-8
 * codepoint boundaries so untrusted browser VM strings stay well-formed.
 */
export function sanitizeUntrustedText(
  value: unknown,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (typeof value !== 'string') return { text: '', truncated: false };
  const cleaned = value.replace(UNSAFE_OUTPUT_CHARS_RE, '');
  if (Buffer.byteLength(cleaned, 'utf8') <= maxBytes) {
    return { text: cleaned, truncated: false };
  }
  let out = '';
  let bytes = 0;
  for (const ch of cleaned) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return { text: out, truncated: true };
}

function sanitizeRelativeUrlPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const direct = validateOriginRelativePath(raw);
  if (direct) return direct;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1') {
      const candidate = `${parsed.pathname}${parsed.search}${parsed.hash}`;
      const validated = validateOriginRelativePath(candidate);
      if (validated) return validated;
    }
  } catch {
    // Fall through to safe sanitized empty string for non-origin URLs.
  }
  return '';
}

function sanitizeStringList(raw: unknown, maxItems: number, maxEntryBytes: number): string[] {
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  for (const item of raw) {
    if (result.length >= maxItems) break;
    if (typeof item !== 'string') continue;
    result.push(sanitizeUntrustedText(item, maxEntryBytes).text);
  }
  return result;
}

function sanitizeStorageSummary(raw: unknown): RedactedStorageSummary | undefined {
  if (!isPlainObject(raw)) return undefined;
  const cookies: RedactedCookieSummary[] = [];
  if (Array.isArray(raw.cookies)) {
    for (const item of raw.cookies) {
      if (cookies.length >= MAX_COOKIES) break;
      if (!isPlainObject(item) || typeof item.name !== 'string') continue;
      cookies.push({
        name: sanitizeUntrustedText(item.name, MAX_STORAGE_KEY_BYTES).text,
        httpOnly: Boolean(item.httpOnly),
        secure: Boolean(item.secure),
        sameSite: sanitizeUntrustedText(typeof item.sameSite === 'string' ? item.sameSite : 'None', 32).text,
        ...(typeof item.path === 'string'
          ? { path: sanitizeUntrustedText(item.path, 256).text }
          : {}),
      });
    }
  }
  const localKeys = sanitizeStringList(
    raw.local_storage_keys ?? raw.localStorageKeys,
    MAX_STORAGE_KEYS,
    MAX_STORAGE_KEY_BYTES,
  );
  const sessionKeys = sanitizeStringList(
    raw.session_storage_keys ?? raw.sessionStorageKeys,
    MAX_STORAGE_KEYS,
    MAX_STORAGE_KEY_BYTES,
  );
  return {
    cookies,
    local_storage_keys: localKeys,
    session_storage_keys: sessionKeys,
  };
}

function sanitizeScreenshot(raw: unknown): BrowserScreenshotSummary | undefined {
  if (!isPlainObject(raw)) return undefined;
  const sha = typeof raw.sha256 === 'string' && /^[a-f0-9]{64}$/.test(raw.sha256)
    ? raw.sha256
    : undefined;
  const b64 = typeof raw.bytes_base64 === 'string'
    && raw.bytes_base64.length <= MAX_SCREENSHOT_BASE64_BYTES
    && /^[A-Za-z0-9+/]*={0,2}$/.test(raw.bytes_base64)
    ? raw.bytes_base64
    : undefined;
  if (!sha && !b64) return undefined;
  const decodedBytes = b64 ? Buffer.from(b64, 'base64') : undefined;
  const computedSha = decodedBytes
    ? createHash('sha256').update(decodedBytes).digest('hex')
    : sha!;
  const byteLength = decodedBytes
    ? decodedBytes.length
    : (typeof raw.byte_length === 'number' && Number.isSafeInteger(raw.byte_length) && raw.byte_length >= 0
      ? raw.byte_length
      : 0);
  return {
    sha256: computedSha,
    mime_type: 'image/png',
    byte_length: byteLength,
    ...(b64 ? { bytes_base64: b64 } : {}),
  };
}

function sanitizeDialogs(raw: unknown): BrowserDialogRecord[] {
  const dialogs: BrowserDialogRecord[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (dialogs.length >= MAX_DIALOGS) break;
      if (!isPlainObject(item)) continue;
      const rawType = typeof item.type === 'string' && ALLOWED_DIALOG_TYPES.has(item.type)
        ? item.type as BrowserDialogRecord['type']
        : 'alert';
      dialogs.push({
        type: rawType,
        message: sanitizeUntrustedText(item.message, MAX_ERROR_ENTRY_BYTES).text,
        url: sanitizeRelativeUrlPath(item.url),
      });
    }
  }

  return dialogs;
}

function sanitizeAssertions(raw: unknown): BrowserAssertionResult[] {
  const assertions: BrowserAssertionResult[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (assertions.length >= MAX_BROWSER_STEPS) break;
      if (!isPlainObject(item)) continue;
      if (item.action !== 'assert_dialog' && item.action !== 'assert_dom') continue;
      assertions.push({
        step_index: typeof item.step_index === 'number' && Number.isSafeInteger(item.step_index) && item.step_index >= 0
          ? item.step_index
          : assertions.length,
        action: item.action,
        passed: Boolean(item.passed),
        detail: sanitizeUntrustedText(item.detail, MAX_ERROR_ENTRY_BYTES).text,
      });
    }
  }

  return assertions;
}

function sanitizeStepResults(raw: unknown): BrowserStepResult[] {
  const stepResults: BrowserStepResult[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (stepResults.length >= MAX_BROWSER_STEPS) break;
      if (!isPlainObject(item)) continue;
      const errorText = typeof item.error === 'string'
        ? sanitizeUntrustedText(item.error, MAX_ERROR_ENTRY_BYTES).text
        : undefined;
      stepResults.push({
        index: typeof item.index === 'number' && Number.isSafeInteger(item.index) && item.index >= 0
          ? item.index
          : stepResults.length,
        action: sanitizeUntrustedText(typeof item.action === 'string' ? item.action : 'unknown', 64).text,
        ok: Boolean(item.ok),
        ...(errorText ? { error: errorText } : {}),
      });
    }
  }

  return stepResults;
}

/** Hard-bound untrusted Browser Enclave observations before returning them to the agent. */
export function sanitizeBrowserObservation(
  raw: unknown,
  maxDomBytes = MAX_DOM_SNAPSHOT_BYTES,
): SanitizedBrowserObservation {
  const effectiveMaxDomBytes = Math.min(
    Math.max(MIN_DOM_SNAPSHOT_BYTES, maxDomBytes),
    MAX_DOM_SNAPSHOT_BYTES,
  );
  const obj = isPlainObject(raw) ? raw : {};
  const finalPath = sanitizeRelativeUrlPath(obj.path ?? obj.final_path ?? obj.url);
  const title = sanitizeUntrustedText(obj.title, MAX_TITLE_BYTES).text;
  const domResult = sanitizeUntrustedText(obj.dom_snapshot ?? obj.domSnapshot ?? '', effectiveMaxDomBytes);
  const domTruncated = domResult.truncated || Boolean(obj.dom_truncated ?? obj.domTruncated);
  const domSha256 = createHash('sha256').update(domResult.text, 'utf8').digest('hex');
  const dialogs = sanitizeDialogs(obj.dialogs);
  const consoleErrors = sanitizeStringList(obj.console_errors ?? obj.consoleErrors, MAX_CONSOLE_ERRORS, MAX_ERROR_ENTRY_BYTES);
  const pageErrors = sanitizeStringList(obj.page_errors ?? obj.pageErrors, MAX_PAGE_ERRORS, MAX_ERROR_ENTRY_BYTES);
  const storageSummary = sanitizeStorageSummary(obj.storage_summary ?? obj.storageSummary);
  const screenshot = sanitizeScreenshot(obj.screenshot);

  return {
    trust: 'untrusted-browser-vm',
    path: finalPath,
    title,
    dom_snapshot: domResult.text,
    dom_truncated: domTruncated,
    dom_sha256: domSha256,
    dialogs,
    console_errors: consoleErrors,
    page_errors: pageErrors,
    ...(storageSummary ? { storage_summary: storageSummary } : {}),
    ...(screenshot ? { screenshot } : {}),
    assertions: sanitizeAssertions(obj.assertions),
    step_results: sanitizeStepResults(obj.step_results ?? obj.stepResults),
  };
}
