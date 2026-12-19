import type {
  BrowserCloseRequest,
  BrowserOpenRequest,
  BrowserRunRequest,
  BrowserSessionActionRequest,
  BrowserStep,
} from './browser-contract-types';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const shared = require('../../containers/bounded-execution/browser-validation');

export const validateOriginRelativePath: (value: unknown) => string | undefined = shared.validateOriginRelativePath;
export const validateBrowserStep: (raw: unknown) => BrowserStep = shared.validateBrowserStep;
export const validateBrowserRunRequest: (raw: unknown) => BrowserRunRequest = shared.validateBrowserRunRequest;
export const validateBrowserOpenRequest: (raw: unknown) => BrowserOpenRequest = shared.validateBrowserOpenRequest;
export const validateBrowserSessionActionRequest: (raw: unknown) => BrowserSessionActionRequest =
  shared.validateBrowserSessionActionRequest;
export const validateBrowserCloseRequest: (raw: unknown) => BrowserCloseRequest = shared.validateBrowserCloseRequest;
