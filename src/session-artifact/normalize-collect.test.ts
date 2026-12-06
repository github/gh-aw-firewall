import {
  collect, json, orderSources, timestampKey, type EvidenceCollection, type NativeEvent,
} from './normalize-collect';
import { MAX_LINE_BYTES } from './evidence-reader';

describe('session evidence normalization and ordering', () => {
  function context(): EvidenceCollection {
    return { sources: [], phase: 'detection', fail: jest.fn() };
  }

  function event(id: string, timestamp?: string | number, type = 'firewall.token_usage'): NativeEvent {
    return {
      type, timestamp, data: { requestId: id },
      provenance: { component: 'api-proxy', phase: 'agent', path: 'token-usage.jsonl', index: 0 },
    };
  }

  it('filters malformed and skipped records without gaps in provenance indexes', () => {
    const collection = context();
    const contents = [
      'not-json', 'null', JSON.stringify({ event: 'model_routing', stage: 'selection' }),
      ...['first', 'second'].map(request_id => JSON.stringify({
        event: 'token_usage', request_id, input_tokens: 1, prompt: 'PRIVATE',
      })),
    ].join('\n');
    expect(collect(collection, contents, 'proxy.log', 'api-proxy', 'proxy', false,
      ['firewall.model_routing'])).toBe(2);
    expect(collection.sources[0].map(value => value.provenance)).toEqual([0, 1].map(index => ({
      component: 'api-proxy', phase: 'detection', path: 'proxy.log', index,
    })));
    expect(JSON.stringify(collection.sources)).not.toContain('PRIVATE');
    expect(collection.fail).not.toHaveBeenCalled();
  });

  it('leaves absent sources out and rejects oversized lines', () => {
    const collection = context();
    expect(collect(collection, undefined, 'audit.jsonl', 'squid', 'http')).toBe(0);
    expect(collection.sources).toEqual([]);
    expect(collect(collection, 'x'.repeat(MAX_LINE_BYTES + 1), 'audit.jsonl', 'squid', 'http')).toBe(0);
    expect(collection.sources).toEqual([[]]);
    expect(collection.fail).toHaveBeenCalledTimes(1);
  });

  it('uses the source size limit for a single JSON document', () => {
    const collection = context();
    const contents = JSON.stringify({
      endpoints: [{ provider: 'openai', models: ['model'] }],
      ignored: 'x'.repeat(MAX_LINE_BYTES + 1),
    }, null, 2);
    expect(collect(collection, contents, 'models.json', 'api-proxy', 'inventory', true)).toBe(1);
    expect(collection.fail).not.toHaveBeenCalled();
    expect(collection.sources[0][0].type).toBe('model.inventory');
  });

  it('orders nanosecond clocks while retaining source-local order and missing clocks', () => {
    const before = event('before');
    const late = event('late', '2026-11-30T12:00:02.000000002Z');
    const regression = event('regression', '2026-11-30T12:00:01.000Z');
    const after = event('after');
    const earlier = event('earlier', '2026-11-30T12:00:02.000000001Z');
    const unclocked = event('unclocked');
    expect(orderSources([[before, late, regression, after], [earlier], [unclocked]]))
      .toEqual([earlier, before, late, regression, after, unclocked]);
    expect(before.timestamp).toBeUndefined();
    expect(regression.timestamp).toBe('2026-11-30T12:00:01.000Z');
  });

  it('uses stable source order to break timestamp ties', () => {
    const first = event('first', 1000);
    const second = event('second', 1000);
    const third = event('third', 1000);
    expect(orderSources([[first, second], [third]])).toEqual([first, second, third]);
  });

  it('normalizes seconds, milliseconds and offset ISO clocks to the same key', () => {
    expect(timestampKey(event('http', 1, 'firewall.http_access'))).toBe(1_000_000_000n);
    expect(timestampKey(event('usage', 1000))).toBe(1_000_000_000n);
    expect(timestampKey(event('iso', '1970-01-01T01:00:01.000000002+01:00'))).toBe(1_000_000_002n);
    for (const timestamp of [undefined, NaN, Infinity, Number.MAX_VALUE, 'invalid', '2026-11-30']) {
      expect(timestampKey(event('invalid', timestamp))).toBeUndefined();
    }
  });

  it('tolerates absent or malformed JSON without inventing records', () => {
    expect(json(undefined)).toBeUndefined();
    expect(json('not-json')).toBeUndefined();
    expect(json('null')).toBeNull();
    expect(json('{}')).toEqual({});
  });
});
