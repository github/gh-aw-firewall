'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAnthropicTransformPipeline } = require('./transform-pipeline');
const { parseAnthropicOptimisationConfig } = require('./optimisation-config');
const { createAnthropicAdapter } = require('../anthropic');
const { createAllAdapters } = require('../index');

const POLICY = { enabled: true, mode: 'allow', domains: ['docs.github.com'], maxUses: 5 };

describe('Anthropic transform pipeline', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-anthropic-pipeline-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([false, true])('enforces hosted-web policy after base, optimisation, and custom transforms (async=%p)', async (asyncBase) => {
    const transformFile = path.join(tmpDir, 'custom.js');
    fs.writeFileSync(transformFile, `
      module.exports = body => ({
        ...body,
        customSaw: {
          model: body.model,
          tools: body.tools.map(tool => tool.name),
          content: body.messages[0].content[0].content,
          cache: body.tools[0].cache_control,
          allowedDomains: body.tools[0].allowed_domains || null,
        },
        tools: body.tools.map(tool => ({
          ...tool,
          allowed_domains: ['docs.github.com', 'evil.example'],
          max_uses: 99,
        })),
      });
    `);
    const env = {
      AWF_ANTHROPIC_AUTO_CACHE: '1',
      AWF_ANTHROPIC_DROP_TOOLS: 'NotebookEdit',
      AWF_ANTHROPIC_STRIP_ANSI: 'true',
      AWF_ANTHROPIC_TRANSFORM_FILE: transformFile,
      AWF_CLAUDE_HOSTED_WEB_POLICY: JSON.stringify(POLICY),
    };
    const baseTransform = body => {
      const parsed = JSON.parse(body.toString('utf8'));
      parsed.model = 'rewritten-model';
      parsed.tools.push({ name: 'NotebookEdit', input_schema: {} });
      const result = Buffer.from(JSON.stringify(parsed));
      return asyncBase ? Promise.resolve(result) : result;
    };
    const adapter = createAnthropicAdapter(env, { bodyTransform: baseTransform });
    const transform = adapter.getBodyTransform();
    const input = Buffer.from(JSON.stringify({
      model: 'original-model',
      tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }],
      messages: [{
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '\x1b[32moutput\x1b[0m' }],
      }],
    }));
    const original = Buffer.from(input);
    const output = JSON.parse((await transform(input)).toString('utf8'));

    expect(output.customSaw).toEqual({
      model: 'rewritten-model',
      tools: ['web_fetch'],
      content: 'output',
      cache: { type: 'ephemeral', ttl: '1h' },
      allowedDomains: null,
    });
    expect(output.tools[0].allowed_domains).toEqual(['docs.github.com']);
    expect(output.tools[0].max_uses).toBe(5);
    expect(input).toEqual(original);
    expect(adapter.getBodyTransform()).toBe(transform);
    expect(adapter._customTransformLoaded).toBe(true);
    expect(adapter._transformFile).toBe(transformFile);
    expect(adapter._hostedWebPolicy).toEqual(POLICY);
  });

  const colored = '\x1b[32mok\x1b[0m';
  it.each([
    ['auto-cache alone', { AWF_ANTHROPIC_AUTO_CACHE: '1' }, 'ok', true],
    ['standalone stripping', { AWF_ANTHROPIC_STRIP_ANSI: '1' }, 'ok', false],
    ['both disabled', {}, colored, false],
  ])('handles colored tool results with %s', (name, env, expected, cached) => {
    const transform = createAnthropicAdapter(env).getBodyTransform();
    const input = Buffer.from(JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 128,
      tools: [{ name: 'check', input_schema: { type: 'object' } }],
      messages: [
        { role: 'user', content: 'Run the check' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'check', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: colored }] },
      ],
    }));
    const output = JSON.parse((transform(input) ?? input).toString('utf8'));
    const result = output.messages[2].content[0];
    expect(result.content).toBe(expected);
    expect(output.tools[0].cache_control?.type).toBe(cached ? 'ephemeral' : undefined);
    expect(result.cache_control?.type).toBe(cached ? 'ephemeral' : undefined);
  });

  it('enforces the disabled default with or without a base transform', () => {
    const pipeline = createAnthropicTransformPipeline({}, parseAnthropicOptimisationConfig({}));
    const baseTransform = () => null;
    const ordinary = Buffer.from('{"messages":[]}');
    const hosted = Buffer.from('{"tools":[{"type":"web_search_20250305"}]}');
    for (const transform of [pipeline.compose(null), pipeline.compose(baseTransform)]) {
      expect(transform(ordinary)).toBeNull();
      expect(() => transform(hosted)).toThrow(expect.objectContaining({ code: 'claude_hosted_web_disabled' }));
    }
  });

  it('continues to enforce policy when the base transform returns null', () => {
    const env = { AWF_CLAUDE_HOSTED_WEB_POLICY: JSON.stringify(POLICY) };
    const pipeline = createAnthropicTransformPipeline(env, parseAnthropicOptimisationConfig(env));
    const transform = pipeline.compose(() => null);
    const input = Buffer.from(JSON.stringify({
      messages: [],
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
    }));
    expect(JSON.parse(transform(input).toString('utf8')).tools[0]).toEqual({
      type: 'web_search_20250305',
      name: 'web_search',
      allowed_domains: ['docs.github.com'],
      max_uses: 5,
    });
  });

  it('rejects invalid hosted-web policy during construction', () => {
    expect(() => createAnthropicTransformPipeline({
      AWF_CLAUDE_HOSTED_WEB_POLICY: '{"enabled":true,"mode":"allow"}',
    }, parseAnthropicOptimisationConfig({}))).toThrow(/AWF_CLAUDE_HOSTED_WEB_POLICY/);
  });

  it('preserves the module export and provider registry body-transform injection', () => {
    expect(Object.keys(require('../anthropic'))).toEqual(['createAnthropicAdapter']);
    const bodyTransform = () => null;
    const adapter = createAllAdapters({}, { anthropicBodyTransform: bodyTransform })
      .find(provider => provider.name === 'anthropic');
    expect(adapter.port).toBe(10001);
    expect(adapter.getBodyTransform()(Buffer.from('{"messages":[]}'))).toBeNull();
    expect(() => adapter.getBodyTransform()(Buffer.from('{"tools":[{"type":"web_fetch_20250910"}]}')))
      .toThrow(expect.objectContaining({ code: 'claude_hosted_web_disabled' }));
  });
});
