'use strict';

const MAX_DOM_BYTES = 64 * 1024;
const MAX_STEP_TIMEOUT_MS = 30_000;
const DEFAULT_STEP_TIMEOUT_MS = 5_000;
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

function selectorForStep(step) {
  if (step.selector) return step.selector;
  if (step.ref) {
    const escaped = String(step.ref).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `[data-awf-ref="${escaped}"], [aria-label="${escaped}"]`;
  }
  return undefined;
}

async function submitForm(page, selector) {
  if (selector) {
    await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`Element not found: ${sel}`);
      const form = el.tagName === 'FORM' ? el : el.closest('form');
      if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
      else if (form && typeof form.submit === 'function') form.submit();
      else if (typeof el.click === 'function') el.click();
    }, selector);
  } else {
    await page.evaluate(() => {
      const form = document.querySelector('form');
      if (!form) throw new Error('No form found to submit');
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else form.submit();
    });
  }
}

async function executeSingleStep(state, step, stepIndex, remainingMs, assertions) {
  const { page } = state.session;
  const minTimeout = step.action === 'wait_for' ? 1 : 100;
  const stepTimeout = Math.max(minTimeout, Math.min(step.timeout_ms || DEFAULT_STEP_TIMEOUT_MS, MAX_STEP_TIMEOUT_MS, remainingMs));

  switch (step.action) {
    case 'goto': {
      const relPath = validateRelativePath(step.path);
      if (!relPath) throw new Error('goto.path must be an origin-relative path starting with /');
      const targetUrl = new URL(relPath, state.targetOrigin).toString();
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
    case 'submit':
      return submitForm(page, step.selector);
    case 'wait_for': {
      const deadline = globalThis.performance.now() + stepTimeout;
      if (step.selector) {
        await page.waitForSelector(step.selector, { timeout: stepTimeout });
      }
      if (step.text) {
        const timeout = Math.ceil(deadline - globalThis.performance.now());
        // Playwright treats zero as no timeout.
        if (timeout <= 0) throw new Error('wait_for timed out');
        await page.waitForFunction(
          (expectedText) => Boolean(document.body && document.body.innerText && document.body.innerText.includes(expectedText)),
          step.text,
          { timeout },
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

module.exports = { executeSingleStep, selectorForStep, validateRelativePath };
