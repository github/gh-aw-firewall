// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('./test-helpers/mock-execa.test-utils').execaMockFactory());

import { PassThrough } from 'stream';
import { createCredentialStop } from './agent-run-credential-stop';
import { logger } from './logger';
import { mockExecaFn } from './test-helpers/mock-execa.test-utils';

describe('agent credential stop', () => {
  const jwt = `eyJ${'a'.repeat(20)}.${'b'.repeat(30)}.${'c'.repeat(30)}`;

  afterEach(() => {
    jest.restoreAllMocks();
    mockExecaFn.mockReset();
  });

  it.each([undefined, 'invalid', '1'])('masks signed URLs with AWF_JWT_MASK_ONLY=%s', mode => {
    jest.replaceProperty(process, 'env', { ...process.env, AWF_JWT_MASK_ONLY: mode });
    const error = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const source = new PassThrough();
    let output = '';
    createCredentialStop().redactOutput(source)?.on('data', chunk => { output += chunk; });
    const url = 'https://uploads.linear.app/image?signature=';
    source.write(url + jwt.slice(0, 25));
    source.end(`${jwt.slice(25)}&size=1\n`);

    expect(output).toBe(`${url}${'[REDACTED_CREDENTIAL]'.padEnd(jwt.length, '*')}&size=1\n`);
    expect(mockExecaFn).toHaveBeenCalledTimes(mode === '1' ? 0 : 1);
    expect(error).toHaveBeenCalledTimes(mode === '1' ? 0 : 1);
  });

  it('still stops for a GitHub token after and alongside masked JWTs', () => {
    jest.replaceProperty(process, 'env', { ...process.env, AWF_JWT_MASK_ONLY: '1' });
    jest.spyOn(logger, 'error').mockImplementation(() => {});
    const source = new PassThrough();
    let output = '';
    createCredentialStop().redactOutput(source)?.on('data', chunk => { output += chunk; });
    source.write(`${jwt}\n`);
    expect(mockExecaFn).not.toHaveBeenCalled();
    const token = `ghp_${'a'.repeat(24)}`;
    source.end(`${token} ${jwt}\n`);
    expect(mockExecaFn).toHaveBeenCalledTimes(1);
    expect(output).not.toContain(token);
    expect(output).not.toContain(jwt);
    expect(output.match(/\[REDACTED_CREDENTIAL\]/g)).toHaveLength(3);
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
