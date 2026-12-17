import { createHash } from 'crypto';

export const MAX_BROWSER_STEPS = 50;
export const MAX_TOTAL_RUN_TIMEOUT_MS = 120_000;
export const DEFAULT_TOTAL_RUN_TIMEOUT_MS = 60_000;
export const MAX_STEP_WAIT_TIMEOUT_MS = 30_000;
export const DEFAULT_STEP_WAIT_TIMEOUT_MS = 5_000;

export const MAX_PATH_BYTES = 4096;
export const MAX_SELECTOR_BYTES = 1024;
export const MAX_REF_BYTES = 256;
export const MAX_FILL_VALUE_BYTES = 32 * 1024;
export const MAX_TEXT_ASSERT_BYTES = 1024;
export const MAX_DOM_SNAPSHOT_BYTES = 64 * 1024;
export const DEFAULT_DOM_SNAPSHOT_BYTES = 32 * 1024;
export const MIN_DOM_SNAPSHOT_BYTES = 256;
export const MAX_DOM_SNAPSHOT_DEPTH = 20;
export const DEFAULT_DOM_SNAPSHOT_DEPTH = 8;

export const MAX_DIALOGS = 64;
export const MAX_CONSOLE_ERRORS = 64;
export const MAX_PAGE_ERRORS = 64;
export const MAX_ERROR_ENTRY_BYTES = 1024;
export const MAX_TITLE_BYTES = 512;
export const MAX_COOKIES = 64;
export const MAX_STORAGE_KEYS = 128;
export const MAX_STORAGE_KEY_BYTES = 256;
export const MAX_SCREENSHOT_BASE64_BYTES = 512 * 1024;

const ALLOWED_WAIT_UNTIL = new Set(['load', 'domcontentloaded', 'networkidle']);
const ALLOWED_DIALOG_TYPES = new Set(['alert', 'confirm', 'prompt', 'beforeunload']);
const ALLOWED_ASSERT_DIALOG_TYPES = new Set(['alert', 'confirm', 'prompt']);
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// Strip control chars except \t, \n, \r plus Unicode bidi overrides.
// eslint-disable-next-line no-control-regex
const UNSAFE_OUTPUT_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;

export type BrowserWaitUntil = 'load' | 'domcontentloaded' | 'networkidle';

export interface GotoStep {
  action: 'goto';
  path: string;
  wait_until?: BrowserWaitUntil;
}

export interface ClickStep {
  action: 'click';
  selector?: string;
  ref?: string;
}

export interface FillStep {
  action: 'fill';
  selector?: string;
  ref?: string;
  value: string;
}

export interface SubmitStep {
  action: 'submit';
  selector?: string;
}

export interface WaitForStep {
  action: 'wait_for';
  selector?: string;
  text?: string;
  timeout_ms?: number;
}

export interface SnapshotStep {
  action: 'snapshot';
  max_depth?: number;
  max_bytes?: number;
  include_storage?: boolean;
  include_screenshot?: boolean;
}

export interface AssertDialogStep {
  action: 'assert_dialog';
  type?: 'alert' | 'confirm' | 'prompt';
  message_contains?: string;
  min_count?: number;
}

export interface AssertDomStep {
  action: 'assert_dom';
  selector?: string;
  text_contains?: string;
  exists?: boolean;
}

export type BrowserStep =
  | GotoStep
  | ClickStep
  | FillStep
  | SubmitStep
  | WaitForStep
  | SnapshotStep
  | AssertDialogStep
  | AssertDomStep;

export interface BrowserRunRequest {
  steps: BrowserStep[];
  timeout_ms?: number;
  include_storage?: boolean;
  include_screenshot?: boolean;
}

export interface BrowserOpenRequest {
  path?: string;
  wait_until?: BrowserWaitUntil;
  timeout_ms?: number;
}

export interface BrowserSessionActionRequest {
  session_id: string;
  step: BrowserStep;
  timeout_ms?: number;
}

export interface BrowserCloseRequest {
  session_id: string;
}

export interface BrowserDialogRecord {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  url: string;
}

export interface RedactedCookieSummary {
  name: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string;
  path?: string;
}

export interface RedactedStorageSummary {
  cookies: RedactedCookieSummary[];
  local_storage_keys: string[];
  session_storage_keys: string[];
}

export interface BrowserScreenshotSummary {
  sha256: string;
  mime_type: 'image/png';
  byte_length: number;
  bytes_base64?: string;
}

export interface BrowserAssertionResult {
  step_index: number;
  action: 'assert_dialog' | 'assert_dom';
  passed: boolean;
  detail: string;
}

export interface BrowserStepResult {
  index: number;
  action: string;
  ok: boolean;
  error?: string;
}

