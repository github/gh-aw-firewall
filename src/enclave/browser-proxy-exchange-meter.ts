import { createHash } from 'crypto';
import type { BrowserProxyDenyReason } from './browser-proxy-policy';

export function createExchangeMeter(limits: { maxRequestBytes: number; maxResponseBytes: number }) {
  const request = { bytes: 0, hash: createHash('sha256') };
  const response = { bytes: 0, hash: createHash('sha256') };

  return {
    get requestBytes() { return request.bytes; },
    get responseBytes() { return response.bytes; },

    // Handshake headers are signed but do not consume the payload budgets.
    recordHeaders(direction: 'request' | 'response', headers: Buffer): void {
      (direction === 'request' ? request : response).hash.update(headers);
    },

    // A denied redirect is never forwarded, but its entire buffered payload is evidence.
    recordDeniedRedirect(payload: Buffer): void {
      response.hash.update(payload);
      response.bytes += payload.length;
    },

    measure(chunk: Buffer, direction: 'request' | 'response'): BrowserProxyDenyReason | undefined {
      const side = direction === 'request' ? request : response;
      const limit = direction === 'request' ? limits.maxRequestBytes : limits.maxResponseBytes;
      if (side.bytes + chunk.length > limit) {
        return direction === 'request' ? 'request_too_large' : 'response_too_large';
      }
      side.bytes += chunk.length;
      side.hash.update(chunk);
      return undefined;
    },

    digests() {
      return { requestSha256: request.hash.digest('hex'), responseSha256: response.hash.digest('hex') };
    },
  };
}
