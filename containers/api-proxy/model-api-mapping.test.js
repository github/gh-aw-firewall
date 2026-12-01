'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  matchesGlobPattern,
  hasExactModelEndpointEvidence,
  isFamilyPatternOnlyEndpoint,
  lookupExactModelEndpoints,
  lookupExactModelProtocolToolCalls,
  lookupModelEndpoints,
  lookupModelProtocol,
  lookupModelRoutingMetadata,
  getModelApiMappingReflect,
} = require('./model-api-mapping');

describe('model-api-mapping', () => {
  it('resolves exact provider Decisions facts without family or credential inference', () => {
    expect(lookupModelProtocol('gpt-6-luna', 'openai', 'decisions').support.state).toBe('supported');
    expect(lookupModelEndpoints('gpt-6-luna', 'openai').endpoints).toContain('decisions');
    expect(lookupModelProtocol('gpt-6-luna-new', 'openai', 'decisions').support.state).toBe('unknown');
    expect(lookupModelEndpoints('gpt-6-luna-new', 'openai').endpoints).not.toContain('decisions');
    expect(lookupModelProtocol('unverified', 'copilot', 'decisions').support.state).toBe('unknown');
    expect(lookupModelProtocol('gpt-6-luna', 'copilot', 'decisions').support.state).toBe('unknown');
    expect(lookupModelProtocol('gpt-6-luna-decisions', 'copilot', 'decisions').support.state).toBe('supported');
    expect(lookupModelEndpoints('gpt-6-luna-decisions', 'copilot').endpoints).toEqual(['decisions']);
    expect(lookupModelProtocol('gpt-6-luna-decisions', 'openai', 'decisions').support.state).toBe('unknown');
    expect(lookupModelEndpoints('gpt-6-luna').endpoints).not.toContain('decisions');
    for (const id of ['__proto__', 'constructor', 'toString']) {
      expect(lookupModelProtocol(id, 'openai', 'decisions').support.state).toBe('unknown');
      expect(lookupModelEndpoints(id, 'openai')).toBeNull();
    }
  });

  describe('matchesGlobPattern', () => {
    it('matches exact strings', () => {
      expect(matchesGlobPattern('gpt-4', 'gpt-4')).toBe(true);
    });

    it('rejects non-matching exact strings', () => {
      expect(matchesGlobPattern('gpt-4o', 'gpt-4')).toBe(false);
    });

    it('matches trailing wildcard', () => {
      expect(matchesGlobPattern('gpt-5.5-turbo', 'gpt-5.5*')).toBe(true);
    });

    it('matches prefix-only with wildcard', () => {
      expect(matchesGlobPattern('gpt-5.5', 'gpt-5.5*')).toBe(true);
    });

    it('rejects non-matching wildcard', () => {
      expect(matchesGlobPattern('gpt-4o', 'gpt-5*')).toBe(false);
    });
  });

  describe('lookupModelEndpoints', () => {
    it('finds GPT-5.6 as supporting both endpoints', () => {
      const result = lookupModelEndpoints('gpt-5.6-sol', 'openai');
      expect(result).not.toBeNull();
      expect(result.family).toBe('gpt-5.6');
      expect(result.endpoints).toContain('chat_completions');
      expect(result.endpoints).toContain('responses');
    });

    it('finds GPT-6 Astra as supporting both endpoints', () => {
      const result = lookupModelEndpoints('gpt-6-astra', 'openai');
      expect(result).not.toBeNull();
      expect(result.family).toBe('gpt-6-astra');
      expect(result.endpoints).toContain('chat_completions');
      expect(result.endpoints).toContain('responses');
    });

    it.each([
      ['gpt-6-sol', 'gpt-6-sol'],
      ['gpt-6-luna', 'gpt-6-luna'],
      ['gpt-4.5-preview', 'gpt-4.5'],
    ])('finds %s as supporting both endpoints', (model, family) => {
      const result = lookupModelEndpoints(model, 'openai');
      expect(result).not.toBeNull();
      expect(result.family).toBe(family);
      expect(result.endpoints).toContain('chat_completions');
      expect(result.endpoints).toContain('responses');
    });

    it.each([
      ['gpt-rosalind-research', 'gpt-rosalind-research'],
      ['gpt-5.3-codex', 'gpt-5.3-codex'],
      ['gpt-5.2-codex', 'gpt-5.2-codex'],
      ['gpt-5.2-pro', 'gpt-5.2-pro'],
      ['codex-mini-latest', 'codex-mini'],
    ])('finds %s as responses-only', (model, family) => {
      const result = lookupModelEndpoints(model, 'openai');
      expect(result).not.toBeNull();
      expect(result.family).toBe(family);
      expect(result.endpoints).toEqual(['responses']);
    });

    it('finds GPT-5.5 as supporting both endpoints', () => {
      const result = lookupModelEndpoints('gpt-5.5', 'openai');
      expect(result).not.toBeNull();
      expect(result.family).toBe('gpt-5.5');
      expect(result.endpoints).toContain('chat_completions');
      expect(result.endpoints).toContain('responses');
    });

    it('finds GPT-5.5-pro as responses-only', () => {
      const result = lookupModelEndpoints('gpt-5.5-pro', 'openai');
      expect(result).not.toBeNull();
      expect(result.family).toBe('gpt-5.5-pro');
      expect(result.endpoints).toEqual(['responses']);
    });

    it('finds GPT-5.1-codex as responses-only', () => {
      const result = lookupModelEndpoints('gpt-5.1-codex', 'openai');
      expect(result).not.toBeNull();
      expect(result.family).toBe('gpt-5.1-codex');
      expect(result.endpoints).toEqual(['responses']);
    });

    it('finds GPT-5.1-codex-max as responses-only', () => {
      const result = lookupModelEndpoints('gpt-5.1-codex-max', 'openai');
      expect(result).not.toBeNull();
      expect(result.family).toBe('gpt-5.1-codex-max');
      expect(result.endpoints).toEqual(['responses']);
    });

    it('finds GPT-5-codex as responses-only', () => {
      const result = lookupModelEndpoints('gpt-5-codex', 'openai');
      expect(result).not.toBeNull();
      expect(result.family).toBe('gpt-5-codex/pro');
      expect(result.endpoints).toEqual(['responses']);
    });

    it('finds o4-mini-deep-research as responses-only', () => {
      const result = lookupModelEndpoints('o4-mini-deep-research', 'openai');
      expect(result).not.toBeNull();
      expect(result.family).toBe('o4-mini-deep-research');
      expect(result.endpoints).toEqual(['responses']);
    });

    it('finds GPT-5.5-turbo as supporting both endpoints', () => {
      const result = lookupModelEndpoints('gpt-5.5-turbo', 'openai');
      expect(result).not.toBeNull();
      expect(result.endpoints).toContain('chat_completions');
      expect(result.endpoints).toContain('responses');
    });

    it('finds GPT-4o as supporting both endpoints', () => {
      const result = lookupModelEndpoints('gpt-4o', 'openai');
      expect(result).not.toBeNull();
      expect(result.endpoints).toContain('chat_completions');
      expect(result.endpoints).toContain('responses');
    });

    it('finds Claude models as messages endpoint', () => {
      const result = lookupModelEndpoints('claude-sonnet-4-6', 'anthropic');
      expect(result).not.toBeNull();
      expect(result.endpoints).toEqual(['messages']);
    });

    it('finds Claude Sonnet 5 as messages endpoint', () => {
      const result = lookupModelEndpoints('claude-sonnet-5', 'anthropic');
      expect(result).not.toBeNull();
      expect(result.family).toBe('claude-sonnet-5');
      expect(result.endpoints).toEqual(['messages']);
    });

    it('finds Claude Opus 5 as messages endpoint', () => {
      const result = lookupModelEndpoints('claude-opus-5', 'anthropic');
      expect(result).not.toBeNull();
      expect(result.family).toBe('claude-opus-5');
      expect(result.endpoints).toEqual(['messages']);
    });

    it('finds Claude 3.7 Sonnet as messages endpoint', () => {
      const result = lookupModelEndpoints('claude-3-7-sonnet-latest', 'anthropic');
      expect(result).not.toBeNull();
      expect(result.family).toBe('claude-3.7-sonnet');
      expect(result.endpoints).toEqual(['messages']);
    });

    it('finds models without provider hint', () => {
      const result = lookupModelEndpoints('gpt-5.5');
      expect(result).not.toBeNull();
      expect(result.endpoints).toContain('chat_completions');
      expect(result.endpoints).toContain('responses');
    });

    it('returns null for unknown models', () => {
      const result = lookupModelEndpoints('unknown-model-xyz');
      expect(result).toBeNull();
    });

    it('returns null for empty model string', () => {
      const result = lookupModelEndpoints('');
      expect(result).toBeNull();
    });
  });

  describe('lookupModelRoutingMetadata', () => {
    it('returns verified OpenAI effort and context data only for covered model IDs', () => {
      expect(lookupModelRoutingMetadata('gpt-5.4', 'openai')).toEqual({
        family: 'gpt-5.4',
        endpoints: ['chat_completions', 'responses'],
        reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
        contextWindowTokens: 1_050_000,
      });
      expect(lookupModelRoutingMetadata('gpt-5.4-mini', 'openai')).toMatchObject({
        reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
        contextWindowTokens: 400_000, reasoningMode: 'optional', defaultEffort: 'none',
      });
      expect(lookupModelRoutingMetadata('o3', 'openai')).toBeNull();
      expect(lookupModelRoutingMetadata('gpt-5.4-2026-03-05', 'openai'))
        .toMatchObject({ contextWindowTokens: 1_050_000 });
    });

    it('returns Anthropic Messages effort and context metadata for maintained families', () => {
      expect(lookupModelRoutingMetadata('claude-opus-5-5', 'anthropic')).toEqual({
        family: 'claude-opus-5',
        endpoints: ['messages'],
        reasoningEfforts: ['low', 'medium', 'high', 'max'],
        contextWindowTokens: 1_000_000,
      });
      expect(lookupModelRoutingMetadata('claude-haiku-4-5-20990101', 'anthropic')).toBeNull();
    });
  });

  describe('getModelApiMappingReflect', () => {
    it('returns available mapping with provider list', () => {
      const reflect = getModelApiMappingReflect();
      expect(reflect.available).toBe(true);
      expect(reflect.providers).toContain('openai');
      expect(reflect.providers).toContain('anthropic');
      expect(reflect.last_updated).toBe(require('./model-api-mapping.json').lastUpdated);
      expect(reflect.models.anthropic.models[0].family).toBe('claude-opus-5');
      expect(reflect.models.openai.models.find(model => model.family === 'gpt-5.4').routing)
        .toEqual({
          reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
          contextWindowTokens: 1_050_000,
        });
      expect(reflect.error).toBeNull();
    });
  });

  describe('lookupExactModelEndpoints', () => {
    it('returns exact affirmative modelProtocols without inheriting family patterns or routingPatterns', () => {
      const mapping = require('./model-api-mapping.json');
      for (const [provider, id] of [
        ['openai', 'gpt-5.4'],
        ['openai', 'gpt-5.3-codex'],
        ['anthropic', 'claude-opus-5-5'],
      ]) {
        const expected = mapping.providers[provider].modelProtocols[id]
          .filter(item => item.support.state === 'supported')
          .map(item => item.protocol);
        expect(expected.length).toBeGreaterThan(0);
        expect(lookupExactModelEndpoints(id, provider)).toMatchObject({
          family: id,
          endpoints: expected,
        });
      }
      // Explicit requests still resolve through family wildcards, while exact lookup rejects them.
      expect(lookupModelEndpoints('gpt-4o-transcribe', 'openai')).toMatchObject({
        family: 'gpt-4o',
        endpoints: ['chat_completions', 'responses'],
      });
      expect(lookupExactModelEndpoints('gpt-4o-transcribe', 'openai')).toBeNull();
      expect(hasExactModelEndpointEvidence('gpt-4o-transcribe', 'openai')).toBe(false);
      expect(isFamilyPatternOnlyEndpoint('gpt-4o-transcribe', 'openai')).toBe(true);
      expect(lookupExactModelEndpoints('gpt-5.4')).toBeNull();
    });

    it('resolves exact per-endpoint features.tool_calls facts without wildcard inheritance', () => {
      const mapping = require('./model-api-mapping.json');
      for (const provider of ['openai', 'anthropic']) {
        for (const [id, protocols] of Object.entries(mapping.providers[provider].modelProtocols || {})) {
          for (const item of protocols) {
            const expected = item.support?.state === 'supported'
              ? (item.features?.tool_calls?.state || 'unknown')
              : 'unknown';
            expect(lookupExactModelProtocolToolCalls(id, provider, item.protocol)).toBe(expected);
            if (item.protocol === 'chat_completions') {
              expect(lookupExactModelProtocolToolCalls(id, provider, 'chat-completions')).toBe(expected);
            }
          }
        }
      }
      expect(lookupExactModelProtocolToolCalls('gpt-4o-transcribe', 'openai', 'chat-completions')).toBe('unknown');
      expect(lookupExactModelProtocolToolCalls('__proto__', 'openai', 'responses')).toBe('unknown');
    });

    it('never leaks wildcard endpoints into exact lookup for mixed exact-plus-wildcard or routingPatterns-only models', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-exact-mapping-'));
      const mappingPath = path.join(dir, 'mapping.json');
      fs.writeFileSync(mappingPath, JSON.stringify({
        lastUpdated: '2026-11-27T00:00:00Z',
        providers: {
          openai: {
            endpoints: {
              chat_completions: { path: '/v1/chat/completions' },
              responses: { path: '/v1/responses' },
            },
            models: [{
              family: 'gpt-5.4',
              patterns: ['gpt-5.4*'],
              routingPatterns: ['gpt-5.4-routing-only', 'gpt-5.4-chat-only'],
              endpoints: ['chat_completions', 'responses'],
              routing: {
                reasoningEfforts: ['low', 'medium', 'high'],
                contextWindowTokens: 1_050_000,
              },
            }],
            modelProtocols: {
              'gpt-5.4-chat-only': [
                { protocol: 'chat_completions', support: { state: 'supported' } },
              ],
            },
          },
        },
      }));
      const prevEnv = process.env.AWF_MODEL_API_MAPPING_PATH;
      process.env.AWF_MODEL_API_MAPPING_PATH = mappingPath;
      try {
        jest.isolateModules(() => {
          const isolated = require('./model-api-mapping');
          // routingPatterns-only model has no exact protocol fact.
          expect(isolated.lookupExactModelEndpoints('gpt-5.4-routing-only', 'openai')).toBeNull();
          expect(isolated.hasExactModelEndpointEvidence('gpt-5.4-routing-only', 'openai')).toBe(false);
          expect(isolated.lookupModelEndpoints('gpt-5.4-routing-only', 'openai').endpoints)
            .toEqual(['chat_completions', 'responses']);
          // Mixed exact + wildcard: exact lookup admits ONLY chat_completions, while explicit lookup keeps both.
          expect(isolated.lookupExactModelEndpoints('gpt-5.4-chat-only', 'openai')).toMatchObject({
            endpoints: ['chat_completions'],
          });
          expect(isolated.lookupModelEndpoints('gpt-5.4-chat-only', 'openai').endpoints)
            .toEqual(['chat_completions', 'responses']);
        });
      } finally {
        if (prevEnv === undefined) delete process.env.AWF_MODEL_API_MAPPING_PATH;
        else process.env.AWF_MODEL_API_MAPPING_PATH = prevEnv;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