export interface SanitizedBrowserObservation {
  trust: 'untrusted-browser-vm';
  path: string;
  title: string;
  dom_snapshot: string;
  dom_truncated: boolean;
  dom_sha256: string;
  dialogs: BrowserDialogRecord[];
  console_errors: string[];
  page_errors: string[];
  storage_summary?: RedactedStorageSummary;
  screenshot?: BrowserScreenshotSummary;
  assertions: BrowserAssertionResult[];
  step_results: BrowserStepResult[];
}

export class BrowserValidationError extends Error {
  readonly reason: 'invalid_request';

  constructor(message: string) {
    super(message);
    this.name = 'BrowserValidationError';
    this.reason = 'invalid_request';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new BrowserValidationError(`Unexpected field "${key}" in ${label}`);
    }
  }
}

function requireBoundedString(
  value: unknown,
  maxBytes: number,
  label: string,
  allowEmpty = false,
): string {
  if (typeof value !== 'string') {
    throw new BrowserValidationError(`${label} must be a string`);
  }
  if (!allowEmpty && value.length === 0) {
    throw new BrowserValidationError(`${label} must not be empty`);
  }
  if (Buffer.byteLength(value, 'utf8') > maxBytes) {
    throw new BrowserValidationError(`${label} exceeds ${maxBytes} bytes`);
  }
  return value;
}

function optionalBoundedInt(
  value: unknown,
  min: number,
  max: number,
  label: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new BrowserValidationError(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new BrowserValidationError(`${label} must be a boolean`);
  }
  return value;
}

/**
 * Validates that a navigation path is strictly origin-relative (`/…`).
 * Rejects absolute URLs, protocol-relative URLs (`//…`), backslashes, control
 * characters, and non-HTTP schemes (`file:`, `chrome:`, `javascript:`, `data:`).
 */
export function validateOriginRelativePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (Buffer.byteLength(value, 'utf8') > MAX_PATH_BYTES) return undefined;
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

