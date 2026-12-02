'use strict';

const {
  parseGeminiHostedWebPolicy,
  applyGeminiHostedWebPolicy,
  makeGeminiHostedWebTransform,
} = require('./gemini-hosted-web');

const disabled = { enabled: false, mode: null, domains: [] };
const allow = { enabled: true, mode: 'allow', domains: ['docs.github.com'] };
const block = { enabled: true, mode: 'block', domains: ['untrusted.example'] };
const retrievalFields = [
  'urlContext', 'url_context', 'googleSearch', 'google_search',
  'googleSearchRetrieval', 'google_search_retrieval',
  'enterpriseWebSearch', 'enterprise_web_search', 'retrieval',
  'googleMaps', 'google_maps', 'fileSearch', 'file_search',
];

describe('Gemini hosted retrieval policy', () => {
  it.each([undefined, null, '', '  '])('defaults to disabled for %p', raw => {
    expect(parseGeminiHostedWebPolicy(raw)).toEqual(disabled);
  });

  it.each(['invalid', 'null', '[]', '{}', '{"enabled":true}'])('fails startup on invalid policy %s', raw => {
    expect(() => parseGeminiHostedWebPolicy(raw)).toThrow(/AWF_GEMINI_HOSTED_WEB_POLICY/);
  });

  it.each(retrievalFields)('rejects %s by default, even if its value is null', field => {
    for (const value of [{}, null, false]) {
      const input = Buffer.from(JSON.stringify({ tools: [{ [field]: value }] }));
      for (const policy of [undefined, null, disabled]) {
        expect(() => makeGeminiHostedWebTransform(policy)(input))
          .toThrow(expect.objectContaining({ code: 'gemini_hosted_web_disabled', statusCode: 403 }));
      }
    }
  });

  it.each(retrievalFields)('rejects unenforceable enabled policies on %s', field => {
    for (const policy of [allow, block, { ...block, maxUses: 2 }]) {
      expect(() => applyGeminiHostedWebPolicy({ tools: [{ [field]: {} }] }, policy))
        .toThrow(expect.objectContaining({ code: 'gemini_hosted_web_policy_unsupported' }));
    }
  });

  it.each(['google_search', 'url_context', 'google_search_retrieval', 'future_web_search'])(
    'rejects Interactions retrieval type %s', type => {
      expect(() => applyGeminiHostedWebPolicy({ tools: [{ type }] }, disabled))
        .toThrow(expect.objectContaining({ code: 'gemini_hosted_web_disabled' }));
      expect(() => applyGeminiHostedWebPolicy({ tools: [{ type }] }, allow))
        .toThrow(expect.objectContaining({ code: 'gemini_hosted_web_tool_unrecognized' }));
    },
  );

  it.each([{ futureWebRetrieval: {} }, { google_search_v2: {} }, null, []])(
    'rejects unrecognized tool shapes %j', tool => {
      expect(() => applyGeminiHostedWebPolicy({ tools: [tool] }, allow))
        .toThrow(expect.objectContaining({ code: 'gemini_hosted_web_tool_unrecognized' }));
    },
  );

  it.each(['cachedContent', 'cached_content'])('rejects opaque %s references', field => {
    expect(() => applyGeminiHostedWebPolicy({ [field]: 'cachedContents/private' }, disabled))
      .toThrow(expect.objectContaining({ code: 'gemini_hosted_web_policy_unsupported' }));
  });

  it('rejects uninspectable generation batches', () => {
    expect(() => makeGeminiHostedWebTransform(disabled)(Buffer.from('{}'), {
      url: '/v1beta/models/gemini:batchGenerateContent',
    })).toThrow(expect.objectContaining({ code: 'gemini_hosted_web_policy_unsupported' }));
  });

  it('leaves ordinary contents and non-retrieval tools byte-for-byte unchanged', () => {
    const tools = [
      { functionDeclarations: [{ name: 'google_search', parameters: { type: 'object' } }] },
      { function_declarations: [{ name: 'url_context' }] },
      { type: 'function', name: 'google_search', parameters: { type: 'object' } },
      { codeExecution: {} }, { computerUse: {} },
    ];
    for (const policy of [undefined, allow, block]) {
      const transform = makeGeminiHostedWebTransform(policy);
      expect(transform(Buffer.from(JSON.stringify({ contents: [{ parts: [{ text: 'google_search' }] }], tools }))))
        .toBeNull();
      expect(transform(Buffer.from('not json'))).toBeNull();
    }
  });

  it('does not let a function type hide sibling retrieval fields', () => {
    expect(() => applyGeminiHostedWebPolicy({
      tools: [{ type: 'function', name: 'local', googleSearch: {} }],
    }, disabled)).toThrow(expect.objectContaining({ code: 'gemini_hosted_web_disabled' }));
  });
});
