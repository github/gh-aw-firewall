import { EventEmitter } from 'events';
import { forwardStream } from './agent-run-output-forwarder';
import type { ProtectedCommandOutputCapture } from './protected-command-output-capture';

function createHarness(withCapture = false) {
  const source = Object.assign(new EventEmitter(), {
    pause: jest.fn(),
    resume: jest.fn(),
    readableEnded: false,
  });
  const destination = Object.assign(new EventEmitter(), {
    writable: true,
    writableFinished: false,
    destroyed: false,
    write: jest.fn(),
  });
  const capture = withCapture ? {
    recordOutput: jest.fn(),
    recordPresentationFailure: jest.fn(),
  } as unknown as ProtectedCommandOutputCapture : undefined;
  const onStreamFailure = jest.fn();
  const forward = () => forwardStream(
    source as unknown as NodeJS.ReadableStream,
    destination as unknown as NodeJS.WriteStream,
    { attempt: 2, stream: 'stderr', capture, onStreamFailure },
  );
  return { source, destination, capture, onStreamFailure, forward };
}

describe('agent output forwarder', () => {
  it('waits for pending writes after the source ends and removes destination listeners', async () => {
    const { source, destination, capture, onStreamFailure, forward } = createHarness(true);
    let callback!: (error?: Error | null) => void;
    destination.write.mockImplementation((_chunk, cb) => { callback = cb; return true; });
    const done = jest.fn();
    const result = forward().then(done);

    source.emit('data', 'hello');
    source.emit('end');
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    expect(capture?.recordOutput).toHaveBeenCalledWith(2, 'stderr', Buffer.from('hello'));
    expect(destination.write).toHaveBeenCalledWith(Buffer.from('hello'), expect.any(Function));

    callback();
    await result;
    expect(onStreamFailure).not.toHaveBeenCalled();
    expect(destination.listenerCount('error')).toBe(0);
    expect(destination.listenerCount('close')).toBe(0);
    expect(destination.listenerCount('drain')).toBe(0);
  });

  it('pauses uncaptured output until the destination drains', async () => {
    const { source, destination, forward } = createHarness();
    destination.write.mockImplementation((_chunk, cb) => { cb(); return false; });
    const result = forward();
    source.emit('data', Buffer.from('first'));
    expect(source.pause).toHaveBeenCalledTimes(1);
    destination.emit('drain');
    destination.emit('drain');
    expect(source.resume).toHaveBeenCalledTimes(1);
    source.emit('end');
    await result;
  });

  it('continues capturing when presentation backpressures or fails', async () => {
    const { source, destination, capture, forward } = createHarness(true);
    let callback!: (error?: Error | null) => void;
    destination.write.mockImplementation((_chunk, cb) => { callback = cb; return false; });
    const result = forward();
    source.emit('data', Buffer.from('first'));
    source.emit('data', Buffer.from('second'));
    source.emit('end');
    await result;

    expect(destination.write).toHaveBeenCalledTimes(1);
    expect(capture?.recordOutput).toHaveBeenCalledTimes(2);
    expect(capture?.recordPresentationFailure).toHaveBeenCalledWith('stderr', 'backpressure');
    callback(new Error('broken pipe'));
    expect(capture?.recordPresentationFailure).toHaveBeenCalledWith('stderr', 'error');
    expect(destination.listenerCount('error')).toBe(0);
  });

  it('records a closed destination without losing captured bytes', async () => {
    const { source, destination, capture, forward } = createHarness(true);
    destination.destroyed = true;
    const result = forward();
    source.emit('data', Buffer.from('data'));
    source.emit('end');
    await result;
    expect(capture?.recordOutput).toHaveBeenCalledWith(2, 'stderr', Buffer.from('data'));
    expect(capture?.recordPresentationFailure).toHaveBeenCalledWith('stderr', 'closed');
    expect(destination.write).not.toHaveBeenCalled();
  });

  it('reports absent, errored, and prematurely closed sources', async () => {
    const { source, destination, onStreamFailure, forward } = createHarness();
    await forwardStream(null, destination as unknown as NodeJS.WriteStream, {
      attempt: 1, stream: 'stdout', onStreamFailure,
    });
    expect(onStreamFailure).toHaveBeenCalledTimes(1);
    const result = forward();
    source.emit('error', new Error('source failed'));
    await result;
    expect(onStreamFailure).toHaveBeenCalledTimes(2);

    const closed = createHarness();
    const closedResult = closed.forward();
    closed.source.emit('close');
    await closedResult;
    expect(closed.onStreamFailure).toHaveBeenCalledTimes(1);
  });
});