export function validateBrowserStep(raw: unknown): BrowserStep {
  if (!isPlainObject(raw) || typeof raw.action !== 'string') {
    throw new BrowserValidationError('Step must be an object with a string action');
  }

  switch (raw.action) {
    case 'goto': {
      assertOnlyKeys(raw, new Set(['action', 'path', 'wait_until']), 'goto step');
      const path = validateOriginRelativePath(raw.path);
      if (!path) {
        throw new BrowserValidationError(
          'goto.path must be an origin-relative path starting with / (external URLs and schemes are forbidden)',
        );
      }
      let waitUntil: BrowserWaitUntil | undefined;
      if (raw.wait_until !== undefined) {
        if (typeof raw.wait_until !== 'string' || !ALLOWED_WAIT_UNTIL.has(raw.wait_until)) {
          throw new BrowserValidationError('goto.wait_until must be load, domcontentloaded, or networkidle');
        }
        waitUntil = raw.wait_until as BrowserWaitUntil;
      }
      return { action: 'goto', path, ...(waitUntil ? { wait_until: waitUntil } : {}) };
    }
    case 'click': {
      assertOnlyKeys(raw, new Set(['action', 'selector', 'ref']), 'click step');
      const selector = raw.selector !== undefined
        ? requireBoundedString(raw.selector, MAX_SELECTOR_BYTES, 'click.selector')
        : undefined;
      const ref = raw.ref !== undefined
        ? requireBoundedString(raw.ref, MAX_REF_BYTES, 'click.ref')
        : undefined;
      if (!selector && !ref) {
        throw new BrowserValidationError('click step requires selector or ref');
      }
      return { action: 'click', ...(selector ? { selector } : {}), ...(ref ? { ref } : {}) };
    }
    case 'fill': {
      assertOnlyKeys(raw, new Set(['action', 'selector', 'ref', 'value']), 'fill step');
      const selector = raw.selector !== undefined
        ? requireBoundedString(raw.selector, MAX_SELECTOR_BYTES, 'fill.selector')
        : undefined;
      const ref = raw.ref !== undefined
        ? requireBoundedString(raw.ref, MAX_REF_BYTES, 'fill.ref')
        : undefined;
      if (!selector && !ref) {
        throw new BrowserValidationError('fill step requires selector or ref');
      }
      const value = requireBoundedString(raw.value, MAX_FILL_VALUE_BYTES, 'fill.value', true);
      return { action: 'fill', ...(selector ? { selector } : {}), ...(ref ? { ref } : {}), value };
    }
    case 'submit': {
      assertOnlyKeys(raw, new Set(['action', 'selector']), 'submit step');
      const selector = raw.selector !== undefined
        ? requireBoundedString(raw.selector, MAX_SELECTOR_BYTES, 'submit.selector')
        : undefined;
      return { action: 'submit', ...(selector ? { selector } : {}) };
    }
    case 'wait_for': {
      assertOnlyKeys(raw, new Set(['action', 'selector', 'text', 'timeout_ms']), 'wait_for step');
      const selector = raw.selector !== undefined
        ? requireBoundedString(raw.selector, MAX_SELECTOR_BYTES, 'wait_for.selector')
        : undefined;
      const text = raw.text !== undefined
        ? requireBoundedString(raw.text, MAX_TEXT_ASSERT_BYTES, 'wait_for.text')
        : undefined;
      if (!selector && !text) {
        throw new BrowserValidationError('wait_for step requires selector or text');
      }
      const timeoutMs = optionalBoundedInt(raw.timeout_ms, 1, MAX_STEP_WAIT_TIMEOUT_MS, 'wait_for.timeout_ms');
      return {
        action: 'wait_for',
        ...(selector ? { selector } : {}),
        ...(text ? { text } : {}),
        ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
      };
    }
    case 'snapshot': {
      assertOnlyKeys(
        raw,
        new Set(['action', 'max_depth', 'max_bytes', 'include_storage', 'include_screenshot']),
        'snapshot step',
      );
      const maxDepth = optionalBoundedInt(raw.max_depth, 1, MAX_DOM_SNAPSHOT_DEPTH, 'snapshot.max_depth');
      const maxBytes = optionalBoundedInt(
        raw.max_bytes,
        MIN_DOM_SNAPSHOT_BYTES,
        MAX_DOM_SNAPSHOT_BYTES,
        'snapshot.max_bytes',
      );
      const includeStorage = optionalBoolean(raw.include_storage, 'snapshot.include_storage');
      const includeScreenshot = optionalBoolean(raw.include_screenshot, 'snapshot.include_screenshot');
      return {
        action: 'snapshot',
        ...(maxDepth !== undefined ? { max_depth: maxDepth } : {}),
        ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
        ...(includeStorage !== undefined ? { include_storage: includeStorage } : {}),
        ...(includeScreenshot !== undefined ? { include_screenshot: includeScreenshot } : {}),
      };
    }
    case 'assert_dialog': {
      assertOnlyKeys(raw, new Set(['action', 'type', 'message_contains', 'min_count']), 'assert_dialog step');
      let dialogType: 'alert' | 'confirm' | 'prompt' | undefined;
      if (raw.type !== undefined) {
        if (typeof raw.type !== 'string' || !ALLOWED_ASSERT_DIALOG_TYPES.has(raw.type)) {
          throw new BrowserValidationError('assert_dialog.type must be alert, confirm, or prompt');
        }
        dialogType = raw.type as 'alert' | 'confirm' | 'prompt';
      }
      const messageContains = raw.message_contains !== undefined
        ? requireBoundedString(raw.message_contains, MAX_TEXT_ASSERT_BYTES, 'assert_dialog.message_contains')
        : undefined;
      const minCount = optionalBoundedInt(raw.min_count, 0, MAX_DIALOGS, 'assert_dialog.min_count');
      return {
        action: 'assert_dialog',
        ...(dialogType ? { type: dialogType } : {}),
        ...(messageContains !== undefined ? { message_contains: messageContains } : {}),
        ...(minCount !== undefined ? { min_count: minCount } : {}),
      };
    }
    case 'assert_dom': {
      assertOnlyKeys(raw, new Set(['action', 'selector', 'text_contains', 'exists']), 'assert_dom step');
      const selector = raw.selector !== undefined
        ? requireBoundedString(raw.selector, MAX_SELECTOR_BYTES, 'assert_dom.selector')
        : undefined;
      const textContains = raw.text_contains !== undefined
        ? requireBoundedString(raw.text_contains, MAX_TEXT_ASSERT_BYTES, 'assert_dom.text_contains')
        : undefined;
      const exists = optionalBoolean(raw.exists, 'assert_dom.exists');
      if (!selector && textContains === undefined) {
        throw new BrowserValidationError('assert_dom step requires selector or text_contains');
      }
      return {
        action: 'assert_dom',
        ...(selector ? { selector } : {}),
        ...(textContains !== undefined ? { text_contains: textContains } : {}),
        ...(exists !== undefined ? { exists } : {}),
      };
    }
    default:
      throw new BrowserValidationError(`Disallowed browser step action: "${raw.action}"`);
  }
}

