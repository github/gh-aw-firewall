import type { CapturedOutputStream, ProtectedCommandOutputCapture } from './protected-command-output-capture';

interface ForwardStreamOptions {
  attempt: number;
  stream: CapturedOutputStream;
  capture?: ProtectedCommandOutputCapture;
  onStreamFailure: () => void;
}

export function forwardStream(
  source: NodeJS.ReadableStream | null,
  destination: NodeJS.WriteStream,
  { attempt, stream, capture, onStreamFailure }: ForwardStreamOptions,
): Promise<void> {
  return new Promise(resolve => {
    if (!source) {
      onStreamFailure();
      resolve();
      return;
    }
    let destinationUnavailable = false;
    let sourceEnded = false;
    let pendingWrites = 0;
    let settled = false;
    let waitingForDrain = false;
    const presentationFailures = new Set<'error' | 'closed' | 'backpressure'>();
    const cleanupDestinationListeners = (): void => {
      if (!sourceEnded || pendingWrites !== 0) return;
      destination.off('error', onDestinationError);
      destination.off('close', onDestinationClose);
      destination.off('drain', onDestinationDrain);
    };
    const settle = (): void => {
      cleanupDestinationListeners();
      if (sourceEnded && (pendingWrites === 0 || destinationUnavailable) && !settled) {
        settled = true;
        resolve();
      }
    };
    const markDestinationUnavailable = (reason: 'error' | 'closed' | 'backpressure'): void => {
      if (presentationFailures.has(reason)) return;
      presentationFailures.add(reason);
      destinationUnavailable = true;
      waitingForDrain = false;
      destination.off('drain', onDestinationDrain);
      capture?.recordPresentationFailure(stream, reason);
      settle();
    };
    const onDestinationDrain = (): void => {
      if (!waitingForDrain || destinationUnavailable) return;
      waitingForDrain = false;
      (source as NodeJS.ReadableStream & { resume?: () => void }).resume?.();
    };
    const onDestinationError = (): void => markDestinationUnavailable('error');
    const onDestinationClose = (): void => {
      if (!destination.writableFinished) markDestinationUnavailable('closed');
    };
    destination.on('error', onDestinationError);
    destination.once('close', onDestinationClose);
    destination.on('drain', onDestinationDrain);
    source.once('end', () => {
      sourceEnded = true;
      settle();
    });
    source.once('close', () => {
      if (!(source as NodeJS.ReadableStream & { readableEnded?: boolean }).readableEnded) {
        onStreamFailure();
      }
      sourceEnded = true;
      settle();
    });
    source.on('data', (value: Buffer | string) => {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      capture?.recordOutput(attempt, stream, chunk);
      if (destinationUnavailable) return;
      if (destination.destroyed || !destination.writable) {
        markDestinationUnavailable('closed');
        return;
      }
      try {
        pendingWrites++;
        const writeCompleted = (error?: Error | null): void => {
          if (error) markDestinationUnavailable('error');
          pendingWrites--;
          settle();
        };
        const canContinue = destination.write(chunk, writeCompleted);
        if (!canContinue && !destinationUnavailable) {
          if (capture) {
            markDestinationUnavailable('backpressure');
          } else {
            waitingForDrain = true;
            (source as NodeJS.ReadableStream & { pause?: () => void }).pause?.();
          }
        }
      } catch {
        markDestinationUnavailable('error');
        pendingWrites = Math.max(0, pendingWrites - 1);
        settle();
      }
    });
    source.on('error', () => {
      onStreamFailure();
      sourceEnded = true;
      settle();
    });
  });
}
