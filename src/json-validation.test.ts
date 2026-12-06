import { requireClosedKeys, requireObject, requireString } from './json-validation';

describe('requireObject', () => {
  it('returns plain JSON objects', () => {
    const value = { key: 'value' };

    expect(requireObject(value, 'value')).toBe(value);
  });

  it.each([null, undefined, false, true, 0, 1, '', 'value', [], ['value']])(
    'rejects non-object JSON values: %p',
    (value) => {
      expect(() => requireObject(value, 'value')).toThrow(
        'value must be a JSON object',
      );
    },
  );
});

describe('requireClosedKeys', () => {
  it('accepts exactly the expected keys regardless of order', () => {
    const expected = ['b', 'a'];
    expect(() => requireClosedKeys({ a: 1, b: 2 }, expected, 'value')).not.toThrow();
    expect(expected).toEqual(['b', 'a']);
  });

  it.each([{ a: 1 }, { a: 1, b: 2, c: 3 }, { a: 1, c: 3 }])(
    'rejects missing or unexpected keys: %p',
    value => {
      expect(() => requireClosedKeys(value, ['b', 'a'], 'value'))
        .toThrow('value must contain exactly: a, b');
    },
  );
});

describe('requireString', () => {
  it('returns a non-empty string unchanged', () => {
    expect(requireString(' ', 'value')).toBe(' ');
  });

  it.each([undefined, null, '', 0, false, [], {}])('rejects invalid values: %p', value => {
    expect(() => requireString(value, 'value')).toThrow('value must be a non-empty string');
  });
});
