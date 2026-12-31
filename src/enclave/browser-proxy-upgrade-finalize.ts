import type { Duplex } from 'stream';
import type { createTunnelAuditRecorder } from './browser-proxy-audit-record';
import type { createExchangeMeter } from './browser-proxy-exchange-meter';
import type { BrowserProxyContext, BrowserProxyDenyReason } from './browser-proxy-policy';

type RecordAudit = ReturnType<typeof createTunnelAuditRecorder>;

export function denyUpgrade(
  recordAudit: RecordAudit, clientSocket: Duplex, method: string | undefined, requestBytes: number,
  { status, reason, message }: { status: number; reason: BrowserProxyDenyReason; message: string },
): void {
  recordAudit({
    method: method ?? 'GET', decision: 'denied', denyReason: reason, status, requestBytes, responseBytes: 0,
  });
  const statusText = status === 429 ? 'Too Many Requests' : status === 502 ? 'Bad Gateway' : 'Forbidden';
  clientSocket.end(`HTTP/1.1 ${status} ${statusText}\r\nConnection: close\r\n\r\n${message}\n`);
  clientSocket.destroy();
}

interface UpgradeOutcome {
  ctx: BrowserProxyContext;
  actionId: string | undefined;
  path: string;
  exchange: ReturnType<typeof createExchangeMeter>;
  recordAudit: RecordAudit;
  isCancelled: () => boolean;
  timer: NodeJS.Timeout;
  done: () => void;
}

export function createUpgradeFinalizer(upstream: Duplex, clientSocket: Duplex, outcome: UpgradeOutcome) {
  const { ctx, actionId, path, exchange, recordAudit, timer, done } = outcome;
  let status = 0;
  let finalized = false;
  const finalize = (finalReason?: BrowserProxyDenyReason, teardown?: () => void): void => {
    if (finalized) return;
    // Claim the decision before teardown can synchronously trigger a close handler.
    finalized = true;
    teardown?.();
    clearTimeout(timer);
    const receipt = status && !outcome.isCancelled() ? ctx.signer?.sign({
      image: ctx.options.server.image, method: 'GET', path, status, ...exchange.digests(),
      runId: ctx.options.runId, ...(actionId !== undefined ? { actionId } : {}),
    }) : undefined;
    recordAudit({
      method: 'GET', path,
      decision: finalReason ? (finalReason === 'off_origin_redirect' ? 'denied' : 'error') : 'allowed',
      ...(finalReason ? { denyReason: finalReason } : {}),
      status: finalReason === 'off_origin_redirect' ? 403 : (status || 502),
      ...(status && finalReason === 'off_origin_redirect' ? { upstreamStatus: status } : {}),
      requestBytes: exchange.requestBytes, responseBytes: exchange.responseBytes,
      ...(receipt ? { receipt } : {}),
    });
    done();
  };
  const destroy = (): void => {
    upstream.destroy();
    clientSocket.destroy();
  };
  return {
    finalize,
    abort: (reason: BrowserProxyDenyReason) => finalize(reason, destroy),
    acceptData(): boolean {
      if (finalized) destroy();
      return !finalized;
    },
    recordResponse(code: number, headers: Buffer): void {
      status = code;
      exchange.recordHeaders('response', headers);
    },
  };
}
