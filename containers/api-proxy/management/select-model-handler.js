'use strict';

const { TextDecoder } = require('util');
const { logRequest, sanitizeForLog } = require('../logging');
const {
  getProviderDiscoveryState: defaultGetProviderDiscoveryState,
  waitForProviderDiscovery: defaultWaitForProviderDiscovery,
} = require('../key-validation');
const {
  MAX_SELECT_MODEL_BODY_BYTES,
  SELECT_MODEL_BODY_READ_TIMEOUT_MS,
  SELECT_MODEL_DISCOVERY_WAIT_MS,
  SELECT_MODEL_ROUTER_MAX_CONCURRENCY,
  SELECT_MODEL_ROUTER_TIMEOUT_MS,
  SelectModelValidationError,
  selectModelForManagement,
  validateSelectModelRequest,
} = require('../tier-model-selector');

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

class ManagementRequestError extends Error {
  constructor(statusCode, type, message) {
    super(message);
    this.statusCode = statusCode;
    this.type = type;
  }
}

function writeJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.destroyed || res.writableEnded || res.headersSent || res.socket?.destroyed) return false;
  res.writeHead(statusCode, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(payload));
  return true;
}

function readBoundedJsonBody(req, maxBytes, timeoutMs) {
  return new Promise((resolve, reject) => {
    const rawContentLength = req.headers?.['content-length'];
    if (rawContentLength !== undefined) {
      const parsedLength = Number(rawContentLength);
      if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
        req.pause?.();
        reject(new ManagementRequestError(
          413,
          'payload_too_large',
          `Request body exceeds ${maxBytes} byte limit`,
        ));
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      req.removeListener?.('data', onData);
      req.removeListener?.('end', onEnd);
      req.removeListener?.('error', onError);
      req.removeListener?.('close', onClose);
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const succeed = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.pause?.();
        fail(new ManagementRequestError(
          413,
          'payload_too_large',
          `Request body exceeds ${maxBytes} byte limit`,
        ));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      let text;
      try {
        text = UTF8_DECODER.decode(Buffer.concat(chunks, totalBytes));
      } catch {
        fail(new ManagementRequestError(400, 'invalid_request_error', 'Request body must be valid UTF-8'));
        return;
      }
      try {
        succeed(JSON.parse(text));
      } catch {
        fail(new ManagementRequestError(400, 'invalid_request_error', 'Request body must be valid JSON'));
      }
    };

    const onError = () => {
      fail(new ManagementRequestError(400, 'invalid_request_error', 'Failed to read request body'));
    };

    const onClose = () => {
      if (!settled && !req.complete) {
        fail(new ManagementRequestError(400, 'invalid_request_error', 'Request stream closed before body completed'));
      }
    };

    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        req.pause?.();
        fail(new ManagementRequestError(408, 'request_timeout', 'Timed out reading request body'));
      }, timeoutMs);
      timer.unref?.();
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

function writeRequestError(req, res, error) {
  const shouldClose = error.statusCode === 413 || error.statusCode === 408;
  if (shouldClose && typeof res.once === 'function') {
    res.once('finish', () => req.socket?.destroy());
  }
  writeJson(res, error.statusCode, {
    error: { type: error.type, message: error.message },
  }, shouldClose ? { Connection: 'close' } : {});
}

function createSelectModelHandler({
  getAdapters,
  getCachedModels,
  getRoutingModelMetadata,
  getProviderDiscoveryState = defaultGetProviderDiscoveryState,
  waitForProviderDiscovery = defaultWaitForProviderDiscovery,
  waitForPricingCatalogue = null,
  modelPolicy = null,
  selectModelDiscoveryWaitMs = SELECT_MODEL_DISCOVERY_WAIT_MS,
  selectModelBodyReadTimeoutMs = SELECT_MODEL_BODY_READ_TIMEOUT_MS,
  selectModelMaxBodyBytes = MAX_SELECT_MODEL_BODY_BYTES,
  routerClient = null,
  selectModelRouterTimeoutMs = SELECT_MODEL_ROUTER_TIMEOUT_MS,
  getSubagentClassification = null,
  recordSubagentSelection = null,
  codingTiers,
  eligibilityStore,
}) {
  let inFlightRouterLookups = 0;
  const tryAcquireRouterSlot = () => {
    if (inFlightRouterLookups >= SELECT_MODEL_ROUTER_MAX_CONCURRENCY) return null;
    inFlightRouterLookups += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      inFlightRouterLookups -= 1;
    };
  };
  const routerTimeoutMs = typeof selectModelRouterTimeoutMs === 'number' &&
    Number.isFinite(selectModelRouterTimeoutMs) && selectModelRouterTimeoutMs > 0
    ? selectModelRouterTimeoutMs
    : SELECT_MODEL_ROUTER_TIMEOUT_MS;

  return async function handleSelectModel(req, res) {
    const controller = new AbortController();
    const onClose = () => controller.abort();
    if (res.destroyed || res.writableEnded || res.socket?.destroyed) controller.abort();
    res.once('close', onClose);
    let pendingSubagentSelection = null;
    try {
      const rawBody = await readBoundedJsonBody(req, selectModelMaxBodyBytes, selectModelBodyReadTimeoutMs);
      const request = validateSelectModelRequest(rawBody);
      const result = await selectModelForManagement(request, {
        getAdapters,
        getCachedModels,
        getRoutingModelMetadata,
        getProviderDiscoveryState,
        waitForProviderDiscovery: (provider, timeoutMs) =>
          waitForProviderDiscovery(provider, timeoutMs, controller.signal),
        waitForPricingCatalogue,
        modelPolicy,
        discoveryWaitMs: selectModelDiscoveryWaitMs,
        routerClient,
        tryAcquireRouterSlot,
        routerTimeoutMs,
        getSubagentClassification,
        recordSubagentSelection: typeof recordSubagentSelection === 'function'
          ? (record) => { pendingSubagentSelection = record; }
          : null,
        signal: controller.signal,
        ...(codingTiers !== undefined ? { codingTiers } : {}),
        ...(eligibilityStore !== undefined ? { eligibilityStore } : {}),
      });
      if (controller.signal.aborted || !result) return;
      if (writeJson(res, 200, result) && pendingSubagentSelection) {
        try {
          recordSubagentSelection(pendingSubagentSelection);
        } catch {
          // Observability must not change the selection result.
        }
      }
    } catch (error) {
      if (error instanceof ManagementRequestError || error instanceof SelectModelValidationError) {
        writeRequestError(req, res, error);
        return;
      }
      logRequest('error', 'model_selection_error', {
        code: typeof error?.code === 'string' && error.code.trim()
          ? sanitizeForLog(error.code).slice(0, 64)
          : 'unexpected_error',
      });
      writeJson(res, 500, {
        error: {
          type: 'model_selection_error',
          message: 'Model selection failed',
        },
      });
    } finally {
      res.removeListener('close', onClose);
    }
  };
}

module.exports = { createSelectModelHandler, writeJson, readBoundedJsonBody, ManagementRequestError, writeRequestError };
