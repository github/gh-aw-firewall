'use strict';

const { buildObservation, emptyObservation } = require('./page-capture');
const { initSession } = require('./session');
const { executeSingleStep } = require('./steps');

const MAX_TOTAL_TIMEOUT_MS = 120_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 60_000;

function resolveTotalTimeoutMs(reqBody) {
  return Math.min(
    Math.max(100, Number(reqBody.timeout_ms) || DEFAULT_TOTAL_TIMEOUT_MS),
    MAX_TOTAL_TIMEOUT_MS,
  );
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

async function runStep(state, step, index, timeoutMs, assertions, operation = 'step') {
  try {
    await withDeadline(
      executeSingleStep(state, step, index, timeoutMs, assertions),
      timeoutMs,
      `Browser ${operation} timed out`,
    );
    return { index, action: step.action, ok: true };
  } catch (err) {
    const error = err instanceof Error ? err.message : `Browser ${operation} failed`;
    return { index, action: String(step?.action || 'unknown'), ok: false, error };
  }
}

async function sessionResponse(state, step, timeoutMs, operation) {
  const assertions = [];
  const stepResults = [];
  if (operation !== 'open' || step) {
    stepResults.push(await runStep(state, step, 0, timeoutMs, assertions, operation));
  }
  const error = stepResults[0]?.error;
  return {
    status: error ? 'error' : 'ok',
    session_id: state.id,
    ...(error ? { error } : {}),
    observation: await buildObservation(state, assertions, stepResults),
  };
}

function createActionHandlers(sessionOptions, holder) {
  async function handleRun(reqBody) {
    const steps = Array.isArray(reqBody.steps) ? reqBody.steps : [];
    const deadline = Date.now() + resolveTotalTimeoutMs(reqBody);
    const state = await initSession(sessionOptions);
    if (reqBody.include_storage) state.includeStorage = true;
    if (reqBody.include_screenshot) state.includeScreenshot = true;

    const assertions = [];
    const stepResults = [];
    let runError;
    try {
      for (let i = 0; i < steps.length; i += 1) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          runError = 'Browser run timed out';
          stepResults.push({ index: i, action: String(steps[i]?.action || 'unknown'), ok: false, error: runError });
          break;
        }
        const result = await runStep(state, steps[i], i, remainingMs, assertions);
        stepResults.push(result);
        if (!result.ok) {
          runError = result.error;
          break;
        }
      }
      return {
        status: runError ? 'error' : 'ok',
        ...(runError ? { error: runError } : {}),
        observation: await buildObservation(state, assertions, stepResults),
      };
    } finally {
      await state.session.close();
    }
  }

  async function handleOpen(reqBody) {
    if (holder.activeSession) {
      await holder.activeSession.session.close();
      holder.activeSession = null;
    }
    const timeoutMs = resolveTotalTimeoutMs(reqBody);
    const state = await initSession(sessionOptions);
    holder.activeSession = state;
    const step = reqBody.path
      ? { action: 'goto', path: reqBody.path, ...(reqBody.wait_until ? { wait_until: reqBody.wait_until } : {}) }
      : null;
    return sessionResponse(state, step, timeoutMs, 'open');
  }

  async function handleSessionStep(reqBody) {
    const state = holder.activeSession;
    if (!state || state.id !== reqBody.session_id) {
      return {
        status: 'error',
        error: 'Unknown or closed browser session',
        observation: emptyObservation(),
      };
    }
    return sessionResponse(state, reqBody.step, resolveTotalTimeoutMs(reqBody), 'step');
  }

  async function shutdown() {
    const closing = holder.activeSession;
    holder.activeSession = null;
    if (closing) await closing.session.close();
  }

  async function handleClose(reqBody) {
    if (!reqBody.session_id || holder.activeSession?.id === reqBody.session_id) {
      await shutdown();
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

  return { dispatchAction, shutdown };
}

module.exports = { createActionHandlers };