export function validateBrowserRunRequest(raw: unknown): BrowserRunRequest {
  if (!isPlainObject(raw)) {
    throw new BrowserValidationError('Request body must be a JSON object');
  }
  assertOnlyKeys(
    raw,
    new Set(['steps', 'timeout_ms', 'include_storage', 'include_screenshot']),
    'enclave_browser_run request',
  );
  if (!Array.isArray(raw.steps) || raw.steps.length === 0 || raw.steps.length > MAX_BROWSER_STEPS) {
    throw new BrowserValidationError(`steps must be an array of 1 to ${MAX_BROWSER_STEPS} declarative steps`);
  }
  const steps = raw.steps.map((step) => validateBrowserStep(step));
  const timeoutMs = optionalBoundedInt(raw.timeout_ms, 100, MAX_TOTAL_RUN_TIMEOUT_MS, 'timeout_ms');
  const includeStorage = optionalBoolean(raw.include_storage, 'include_storage');
  const includeScreenshot = optionalBoolean(raw.include_screenshot, 'include_screenshot');
  return {
    steps,
    ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
    ...(includeStorage !== undefined ? { include_storage: includeStorage } : {}),
    ...(includeScreenshot !== undefined ? { include_screenshot: includeScreenshot } : {}),
  };
}

export function validateBrowserOpenRequest(raw: unknown): BrowserOpenRequest {
  const input = raw === undefined ? {} : raw;
  if (!isPlainObject(input)) {
    throw new BrowserValidationError('Request body must be a JSON object');
  }
  assertOnlyKeys(input, new Set(['path', 'wait_until', 'timeout_ms']), 'enclave_browser_open request');
  let path: string | undefined;
  if (input.path !== undefined) {
    path = validateOriginRelativePath(input.path);
    if (!path) {
      throw new BrowserValidationError(
        'path must be an origin-relative path starting with / (external URLs and schemes are forbidden)',
      );
    }
  }
  let waitUntil: BrowserWaitUntil | undefined;
  if (input.wait_until !== undefined) {
    if (typeof input.wait_until !== 'string' || !ALLOWED_WAIT_UNTIL.has(input.wait_until)) {
      throw new BrowserValidationError('wait_until must be load, domcontentloaded, or networkidle');
    }
    waitUntil = input.wait_until as BrowserWaitUntil;
  }
  const timeoutMs = optionalBoundedInt(input.timeout_ms, 100, MAX_TOTAL_RUN_TIMEOUT_MS, 'timeout_ms');
  return {
    ...(path !== undefined ? { path } : {}),
    ...(waitUntil !== undefined ? { wait_until: waitUntil } : {}),
    ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
  };
}

export function validateBrowserSessionActionRequest(raw: unknown): BrowserSessionActionRequest {
  if (!isPlainObject(raw)) {
    throw new BrowserValidationError('Request body must be a JSON object');
  }
  assertOnlyKeys(raw, new Set(['session_id', 'step', 'timeout_ms']), 'enclave_browser_action request');
  if (typeof raw.session_id !== 'string' || !SESSION_ID_RE.test(raw.session_id)) {
    throw new BrowserValidationError('session_id is invalid');
  }
  const step = validateBrowserStep(raw.step);
  const timeoutMs = optionalBoundedInt(raw.timeout_ms, 100, MAX_TOTAL_RUN_TIMEOUT_MS, 'timeout_ms');
  return {
    session_id: raw.session_id,
    step,
    ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
  };
}

export function validateBrowserCloseRequest(raw: unknown): BrowserCloseRequest {
  if (!isPlainObject(raw)) {
    throw new BrowserValidationError('Request body must be a JSON object');
  }
  assertOnlyKeys(raw, new Set(['session_id']), 'enclave_browser_close request');
  if (typeof raw.session_id !== 'string' || !SESSION_ID_RE.test(raw.session_id)) {
    throw new BrowserValidationError('session_id is invalid');
  }
  return { session_id: raw.session_id };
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

/**
 * Validates, sanitizes, and hard-bounds untrusted observation data returned by
 * the Browser Enclave microVM before passing it to the Agent VM.
 */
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

  const dialogs: BrowserDialogRecord[] = [];
  if (Array.isArray(obj.dialogs)) {
    for (const item of obj.dialogs) {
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

  const consoleErrors = sanitizeStringList(
    obj.console_errors ?? obj.consoleErrors,
    MAX_CONSOLE_ERRORS,
    MAX_ERROR_ENTRY_BYTES,
  );
  const pageErrors = sanitizeStringList(
    obj.page_errors ?? obj.pageErrors,
    MAX_PAGE_ERRORS,
    MAX_ERROR_ENTRY_BYTES,
  );
  const storageSummary = sanitizeStorageSummary(obj.storage_summary ?? obj.storageSummary);
  const screenshot = sanitizeScreenshot(obj.screenshot);

  const assertions: BrowserAssertionResult[] = [];
  if (Array.isArray(obj.assertions)) {
    for (const item of obj.assertions) {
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

  const stepResults: BrowserStepResult[] = [];
  if (Array.isArray(obj.step_results ?? obj.stepResults)) {
    const list = (obj.step_results ?? obj.stepResults) as unknown[];
    for (const item of list) {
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
    assertions,
    step_results: stepResults,
  };
}
