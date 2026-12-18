import {
  filterClientResponseHeaders,
  filterUpstreamRequestHeaders,
  isPinnedLocation,
} from './browser-proxy-policy';

describe('browser proxy policy', () => {
  it('resolves relative redirects against the pinned server and rejects origin changes', () => {
    expect(isPinnedLocation('../next', '/app/start', 8080)).toBe(true);
    expect(isPinnedLocation('//127.0.0.1:8081/next', '/app/start', 8080)).toBe(false);
    expect(isPinnedLocation('https://127.0.0.1:8080/next', '/app/start', 8080)).toBe(false);
  });

  it('pins Host and preserves upgrade headers only when explicitly requested', () => {
    const host = '127.0.0.1:8080';
    const headers = {
      host: 'other.example',
      connection: 'Upgrade',
      upgrade: 'websocket',
      'proxy-authorization': 'discard',
      'content-length': '42',
      accept: '*/*',
    };
    expect(filterUpstreamRequestHeaders(headers, host)).toEqual({ host, accept: '*/*' });
    expect(filterUpstreamRequestHeaders(headers, host, new Set(['connection', 'upgrade']))).toEqual({
      host, accept: '*/*', connection: 'Upgrade', upgrade: 'websocket',
    });
  });

  it('removes proxy and framing headers without joining response cookies', () => {
    const cookies = ['a=1', 'b=2'];
    expect(filterClientResponseHeaders({
      'set-cookie': cookies,
      'proxy-authenticate': 'discard',
      'transfer-encoding': 'chunked',
      'content-length': '42',
      connection: 'close',
    })).toEqual({ 'set-cookie': cookies });
  });
});
