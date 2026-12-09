// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('./test-helpers/mock-execa.test-utils').execaMockFactory());

import { PassThrough } from 'stream';
import { createCredentialStop } from './agent-run-credential-stop';
import { logger } from './logger';
import { mockExecaFn } from './test-helpers/mock-execa.test-utils';

describe('agent credential stop', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    mockExecaFn.mockReset();
  });

  it('redacts both streams, stops once, and waits for the stop to complete', async () => {
    let finishStop!: () => void;
    mockExecaFn.mockReturnValue(new Promise<void>(resolve => { finishStop = resolve; }));
    jest.spyOn(logger, 'error').mockImplementation(() => {});
    const credentialStop = createCredentialStop();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const outputs: Buffer[] = [];
    for (const source of [stdout, stderr]) {
      credentialStop.redactOutput(source)?.on('data', chunk => outputs.push(Buffer.from(chunk)));
    }

    const token = `ghp_${'a'.repeat(24)}`;
    stdout.end(`first=${token}\n`);
    stderr.end(`second=${token}\n`);

    expect(mockExecaFn).toHaveBeenCalledTimes(1);
    expect(mockExecaFn).toHaveBeenCalledWith(
      'docker', ['stop', '-t', '10', 'awf-agent'], expect.objectContaining({ reject: false }),
    );
    expect(Buffer.concat(outputs).toString()).not.toContain(token);
    expect(Buffer.concat(outputs).toString().match(/\[REDACTED_CREDENTIAL\]/g)).toHaveLength(2);
    const stopped = jest.fn();
    const result = credentialStop.waitForStop().then(stopped);
    await Promise.resolve();
    expect(stopped).not.toHaveBeenCalled();
    finishStop();
    await result;
    expect(stopped).toHaveBeenCalledTimes(1);
  });
});
