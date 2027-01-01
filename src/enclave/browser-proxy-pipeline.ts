import type * as http from 'http';
import { normalizeHeaderEntries, redactHeaders, sha256Hex } from './browser-proxy-audit';
import { forwardToServer, readRequestBody, UpstreamFailure, type UpstreamResponse } from './browser-proxy-forward';
import {
  ALLOWED_METHODS, REDIRECT_STATUSES, type BrowserProxyContext, type BrowserProxyDenyReason, type ExchangeProgress, type UpstreamFailureStage,
  filterClientResponseHeaders, filterUpstreamRequestHeaders, isPinnedLocation, validatePinnedProxyTarget,
} from './browser-proxy-policy';

export async function handleHttpRequest(
  req: http.IncomingMessage, res: http.ServerResponse, ctx: BrowserProxyContext,
): Promise<void> {
  const actionId = ctx.getActionId();
  const cancellation = new AbortController();
  const progress: ExchangeProgress = { stage: 'request_upload' };
  const done = ctx.beginExchange(actionId, () => { cancellation.abort(); req.destroy(); res.destroy(); }, progress);
  try {
    await processHttpRequest(createExchange(req, res, ctx, cancellation.signal, actionId), progress);
  } finally {
    done();
  }
}

type Exchange = ReturnType<typeof createExchange>;

function createExchange(
  req: http.IncomingMessage, res: http.ServerResponse, ctx: BrowserProxyContext, signal: AbortSignal, actionId?: string,
) {
  const started = performance.now();
  const method = (req.method ?? 'GET').toUpperCase();
  const rawTarget = req.url ?? '';
  const rawReqHeaders = normalizeHeaderEntries(req.headers);
  const redactedReqHeaders = redactHeaders(rawReqHeaders, ctx.redactSet);

  const finishDenied = (
    status: number,
    reason: BrowserProxyDenyReason,
    message: string,
    path?: string,
    requestBytes = 0,
    failureStage?: UpstreamFailureStage,
  ): void => {
    ctx.recordAudit({
      timestamp: new Date().toISOString(),
      runId: ctx.options.runId,
      ...(actionId !== undefined ? { actionId } : {}),
      method,
      target: rawTarget,
      ...(path !== undefined ? { path } : {}),
      decision: status >= 500 ? 'error' : 'denied',
      denyReason: reason,
      ...(failureStage && { failureStage }),
      status,
      requestBytes,
      responseBytes: Buffer.byteLength(message),
      durationMs: Math.round(performance.now() - started),
      requestHeaders: redactedReqHeaders,
    });
    if (!res.headersSent) {
      res.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
        connection: 'close',
      });
    }
    res.end(message);
  };

  return { req, res, ctx, signal, actionId, started, method, rawTarget, redactedReqHeaders, finishDenied };
}

interface AdmittedRequest {
  path: string;
  upstreamHeaders: Record<string, string>;
}

function admitRequest(exchange: Exchange): AdmittedRequest | undefined {
  const { req, ctx, method, rawTarget, finishDenied } = exchange;
  if (!ALLOWED_METHODS.has(method)) {
    finishDenied(403, 'invalid_method', `Method ${method} is not allowed`);
    return;
  }

  const pinned = validatePinnedProxyTarget(rawTarget, req.headers.host, ctx.options.server.port, false);
  if (!pinned) {
    finishDenied(403, 'origin_denied', 'Target origin denied by browser enclave policy');
    return;
  }

  const limitErr = ctx.checkQuotaAndRate(method, pinned.pathname);
  if (limitErr) {
    finishDenied(429, limitErr, 'Browser enclave request limit exceeded', pinned.path);
    return;
  }

  try {
    return { path: pinned.path, upstreamHeaders: filterUpstreamRequestHeaders(req.headers, ctx.expectedHost) };
  } catch {
    finishDenied(403, 'origin_denied', 'Request headers exceed browser enclave policy limits', pinned.path);
    return;
  }
}

