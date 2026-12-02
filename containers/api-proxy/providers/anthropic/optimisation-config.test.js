'use strict';

const { parseAnthropicOptimisationConfig } = require('./optimisation-config');
const { createAnthropicAdapter } = require('../anthropic');

describe('parseAnthropicOptimisationConfig', () => {
  it('preserves defaults for unset settings', () => {
    expect(parseAnthropicOptimisationConfig({})).toEqual({
      autoCache: false,
      cacheTailTtl: '5m',
      dropTools: [],
      stripAnsi: false,
      transformFile: undefined,
    });
  });

  it.each([
    ['1', true],
    ['true', true],
    ['0', false],
    ['false', false],
    ['TRUE', false],
    [' true ', false],
    ['', false],
    [undefined, false],
  ])('parses opt-in flags %p as %p without normalizing them', (value, enabled) => {
    const config = parseAnthropicOptimisationConfig({
      AWF_ANTHROPIC_AUTO_CACHE: value,
      AWF_ANTHROPIC_STRIP_ANSI: value,
    });
    expect(config.autoCache).toBe(enabled);
    expect(config.stripAnsi).toBe(enabled);
  });

  it.each([
    ['1h', '1h'],
    [' 1h ', '1h'],
    ['5m', '5m'],
    [' 5m ', '5m'],
    ['1H', '5m'],
    ['invalid', '5m'],
    ['', '5m'],
    [undefined, '5m'],
  ])('parses tail TTL %p as %p', (value, expected) => {
    expect(parseAnthropicOptimisationConfig({
      AWF_ANTHROPIC_CACHE_TAIL_TTL: value,
    }).cacheTailTtl).toBe(expected);
  });

  it('trims tool names and paths, removes empty entries, and retains duplicate tool names', () => {
    expect(parseAnthropicOptimisationConfig({
      AWF_ANTHROPIC_DROP_TOOLS: ' NotebookEdit, , Bash,NotebookEdit, ',
      AWF_ANTHROPIC_TRANSFORM_FILE: ' /tmp/custom-transform.js ',
    })).toEqual(expect.objectContaining({
      dropTools: ['NotebookEdit', 'Bash', 'NotebookEdit'],
      transformFile: '/tmp/custom-transform.js',
    }));
  });

  it('treats blank tool lists and paths as unset', () => {
    expect(parseAnthropicOptimisationConfig({
      AWF_ANTHROPIC_DROP_TOOLS: ' , , ',
      AWF_ANTHROPIC_TRANSFORM_FILE: ' ',
    })).toEqual(expect.objectContaining({ dropTools: [], transformFile: undefined }));
  });

  it('preserves adapter introspection fields', () => {
    const adapter = createAnthropicAdapter({
      AWF_ANTHROPIC_AUTO_CACHE: '1',
      AWF_ANTHROPIC_CACHE_TAIL_TTL: ' 1h ',
      AWF_ANTHROPIC_DROP_TOOLS: ' NotebookEdit, Bash ',
      AWF_ANTHROPIC_STRIP_ANSI: 'true',
    });
    expect(adapter).toEqual(expect.objectContaining({
      _autoCache: true,
      _cacheTailTtl: '1h',
      _dropTools: ['NotebookEdit', 'Bash'],
      _stripAnsi: true,
      _transformFile: undefined,
      _customTransformLoaded: false,
      _hostedWebPolicy: { enabled: false, mode: null, domains: [] },
      _optimisationsTransform: expect.any(Function),
    }));
  });
});
