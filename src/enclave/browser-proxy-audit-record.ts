import type * as http from 'http';
import { normalizeHeaderEntries, redactHeaders } from './browser-proxy-audit';
import type { BrowserHttpAuditRecord, BrowserProxyContext } from './browser-proxy-policy';

type TunnelOutcome = Omit<BrowserHttpAuditRecord,
  'timestamp' | 'runId' | 'actionId' | 'target' | 'durationMs' | 'requestHeaders'>;

export function createTunnelAuditRecorder(
  ctx: Pick<BrowserProxyContext, 'options' | 'redactSet' | 'recordAudit'>,
  req: Pick<http.IncomingMessage, 'url' | 'headers'>,
  started: number,
  actionId: string | undefined,
): (outcome: TunnelOutcome) => void {
  const target = req.url ?? '';
  const requestHeaders = redactHeaders(normalizeHeaderEntries(req.headers), ctx.redactSet);
  return outcome => {
    ctx.recordAudit({
      timestamp: new Date().toISOString(),
      runId: ctx.options.runId,
      ...(actionId !== undefined ? { actionId } : {}),
      target,
      ...outcome,
      durationMs: Math.round(performance.now() - started),
      requestHeaders,
    });
  };
}