async function processHttpRequest(exchange: Exchange, progress: ExchangeProgress): Promise<void> {
  const admitted = admitRequest(exchange);
  if (!admitted) return;
  const { path, upstreamHeaders } = admitted;
  const { req, ctx, signal, method, started, finishDenied } = exchange;
  const { requestTimeoutMs, maxRequestBytes } = ctx.options.browser;
  let requestBody: Buffer;
  try {
    requestBody = await readRequestBody(req, requestTimeoutMs, maxRequestBytes);
  } catch (error) {
    if (signal.aborted) return;
    if (error instanceof Error && error.message === 'request_too_large') {
      finishDenied(413, 'request_too_large', 'Request body exceeds browser enclave max_request_bytes', path);
    } else if (error instanceof Error && error.message === 'timeout') {
      finishDenied(504, 'timeout', 'Request upload timed out', path, 0, 'request_upload');
    } else {
      finishDenied(400, 'origin_denied', 'Failed to read request body', path);
    }
    return;
  }

  try {
    if (signal.aborted) return;
    // The guest parses the AWF/1 deadline as integer milliseconds. Never extend the budget.
    const remaining = Math.floor(requestTimeoutMs - (performance.now() - started));
    if (remaining <= 0) throw new Error('timeout');
    const upstreamResponse = await forwardToServer(
      ctx, method, path, upstreamHeaders, requestBody, remaining, signal, progress,
      () => ctx.recordUpstreamResponse?.(exchange.actionId),
    );
    if (signal.aborted) return;
    const location = upstreamResponse.headers.location;
    const redirectDenied = (
      REDIRECT_STATUSES.has(upstreamResponse.status) &&
      typeof location === 'string' &&
      !isPinnedLocation(location, path, ctx.options.server.port)
    );
    auditResponse(exchange, admitted, requestBody, upstreamResponse, redirectDenied);
    sendResponse(exchange, upstreamResponse, redirectDenied);
  } catch (error) {
    if (signal.aborted) return;
    const code = error instanceof Error ? error.message : 'upstream_failed';
    if (code === 'timeout') {
      finishDenied(504, 'timeout', 'Target server request timed out', path, requestBody.length, progress.stage);
    } else if (code === 'response_too_large') {
      finishDenied(502, 'response_too_large', 'Target server response exceeded max_response_bytes', path, requestBody.length);
    } else {
      finishDenied(502, 'upstream_failed', 'Target server request failed', path, requestBody.length,
        error instanceof UpstreamFailure ? error.stage : undefined);
    }
  }
}

function auditResponse(
  exchange: Exchange,
  { path, upstreamHeaders }: AdmittedRequest,
  requestBody: Buffer,
  upstreamResponse: UpstreamResponse,
  redirectDenied: boolean,
): void {
  const { ctx, method, actionId, rawTarget, started, redactedReqHeaders } = exchange;
  const rawRespHeaders = normalizeHeaderEntries(upstreamResponse.headers);
  const redactedRespHeaders = redactHeaders(rawRespHeaders, ctx.redactSet);

  const requestSha256 = sha256Hex(JSON.stringify({
    method,
    path,
    headers: upstreamHeaders,
    bodySha256: sha256Hex(requestBody),
  }));
  const responseSha256 = sha256Hex(JSON.stringify({
    status: upstreamResponse.status,
    headers: rawRespHeaders,
    bodySha256: sha256Hex(upstreamResponse.body),
  }));

  const receipt = ctx.signer?.sign({
    image: ctx.options.server.image,
    method,
    path,
    status: upstreamResponse.status,
    requestSha256,
    responseSha256,
    runId: ctx.options.runId,
    ...(actionId !== undefined ? { actionId } : {}),
  });
  ctx.recordAudit({
    timestamp: new Date().toISOString(),
    runId: ctx.options.runId,
    ...(actionId !== undefined ? { actionId } : {}),
    method,
    target: rawTarget,
    path,
    decision: redirectDenied ? 'denied' : 'allowed',
    ...(redirectDenied ? { denyReason: 'off_origin_redirect' as const, upstreamStatus: upstreamResponse.status } : {}),
    status: redirectDenied ? 403 : upstreamResponse.status,
    requestBytes: requestBody.length,
    responseBytes: upstreamResponse.body.length,
    durationMs: Math.round(performance.now() - started),
    requestHeaders: redactedReqHeaders,
    responseHeaders: redactedRespHeaders,
    ...(receipt ? { receipt } : {}),
  });
}

function sendResponse({ res, method }: Exchange, upstreamResponse: UpstreamResponse, redirectDenied: boolean): void {
  if (redirectDenied) {
    res.writeHead(403, { connection: 'close', 'content-type': 'text/plain; charset=utf-8' });
    res.end('Off-origin redirect blocked by browser enclave policy');
    return;
  }
  const clientHeaders = filterClientResponseHeaders(upstreamResponse.headers);
  if (method === 'HEAD') {
    if (upstreamResponse.headers['content-length'] !== undefined) {
      clientHeaders['content-length'] = upstreamResponse.headers['content-length'];
    }
  } else {
    clientHeaders['content-length'] = String(upstreamResponse.body.length);
  }
  clientHeaders.connection = 'close';
  res.writeHead(upstreamResponse.status, clientHeaders);
  res.end(method === 'HEAD' ? undefined : upstreamResponse.body);
}
