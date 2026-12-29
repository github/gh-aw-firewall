'use strict';

// Telemetry can ignore malformed optional counters; enforcement cannot
// silently turn them into zero or fall back to another field.
const counters = new Set([
  'input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens',
  'cache_read_input_tokens', 'cache_creation_input_tokens', 'cached_tokens',
  'cache_write_tokens', 'token_count', 'promptTokenCount', 'candidatesTokenCount',
  'cachedContentTokenCount',
]);

// Read one JSON document, yielding for more text at chunk boundaries. Validate
// skipped values too: a usage prefix is not proof of a complete response.
function* readDocument() {
  let text = '';
  let pos = 0;
  // Bound the projection independently of skipped content and nesting.
  let remaining = 64 * 1024;
  function check(valid) {
    if (!valid) throw new SyntaxError('Invalid or over-limit enclave response');
  }

  function* peek() {
    while (text !== null && pos === text.length) {
      text = yield;
      pos = 0;
    }
    return text === null ? null : text[pos];
  }

  function* next() {
    while ((yield* peek()) !== null) {
      const space = /[ \t\r\n]+/y;
      space.lastIndex = pos;
      if (!space.test(text)) return text[pos];
      pos = space.lastIndex;
    }
    return null;
  }

  function* string() {
    pos++;
    let value = '';
    const special = /["\\\x00-\x1f]/g;
    while (true) {
      check((yield* peek()) !== null);
      special.lastIndex = pos;
      const match = special.exec(text);
      const end = match ? match.index : text.length;
      // No accounting key or token_type is this long. Never keep a
      // truncated prefix that could alias a recognized field.
      if (value !== null) {
        value = value.length + end - pos > 256 ? null : value + text.slice(pos, end);
      }
      pos = end;
      if (!match) continue;
      const c = text[pos++];
      if (c === '"') return value;
      check(c === '\\');
      const escape = yield* peek();
      check(escape !== null);
      pos++;
      let raw = '\\' + escape;
      if (escape === 'u') {
        for (let i = 0; i < 4; i++) {
          check((yield* peek()) !== null);
          raw += text[pos++];
        }
      }
      const decoded = JSON.parse('"' + raw + '"');
      if (value !== null) value += decoded;
    }
  }

  function* value(mode, depth) {
    check(depth <= 128);
    const c = yield* next();
    if (c === '"') return yield* string();
    if (c !== '{' && c !== '[') {
      if (mode === 'skip' && (c === '-' || (c >= '0' && c <= '9'))) {
        let state = 'start';
        while (true) {
          if ((yield* peek()) === null) break;
          while (pos < text.length) {
            const ch = text[pos];
            const digit = ch >= '0' && ch <= '9';
            if (state === 'start' && ch === '-') state = 'sign';
            else if ((state === 'start' || state === 'sign') && ch === '0') state = 'zero';
            else if ((state === 'start' || state === 'sign') && ch >= '1' && ch <= '9') state = 'integer';
            else if (state === 'integer' && digit) { /* continue */ }
            else if ((state === 'integer' || state === 'zero') && ch === '.') state = 'dot';
            else if ((state === 'dot' || state === 'fraction') && digit) state = 'fraction';
            else if ((state === 'integer' || state === 'zero' || state === 'fraction') && (ch === 'e' || ch === 'E')) state = 'exponent';
            else if (state === 'exponent' && (ch === '+' || ch === '-')) state = 'exponentSign';
            else if ((state === 'exponent' || state === 'exponentSign' || state === 'exponentDigits') && digit) state = 'exponentDigits';
            else {
              check(!digit || state !== 'zero');
              check(state === 'zero' || state === 'integer' || state === 'fraction' || state === 'exponentDigits');
              return null;
            }
            pos++;
          }
        }
        check(state === 'zero' || state === 'integer' || state === 'fraction' || state === 'exponentDigits');
        return null;
      }
      let literal = '';
      let ch;
      while ((ch = yield* peek()) !== null && /[a-zA-Z0-9+.-]/.test(ch)) {
        check(literal.length < 128);
        literal += ch;
        pos++;
      }
      const scalar = JSON.parse(literal);
      check(typeof scalar !== 'number' || Number.isFinite(scalar));
      return scalar;
    }

    const array = c === '[';
    const close = array ? ']' : '}';
    const result = array ? [] : Object.create(null);
    pos++;
    if ((yield* next()) !== close) {
      while (true) {
        let key;
        if (!array) {
          check((yield* next()) === '"');
          key = yield* string();
          check((yield* next()) === ':');
          pos++;
        }
        let child = 'skip';
        if (mode === 'usage') child = 'usage';
        else if (mode === 'root' && key === 'response') child = 'response';
        else if (mode !== 'skip' && (key === 'usage' || key === 'copilot_usage' ||
          (mode === 'root' && key === 'usageMetadata'))) child = 'usage';

        const item = yield* value(child, depth + 1);
        if (child !== 'skip') {
          remaining -= 1 + (key?.length || 0) + (typeof item === 'string' ? item.length : 0);
          check(remaining >= 0);
          if (array) {
            result.push(item);
          } else {
            check(key !== null && !Object.hasOwn(result, key));
            if (counters.has(key)) check(Number.isSafeInteger(item) && item >= 0);
            if (key === 'input_tokens_include_cache') check(typeof item === 'boolean');
            result[key] = item;
          }
        }
        const delimiter = yield* next();
        if (delimiter === close) break;
        check(delimiter === ',');
        pos++;
      }
    }
    pos++;
    return result;
  }

  check((yield* next()) === '{');
  const document = yield* value('root', 0);
  check((yield* next()) === null);
  return document;
}

module.exports = { readDocument };
