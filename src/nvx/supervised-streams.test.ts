import { PassThrough, Readable, Writable } from 'stream';
import { endStream, pump } from './supervised-streams';
import { readSupervisedStatus } from './supervised-status';

describe('NVX supervised streams', () => {
  it('pumps buffers and strings in order and permits an absent source', async () => {
    const chunks: Buffer[] = [];
    await pump(Readable.from(['one', Buffer.from('two')]), async (chunk) => {
      expect(Buffer.isBuffer(chunk)).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      chunks.push(chunk);
    });
    expect(Buffer.concat(chunks).toString()).toBe('onetwo');
    const destination = jest.fn();
    await pump(null, destination);
    expect(destination).not.toHaveBeenCalled();
  });

  it('propagates pump destination errors', async () => {
    const error = new Error('stderr sink failed');
    await expect(pump(Readable.from(['stderr']), async () => { throw error; })).rejects.toBe(error);
  });

  it('writes all bytes and ends the stream', async () => {
    const stream = new PassThrough();
    await endStream(stream, Buffer.from('bytes'));
    expect(stream.read()).toEqual(Buffer.from('bytes'));
    expect(stream.writableEnded).toBe(true);
  });

  it('propagates gate write errors', async () => {
    const error = new Error('pipe write failed');
    const stream = new Writable({
      write: (_chunk, _encoding, callback) => callback(error),
    });
    await expect(endStream(stream, Buffer.from('bytes'))).rejects.toBe(error);
  });
});

describe('NVX supervised status', () => {
  const ready = '{"event":"ready","openvmm":{"pid":3,"start_time":42}}\n';
  const exit = '{"event":"exited","category":"exit","status_code":17}\n';

  it('recognizes split records and resolves readiness before EOF', async () => {
    const stream = new PassThrough();
    const status = readSupervisedStatus(stream);
    stream.write(ready.slice(0, 10));
    stream.write(ready.slice(10));
    await expect(status.ready).resolves.toEqual({ pid: 3, startTime: 42 });
    expect(status.ended()).toBe(false);
    stream.write(exit.slice(0, -1));
    stream.end('\n');
    await expect(status.completed).resolves.toEqual({ exitCode: 17, category: 'guest-exit' });
  });

  it('reports interruption separately from a guest exit of 130', async () => {
    const status = readSupervisedStatus(Readable.from([ready + '{"event":"interrupted"}\n']));
    await expect(status.completed).resolves.toEqual({ exitCode: 130, category: 'cancelled' });
  });

  it.each([
    ready + exit.trimEnd(), ready, ready + ready, ready + exit + exit, exit,
    ready + exit.replace('17', '256'), ready + exit.replace('"exit"', '"unknown"'),
    ready.replace('42', '-1'), ready.replace('3', '1'), 'not-json\n',
    ' '.repeat(4096) + ready, 'x'.repeat(4096),
  ])('rejects malformed, missing or out-of-order status #%#', async (text) => {
    const status = readSupervisedStatus(Readable.from([text]));
    await expect(status.completed).rejects.toThrow();
    expect(status.ended()).toBe(true);
  });

  it('preserves a failure before readiness', async () => {
    const status = readSupervisedStatus(Readable.from([
      '{"event":"failed","code":"boot","message":"not ready"}\n',
    ]));
    await expect(status.ready).rejects.toThrow('NVX failed [boot]: not ready');
  });
});
