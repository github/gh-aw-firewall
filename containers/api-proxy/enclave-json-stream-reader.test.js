'use strict';

const { readDocument } = require('./enclave-json-stream-reader');

function read(...chunks) {
  const reader = readDocument();
  reader.next();
  for (const chunk of chunks) expect(reader.next(chunk).done).toBe(false);
  return reader.next(null).value;
}

test('projects only accounting fields and waits for EOF across chunks', () => {
  expect(read('{"response":{"us\\u00', '61ge":{"input_tokens":1', '2}},"other":{"usage":{}}}'))
    .toEqual({ response: { usage: { input_tokens: 12 } } });
});

test.each(['1e+]}', '1,]}', '1'])('rejects invalid skipped data after usage: %s', suffix => {
  expect(() => read('{"usage":{"input_tokens":12,"output_tokens":5},"other":[', suffix))
    .toThrow(SyntaxError);
});

test('limits the projection to 64 KiB independently of skipped text', () => {
  // Each key and array element costs one unit plus its string length.
  const size = 64 * 1024 - ('usage'.length + 1) - ('items'.length + 1);
  const items = Array(size / 4).fill('abc');
  const body = () => JSON.stringify({ text: 'x'.repeat(65536), usage: { items } });
  expect(read(body()).usage.items).toHaveLength(items.length);
  items.push('');
  expect(() => read(body())).toThrow(SyntaxError);
});
