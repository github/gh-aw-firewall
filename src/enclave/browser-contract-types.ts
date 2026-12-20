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
