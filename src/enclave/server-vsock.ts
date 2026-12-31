import { createConnection } from 'net';
import { Duplex } from 'stream';
import { ServerHttpConnectError, type ServerHttpConnectResult } from './server-http';

export function connectServerVsock(
  socketPath: string,
  timeoutMs: number,
  guestPort = 5001,
): ServerHttpConnectResult {
  const socket = createConnection({ path: socketPath, allowHalfOpen: true });
  let ready = false;
  let connected = false;
  let line = '';
  let failure: Error | undefined;
  let timer: NodeJS.Timeout | undefined;
  // Duplex serializes writes, so only one write (or final) can await the handshake.
  let pending: ((error?: Error) => void) | undefined;
  const stream = new Duplex({
    allowHalfOpen: true,
    read() {
      socket.resume();
    },
    write(chunk, _encoding, callback) {
      if (ready) socket.write(chunk, callback);
      else pending = error => error ? callback(error) : socket.write(chunk, callback);
    },
    final(callback) {
      if (ready) socket.end(callback);
      else pending = error => error ? callback(error) : socket.end(callback);
    },
    destroy(error, callback) {
      failure = error ?? undefined;
      socket.destroy();
      pending?.(error ?? new Error('Server vsock closed'));
      pending = undefined;
      callback(error);
    },
  });
  // Shutdown awaits only settled; destroy(error) also emits on the Duplex.
  stream.on('error', () => undefined);
  const settled = new Promise<void>((resolve, reject) => {
    socket.once('close', () => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else resolve();
    });
  });
  socket.once('connect', () => socket.write(`CONNECT ${guestPort}\n`));
  socket.on('error', () => stream.destroy(connected
    ? new Error('Server vsock transport failed')
    : new ServerHttpConnectError('Server vsock transport failed')));
  socket.once('end', () => {
    if (ready) stream.push(null);
    else stream.destroy(new ServerHttpConnectError('Incomplete server vsock handshake'));
  });
  socket.on('data', (chunk: Buffer) => {
    if (!ready) {
      // Cloud Hypervisor returns the assigned u32 peer port, not the guest port.
      const lf = chunk.indexOf(10);
      const length = lf === -1 ? chunk.length : lf;
      if (line.length + length > 13) {
        stream.destroy(new ServerHttpConnectError('Oversized server vsock handshake'));
        return;
      }
      line += chunk.toString('latin1', 0, length);
      if (lf === -1) return;
      if (!/^OK [1-9][0-9]{0,9}$/.test(line) || Number(line.slice(3)) > 0xffffffff) {
        stream.destroy(new ServerHttpConnectError('Invalid server vsock handshake'));
        return;
      }
      ready = true;
      clearTimeout(timer);
      const releasePending = () => {
        connected = true;
        pending?.();
        pending = undefined;
      };
      if (guestPort === 5001) {
        socket.write(`AWF/1 ${timeoutMs}\n`, error => {
          if (error) {
            stream.destroy(new ServerHttpConnectError('Server vsock transport failed'));
            return;
          }
          releasePending();
        });
      } else {
        releasePending();
      }
      chunk = chunk.subarray(lf + 1);
    }
    if (chunk.length && !stream.push(chunk)) socket.pause();
  });
  // Let the broker register its overall deadline first so it reports `timeout`.
  queueMicrotask(() => {
    if (!stream.destroyed && !ready) {
      timer = setTimeout(() => stream.destroy(new ServerHttpConnectError('Server vsock handshake timed out')), timeoutMs);
    }
  });
  return { stream, settled };
}
