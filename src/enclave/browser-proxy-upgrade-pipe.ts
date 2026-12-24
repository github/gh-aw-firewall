import type { Duplex } from 'stream';
import type { createExchangeMeter } from './browser-proxy-exchange-meter';
import type { createUpgradeFinalizer } from './browser-proxy-upgrade-finalize';

type Direction = 'request' | 'response';

export function createUpgradePipe(
  upstream: Duplex, clientSocket: Duplex, exchange: ReturnType<typeof createExchangeMeter>,
  { acceptData, abort }: Pick<ReturnType<typeof createUpgradeFinalizer>, 'acceptData' | 'abort'>,
) {
  const meter = (chunk: Buffer, direction: Direction): boolean => {
    if (!acceptData()) return false;
    const reason = exchange.measure(chunk, direction);
    if (!reason) return true;
    abort(reason);
    return false;
  };

  const forward = (source: Duplex, destination: Duplex, direction: Direction): void => {
    source.on('data', chunk => {
      if (meter(chunk, direction) && !destination.write(chunk)) source.pause();
    });
    destination.on('drain', () => source.resume());
  };

  return {
    meter,
    start(): void {
      forward(upstream, clientSocket, 'response');
      forward(clientSocket, upstream, 'request');
    },
  };
}
