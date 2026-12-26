'use strict';

const { PassThrough, Readable } = require('stream');
const { gzipSync } = require('zlib');
const { trackEnclaveJsonUsage } = require('./enclave-json-usage');
const { trackTokenUsage } = require('./token-tracker-http');

const valid = '{"usage":{"input_tokens":12,"output_tokens":5}}';

function setup(overrides = {}) {
  const response = Object.assign(new PassThrough(), { headers: {}, statusCode: 200 }, overrides);
  let resolve;
  const done = new Promise(r => { resolve = r; });
  const attempt = { settle: jest.fn(resolve), settleMissing: jest.fn(resolve) };
  trackEnclaveJsonUsage(response, null, attempt);
  return { response, attempt, done };
}

test('validates across byte boundaries and uses the provider cache breakdown', async () => {
  const { response, attempt, done } = setup();
  const body = String.raw`{"text":"🦊 \"usage\"","us\u0061ge":{"prompt_tokens":11,"completion_tokens":2},
    "copilot_usage":{"token_details":[{"token_type":"input","token_count":7},{"token_type":"cache_write","token_count":4}]}}`;
  for (const byte of Buffer.from(body)) response.emit('data', Buffer.from([byte]));
  response.emit('end');
  response.emit('close');
  await done;
  expect(attempt.settle).toHaveBeenCalledWith(expect.objectContaining({
    input_tokens: 7, output_tokens: 2, cache_write_tokens: 4,
  }));
  expect(attempt.settleMissing).not.toHaveBeenCalled();
});

test.each([
  ['missing', '{}'],
  ['nested decoy', `{"output":[${valid}]}`],
  ['partial', '{"usage":{"input_tokens":12}}'],
  ['wrong type', '{"usage":{"input_tokens":"12","output_tokens":5}}'],
  ['invalid cache', '{"usage":{"input_tokens":1,"output_tokens":2,"cache_read_input_tokens":"3"}}'],
  ['missing Copilot breakdown count', '{"usage":{"prompt_tokens":1000,"completion_tokens":5},"copilot_usage":{"token_details":[{"token_type":"input","token_count":1},{"token_type":"cache_write"}]}}'],
  ['missing nested Copilot breakdown count', '{"usage":{"prompt_tokens":1000,"completion_tokens":5},"response":{"copilot_usage":{"token_details":[{"token_type":"cache_read"}]}}}'],
  ['invalid Copilot breakdown count', '{"usage":{"prompt_tokens":1000,"completion_tokens":5},"copilot_usage":{"token_details":[{"token_type":"output","token_count":null}]}}'],
  ['negative', '{"usage":{"input_tokens":-1,"output_tokens":2}}'],
  ['unsafe', '{"usage":{"input_tokens":9007199254740992,"output_tokens":5}}'],
  ['duplicate', `{"usage":{},${valid.slice(1)}`],
  ['truncated', valid.slice(0, -1)],
  ['trailing document', valid + '{}'],
  ['bad escape', `{"text":"\\x",${valid.slice(1)}`],
  ['malformed array', `{"items":[1,],${valid.slice(1)}`],
  ['invalid skipped leading zero', `{"x":01,${valid.slice(1)}`],
  ['invalid skipped exponent', `{"x":1e+,${valid.slice(1)}`],
  ['invalid skipped decimal', `{"x":1.,${valid.slice(1)}`],
  ['invalid UTF-8', Buffer.concat([Buffer.from('{"x":"'), Buffer.from([255]), Buffer.from(`",${valid.slice(1)}`)])],
  ['excess depth', `{"x":${'['.repeat(130)}0${']'.repeat(130)},${valid.slice(1)}`],
  ['excess usage metadata', `{"usage":{"input_tokens":1,"output_tokens":2,"extra":[${'"xxxxxxxxxxxxxxxx",'.repeat(4096)}0]}}`],
  ['failed status', valid, { statusCode: 500 }],
  ['incomplete HTTP message', valid, { complete: false }],
  ['unsupported encoding', valid, { headers: { 'content-encoding': 'unknown' } }],
])('rejects %s', async (_, body, overrides = {}) => {
  const { response, attempt, done } = setup(overrides);
  response.emit('data', Buffer.from(body));
  response.emit('end');
  await done;
  expect(attempt.settleMissing).toHaveBeenCalledTimes(1);
  expect(attempt.settle).not.toHaveBeenCalled();
});

test.each(['aborted', 'close', 'error'])('rejects %s even after a complete JSON prefix', async event => {
  const { response, attempt, done } = setup();
  response.emit('data', Buffer.from(valid));
  response.emit(event);
  response.emit('end');
  await done;
  expect(attempt.settleMissing).toHaveBeenCalledTimes(1);
  expect(attempt.settle).not.toHaveBeenCalled();
});

test.each([true, false])('requires a clean gzip flush (complete: %s)', async complete => {
  const response = Object.assign(new PassThrough(), { headers: { 'content-encoding': 'gzip' }, statusCode: 200 });
  const result = new Promise(resolve => {
    trackTokenUsage(response, {
      startTime: Date.now(), provider: 'openai',
      jsonBudget: { settle: resolve, settleMissing: () => resolve(null) },
    });
  });
  const compressed = gzipSync(`{"text":"${'x'.repeat(6 * 1024 * 1024)}",${valid.slice(1)}`);
  response.end(complete ? compressed : compressed.subarray(0, -4));
  expect(await result).toEqual(complete ? expect.objectContaining({ input_tokens: 12, output_tokens: 5 }) : null);
});

test('accepts long skipped numbers across chunks without retaining them', async () => {
  const { response, attempt, done } = setup();
  for (const part of ['{"metadata":[-', '1'.repeat(10000), '.23e+', '9'.repeat(10000), `],${valid.slice(1)}`]) {
    response.write(part);
  }
  response.end();
  await done;
  expect(attempt.settle).toHaveBeenCalledWith(expect.objectContaining({ input_tokens: 12, output_tokens: 5 }));
});

test('yields and applies backpressure while validating large skipped arrays', async () => {
  const body = Buffer.from(`{"metadata":[${'123,'.repeat(2 * 1024 * 1024)}0],${valid.slice(1)}`);
  const response = Object.assign(Readable.from([body]), { headers: {}, statusCode: 200 });
  let settled = false;
  const result = new Promise(resolve => trackEnclaveJsonUsage(response, null, {
    settle: usage => { settled = true; resolve(usage); },
    settleMissing: () => { settled = true; resolve(null); },
  }));
  await new Promise(resolve => setImmediate(resolve));
  expect(settled).toBe(false);
  expect(response.isPaused()).toBe(true);
  expect(await result).toEqual(expect.objectContaining({ input_tokens: 12, output_tokens: 5 }));
});
