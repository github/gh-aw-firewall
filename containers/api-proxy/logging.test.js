'use strict';

const {
  generateRequestId, sanitizeForLog, logRequest, logRequestShape, SESSION_EVENT_MAX_BYTES, SESSION_EVENT_MARKER_RESERVE,
} = require('./logging');
const fs = require('fs');
const os = require('os');
const path = require('path');

describe('logging', () => {
  let directory;
  let stdoutSpy;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-session-events-'));
    jest.replaceProperty(process, 'env', { ...process.env, AWF_TOKEN_LOG_DIR: directory });
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  describe('durable native-session metadata', () => {
    it('persists output-cap steering metadata without the notice text', () => {
      logRequest('info', 'token_steering', {
        request_id: 'request-1', trigger: 'hit', threshold: null,
        conversation: '0123456789ab', output_tokens: 100, output_cap: 100, message: 'PRIVATE',
      });
      const contents = fs.readFileSync(path.join(directory, 'proxy-events.jsonl'), 'utf8');
      expect(JSON.parse(contents)).toEqual({
        timestamp: expect.any(String), event: 'token_steering', level: 'info',
        request_id: 'request-1', trigger: 'hit', threshold: null,
        conversation: '0123456789ab', output_tokens: 100, output_cap: 100,
      });
      expect(contents).not.toContain('PRIVATE');
    });

    it('persists console-only steering without changing stdout or retaining diagnostics', () => {
      logRequest('info', 'timeout_steering', {
        request_id: 'request-1', trigger: 'little_left', threshold: null,
        conversation: '0123456789ab', message: 'PRIVATE-PROMPT\nPRIVATE-RESPONSE',
        response_body: 'PRIVATE', headers: { authorization: 'PRIVATE' },
      });
      const file = path.join(directory, 'proxy-events.jsonl');
      const contents = fs.readFileSync(file, 'utf8');
      expect(JSON.parse(contents)).toEqual({
        timestamp: expect.any(String), event: 'timeout_steering', level: 'info',
        request_id: 'request-1', trigger: 'little_left', threshold: null, conversation: '0123456789ab',
      });
      expect(contents.endsWith('\n')).toBe(true);
      expect(contents).not.toContain('PRIVATE');
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(stdoutSpy.mock.calls[0][0]).message).toContain('PRIVATE-PROMPT\nPRIVATE-RESPONSE');
    });

    it('drops non-identifier errors and unexpected timestamp payloads', () => {
      logRequest('warn', 'upstream_error_response', {
        timestamp: { prompt: 'PRIVATE' }, status: 400,
        error_code: 'invalid_request', error_type: 'PRIVATE DIAGNOSTIC', error_param: '/PRIVATE',
        model: 'https://example.com', provider: 'copilot',
      });
      expect(JSON.parse(fs.readFileSync(path.join(directory, 'proxy-events.jsonl'), 'utf8'))).toEqual({
        event: 'upstream_error_response', level: 'warn', status: 400,
        error_code: 'invalid_request', provider: 'copilot',
      });
    });

    it.each(['symlink', 'hardlink'])('does not append through a preexisting %s', kind => {
      const outside = path.join(directory, 'outside');
      fs.writeFileSync(outside, 'DO NOT CHANGE');
      const file = path.join(directory, 'proxy-events.jsonl');
      if (kind === 'symlink') fs.symlinkSync(outside, file);
      else fs.linkSync(outside, file);
      expect(() => logRequest('info', 'startup')).not.toThrow();
      expect(fs.readFileSync(outside, 'utf8')).toBe('DO NOT CHANGE');
    });

    it('caps an existing log and leaves a persistent overflow marker on the first dropped event', () => {
      logRequest('info', 'startup');
      const file = path.join(directory, 'proxy-events.jsonl');
      const marker = path.join(directory, 'proxy-events.overflow');
      const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
      try {
        const recordLength = fs.fstatSync(fd).size;
        fs.ftruncateSync(fd, SESSION_EVENT_MAX_BYTES - SESSION_EVENT_MARKER_RESERVE - recordLength);
        logRequest('info', 'startup');
        expect(fs.fstatSync(fd).size).toBe(SESSION_EVENT_MAX_BYTES - SESSION_EVENT_MARKER_RESERVE);
        expect(fs.existsSync(marker)).toBe(false);
        logRequest('info', 'startup');
        logRequest('info', 'startup');
        expect(fs.fstatSync(fd).size).toBeLessThanOrEqual(SESSION_EVENT_MAX_BYTES);
        const markerStat = fs.statSync(marker);
        expect(markerStat.size).toBe(0);
        expect(markerStat.mode & 0o777).toBe(0o600);
        expect(stdoutSpy).toHaveBeenCalledTimes(5);
        expect(fs.readFileSync(fd, 'utf8')).toContain('{"event":"proxy_events_incomplete","reason":"overflow"}');
      } finally {
        fs.closeSync(fd);
      }
    });

    it('records an in-band overflow sentinel if the sidecar cannot be created', () => {
      const file = path.join(directory, 'proxy-events.jsonl');
      fs.writeFileSync(file, '');
      fs.truncateSync(file, SESSION_EVENT_MAX_BYTES - SESSION_EVENT_MARKER_RESERVE);
      const open = fs.openSync;
      const spy = jest.spyOn(fs, 'openSync').mockImplementation((name, ...args) => {
        if (String(name).endsWith('proxy-events.overflow')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return open(name, ...args);
      });
      try {
        logRequest('info', 'startup');
        expect(fs.readFileSync(file, 'utf8')).toContain('{"event":"proxy_events_incomplete","reason":"overflow"}');
        expect(fs.existsSync(path.join(directory, 'proxy-events.overflow'))).toBe(false);
        expect(stdoutSpy.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
          expect.objectContaining({ event: 'proxy_events_incomplete', reason: 'overflow' }));
      } finally {
        spy.mockRestore();
      }
    });

    it('reports a write error in-band and through the sidecar and stdout', () => {
      const write = fs.writeFileSync;
      let failed = false;
      const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation((fd, ...args) => {
        if (typeof fd === 'number' && !failed) {
          failed = true;
          throw Object.assign(new Error('disk error'), { code: 'EIO' });
        }
        return write(fd, ...args);
      });
      try {
        expect(() => logRequest('info', 'startup')).not.toThrow();
        expect(fs.readFileSync(path.join(directory, 'proxy-events.jsonl'), 'utf8'))
          .toContain('{"event":"proxy_events_incomplete","reason":"write_error"}');
        expect(fs.existsSync(path.join(directory, 'proxy-events.overflow'))).toBe(true);
        expect(stdoutSpy.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
          expect.objectContaining({ event: 'proxy_events_incomplete', reason: 'write_error' }));
      } finally {
        spy.mockRestore();
      }
    });

    it('reports on stdout when both durable error signals fail', () => {
      const open = fs.openSync;
      const openSpy = jest.spyOn(fs, 'openSync').mockImplementation((name, ...args) => {
        if (String(name).endsWith('proxy-events.overflow')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return open(name, ...args);
      });
      const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw new Error('disk error'); });
      try {
        expect(() => logRequest('info', 'startup')).not.toThrow();
        expect(stdoutSpy.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
          expect.objectContaining({ event: 'proxy_events_incomplete', reason: 'write_error' }));
        expect(fs.existsSync(path.join(directory, 'proxy-events.overflow'))).toBe(false);
        expect(fs.existsSync(path.join(directory, 'proxy-events.jsonl'))).toBe(false);
        logRequest('info', 'later_event');
        expect(fs.existsSync(path.join(directory, 'proxy-events.jsonl'))).toBe(false);
      } finally {
        openSpy.mockRestore();
        writeSpy.mockRestore();
      }
    });

    it('does not follow a preexisting overflow marker symlink', () => {
      const outside = path.join(directory, 'outside');
      fs.writeFileSync(outside, 'DO NOT CHANGE');
      fs.symlinkSync(outside, path.join(directory, 'proxy-events.overflow'));
      fs.writeFileSync(path.join(directory, 'proxy-events.jsonl'), '');
      fs.truncateSync(path.join(directory, 'proxy-events.jsonl'), SESSION_EVENT_MAX_BYTES);
      expect(() => logRequest('info', 'startup')).not.toThrow();
      expect(fs.readFileSync(outside, 'utf8')).toBe('DO NOT CHANGE');
    });

    it('does not fail requests when evidence persistence is unavailable', () => {
      fs.writeFileSync(path.join(directory, 'not-a-directory'), '');
      process.env.AWF_TOKEN_LOG_DIR = path.join(directory, 'not-a-directory', 'events');
      expect(() => logRequest('info', 'request_start')).not.toThrow();
      expect(stdoutSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('generateRequestId', () => {
    it('should return a valid UUID v4 format', () => {
      const id = generateRequestId();
      const uuidV4Regex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      expect(id).toMatch(uuidV4Regex);
    });

    it('should return unique values on each call', () => {
      const ids = new Set();
      for (let i = 0; i < 100; i++) {
        ids.add(generateRequestId());
      }
      expect(ids.size).toBe(100);
    });
  });

  describe('sanitizeForLog', () => {
    it('should strip control characters', () => {
      const input = 'hello\x00world\x1f\x7ftest';
      expect(sanitizeForLog(input)).toBe('helloworldtest');
    });

    it('should limit string length to default 200 chars', () => {
      const input = 'a'.repeat(300);
      expect(sanitizeForLog(input)).toHaveLength(200);
    });

    it('should respect custom maxLen', () => {
      const input = 'a'.repeat(100);
      expect(sanitizeForLog(input, 50)).toHaveLength(50);
    });

    it('should return empty string for non-string input', () => {
      expect(sanitizeForLog(null)).toBe('');
      expect(sanitizeForLog(undefined)).toBe('');
      expect(sanitizeForLog(123)).toBe('');
      expect(sanitizeForLog({})).toBe('');
    });

    it('should pass through normal strings unchanged', () => {
      expect(sanitizeForLog('hello world')).toBe('hello world');
    });

    it('should strip newlines and tabs', () => {
      expect(sanitizeForLog('line1\nline2\ttab')).toBe('line1line2tab');
    });
  });

  describe('logRequest', () => {
    it('should output valid JSON to stdout', () => {
      logRequest('info', 'test_event');
      expect(stdoutSpy).toHaveBeenCalledTimes(1);
      const output = stdoutSpy.mock.calls[0][0];
      expect(() => JSON.parse(output)).not.toThrow();
    });

    it('should include timestamp in ISO 8601 format', () => {
      logRequest('info', 'test_event');
      const parsed = JSON.parse(stdoutSpy.mock.calls[0][0]);
      // ISO 8601 format: YYYY-MM-DDTHH:mm:ss.sssZ
      expect(parsed.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });

    it('should include level and event', () => {
      logRequest('warn', 'request_error');
      const parsed = JSON.parse(stdoutSpy.mock.calls[0][0]);
      expect(parsed.level).toBe('warn');
      expect(parsed.event).toBe('request_error');
    });

    it('should merge additional fields', () => {
      logRequest('info', 'request_start', { request_id: 'abc-123', provider: 'openai' });
      const parsed = JSON.parse(stdoutSpy.mock.calls[0][0]);
      expect(parsed.request_id).toBe('abc-123');
      expect(parsed.provider).toBe('openai');
    });

    it('redacts the sensitive OpenAI target from every logged string field', () => {
      const previous = process.env.AWF_SENSITIVE_OPENAI_TARGET;
      process.env.AWF_SENSITIVE_OPENAI_TARGET = ['lb', 'secret', 'example', 'com'].join('.');
      try {
        logRequest('info', 'request_complete', {
          upstream_host: 'LB.Secret.Example.Com',
          message: 'Custom target lb.secret.example.com; validation skipped',
        });
        const parsed = JSON.parse(stdoutSpy.mock.calls[0][0]);
        expect(JSON.stringify(parsed)).not.toContain('secret.example.com');
        expect(parsed.upstream_host).toBe('[REDACTED]');
      } finally {
        if (previous === undefined) delete process.env.AWF_SENSITIVE_OPENAI_TARGET;
        else process.env.AWF_SENSITIVE_OPENAI_TARGET = previous;
      }
    });

    it('should not include undefined fields', () => {
      logRequest('info', 'test', { a: undefined, b: 'value' });
      const parsed = JSON.parse(stdoutSpy.mock.calls[0][0]);
      expect(parsed.b).toBe('value');
      expect('a' in parsed).toBe(false);
    });

    it('should end line with newline character', () => {
      logRequest('info', 'test');
      const output = stdoutSpy.mock.calls[0][0];
      expect(output.endsWith('\n')).toBe(true);
    });

    it('should support all log levels', () => {
      for (const level of ['debug', 'info', 'warn', 'error']) {
        stdoutSpy.mockClear();
        logRequest(level, 'test');
        const parsed = JSON.parse(stdoutSpy.mock.calls[0][0]);
        expect(parsed.level).toBe(level);
      }
    });

    it('should support all event types', () => {
      const events = ['request_start', 'request_complete', 'request_error', 'startup'];
      for (const event of events) {
        stdoutSpy.mockClear();
        logRequest('info', event);
        const parsed = JSON.parse(stdoutSpy.mock.calls[0][0]);
        expect(parsed.event).toBe(event);
      }
    });

    describe('logRequestShape', () => {
      let stdoutSpy;

      beforeEach(() => {
        stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
      });

      afterEach(() => {
        stdoutSpy.mockRestore();
      });

      it.each(['copilot', 'openai'])('counts %s Responses message and tool-output parts without payloads', provider => {
        const body = Buffer.from(JSON.stringify({
          model: 'private-model',
          instructions: 'private instructions',
          input: [
            { role: 'user', content: [
              { type: 'input_text', text: 'private prompt' },
              { type: 'input_image', image_url: 'data:image/png;base64,cHJpdmF0ZQ==' },
            ] },
            { type: 'function_call', name: 'private tool', arguments: 'private arguments' },
            { type: 'function_call_output', call_id: 'private call', output: [
              { type: 'input_text', text: 'private result' },
              { type: 'input_image', image_url: 'https://private.example/image.png' },
            ] },
          ],
        }));
        const original = Buffer.from(body);
        logRequestShape(body, provider, 'req-shape', 'inbound');
        const output = stdoutSpy.mock.calls[0][0];
        expect(JSON.parse(output)).toEqual({
          timestamp: expect.any(String), level: 'debug', event: 'request_shape',
          request_id: 'req-shape', provider, stage: 'inbound', body_bytes: body.length,
          input_item_types: { message: 1, function_call: 1, function_call_output: 1 },
          content_part_types: { input_text: 1, input_image: 1 },
          tool_output_part_types: { input_text: 1, input_image: 1 },
        });
        expect(output).not.toMatch(/private|cHJpdmF0ZQ==|image_url|arguments|instructions/);
        expect(body).toEqual(original);
      });

      it('distinguishes string tool outputs and supports Chat Completions content', () => {
        logRequestShape(Buffer.from(JSON.stringify({
          input: [{ type: 'function_call_output', output: 'Viewed image file successfully.' }],
        })), 'copilot', 'req-text', 'inbound');
        expect(JSON.parse(stdoutSpy.mock.calls[0][0]).tool_output_part_types).toEqual({ text: 1 });
        expect(stdoutSpy.mock.calls[0][0]).not.toContain('Viewed image');
        logRequestShape(Buffer.from(JSON.stringify({
          messages: [{ role: 'user', content: [
            { type: 'text', text: 'private' }, { type: 'image_url', image_url: { url: 'private' } },
          ] }],
        })), 'copilot', 'req-chat', 'upstream');
        expect(JSON.parse(stdoutSpy.mock.calls[1][0]).content_part_types).toEqual({ text: 1, image_url: 1 });
      });

      it('buckets unknown or malformed types without logging arbitrary labels', () => {
        logRequestShape(Buffer.from(JSON.stringify({
          input: [
            { type: 'private\nlabel', content: [null, { type: '__proto__' }, { type: 'private secret' }] },
            null,
          ],
        })), 'copilot', 'req-unknown', 'inbound');
        expect(JSON.parse(stdoutSpy.mock.calls[0][0])).toMatchObject({
          input_item_types: { unknown: 2 }, content_part_types: { unknown: 3 },
        });
        expect(stdoutSpy.mock.calls[0][0]).not.toMatch(/private|__proto__/);
      });

      it.each(['invalid JSON', 'null', '[]'])('handles unrecognized body %s without throwing', value => {
        logRequestShape(Buffer.from(value), 'copilot', 'req-invalid', 'inbound');
        expect(JSON.parse(stdoutSpy.mock.calls[0][0])).toMatchObject({ body_format: 'unrecognized' });
        expect(stdoutSpy.mock.calls[0][0]).not.toContain(value);
      });

      it('skips empty bodies and other providers', () => {
        logRequestShape(Buffer.alloc(0), 'copilot', 'req-empty', 'inbound');
        logRequestShape(Buffer.from('{}'), 'anthropic', 'req-other', 'inbound');
        expect(stdoutSpy).not.toHaveBeenCalled();
      });
    });
  });
});
