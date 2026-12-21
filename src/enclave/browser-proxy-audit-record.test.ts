import { createTunnelAuditRecorder } from './browser-proxy-audit-record';
import type { BrowserHttpAuditRecord, BrowserProxyContext } from './browser-proxy-policy';

describe('tunnel audit records', () => {
  afterEach(() => { jest.useRealTimers(); });

  it.each([undefined, 'action'])('captures request metadata and records elapsed time for action %s', actionId => {
    jest.useFakeTimers();
    const records: BrowserHttpAuditRecord[] = [];
    const req = { url: '/ws', headers: { Cookie: 'private', Accept: ['a', 'b'] } };
    const recordAudit = createTunnelAuditRecorder({
      options: { runId: 'run' } as BrowserProxyContext['options'],
      redactSet: new Set(['cookie']),
      recordAudit: entry => records.push(entry),
    }, req, performance.now(), actionId);

    req.url = '/changed';
    req.headers.Accept.push('c');
    jest.advanceTimersByTime(25);
    recordAudit({ method: 'GET', decision: 'allowed', status: 101, requestBytes: 2, responseBytes: 3 });

    expect(records).toStrictEqual([{
      timestamp: new Date().toISOString(), runId: 'run', ...(actionId ? { actionId } : {}),
      method: 'GET', target: '/ws', decision: 'allowed', status: 101,
      requestBytes: 2, responseBytes: 3, durationMs: 25,
      requestHeaders: { cookie: '[REDACTED]', accept: 'a, b' },
    }]);
  });
});
