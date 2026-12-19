// eslint-disable-next-line @typescript-eslint/no-require-imports
const shared = require('../../containers/bounded-execution/browser-validation');

export const MAX_BROWSER_STEPS: number = shared.MAX_BROWSER_STEPS;
export const MAX_TOTAL_RUN_TIMEOUT_MS: number = shared.MAX_TOTAL_RUN_TIMEOUT_MS;
export const DEFAULT_TOTAL_RUN_TIMEOUT_MS: number = shared.DEFAULT_TOTAL_RUN_TIMEOUT_MS;
export const MAX_STEP_WAIT_TIMEOUT_MS: number = shared.MAX_STEP_WAIT_TIMEOUT_MS;
export const DEFAULT_STEP_WAIT_TIMEOUT_MS = 5_000;
export const MAX_BROWSER_REQUEST_BYTES: number = shared.MAX_BROWSER_REQUEST_BYTES;
export const MAX_BROWSER_RESPONSE_BYTES: number = shared.MAX_BROWSER_RESPONSE_BYTES;

export const MAX_PATH_BYTES: number = shared.MAX_PATH_BYTES;
export const MAX_SELECTOR_BYTES: number = shared.MAX_SELECTOR_BYTES;
export const MAX_REF_BYTES: number = shared.MAX_REF_BYTES;
export const MAX_FILL_VALUE_BYTES: number = shared.MAX_FILL_VALUE_BYTES;
export const MAX_TEXT_ASSERT_BYTES: number = shared.MAX_TEXT_ASSERT_BYTES;
export const MAX_DOM_SNAPSHOT_BYTES: number = shared.MAX_DOM_SNAPSHOT_BYTES;
export const DEFAULT_DOM_SNAPSHOT_BYTES = 32 * 1024;
export const MIN_DOM_SNAPSHOT_BYTES: number = shared.MIN_DOM_SNAPSHOT_BYTES;
export const MAX_DOM_SNAPSHOT_DEPTH: number = shared.MAX_DOM_SNAPSHOT_DEPTH;
export const DEFAULT_DOM_SNAPSHOT_DEPTH = 8;

export const MAX_DIALOGS: number = shared.MAX_DIALOGS;
export const MAX_CONSOLE_ERRORS = 64;
export const MAX_PAGE_ERRORS = 64;
export const MAX_ERROR_ENTRY_BYTES = 1024;
export const MAX_TITLE_BYTES = 512;
export const MAX_COOKIES = 64;
export const MAX_STORAGE_KEYS = 128;
export const MAX_STORAGE_KEY_BYTES = 256;
export const MAX_SCREENSHOT_BASE64_BYTES = 512 * 1024;

export interface BrowserValidationError extends Error {
  readonly reason: 'invalid_request';
}

export const BrowserValidationError: new (message: string) => BrowserValidationError = shared.BrowserValidationError;
