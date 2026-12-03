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

  it.each(retrievalFields)(
    'rejects Interactions retrieval type %s', type => {
      expect(() => applyGeminiHostedWebPolicy({ tools: [{ type }] }, disabled))
        .toThrow(expect.objectContaining({ code: 'gemini_hosted_web_disabled' }));
      expect(() => applyGeminiHostedWebPolicy({ tools: [{ type }] }, allow))
        .toThrow(expect.objectContaining({ code: 'gemini_hosted_web_policy_unsupported', statusCode: 403 }));
    },
  );

  it.each([{ futureWebRetrieval: {} }, { google_search_v2: {} }, { type: 'future_web_search' }, null, []])(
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
    for (const suffix of ['', '/', '?key=not-a-secret']) {
      expect(() => makeGeminiHostedWebTransform(disabled)(Buffer.from('{}'), {
        url: `/v1beta/models/gemini:batchGenerateContent${suffix}`,
      })).toThrow(expect.objectContaining({ code: 'gemini_hosted_web_policy_unsupported' }));
    }
    expect(() => makeGeminiHostedWebTransform(disabled)(Buffer.from('{}'), {
      url: '/v1beta/models/gemini%3AbatchGenerateContent',
    })).toThrow(expect.objectContaining({ code: 'gemini_hosted_web_policy_unsupported' }));
  });

  it.each(['v1', 'v1beta1'])('rejects opaque Vertex batch job creation on %s', version => {
    const transform = makeGeminiHostedWebTransform(disabled);
    for (const suffix of ['', '/', '?alt=json']) {
      expect(() => transform(Buffer.from('{}'), {
        method: 'POST', url: `/${version}/projects/p/locations/us-central1/batchPredictionJobs${suffix}`,
      })).toThrow(expect.objectContaining({ code: 'gemini_hosted_web_policy_unsupported', statusCode: 403 }));
    }
    expect(() => transform(Buffer.from('{}'), {
      method: 'POST', url: `/${version}/projects/p/locations/us-central1/batchPrediction%4Aobs`,
    })).toThrow(expect.objectContaining({ code: 'gemini_hosted_web_policy_unsupported' }));
    for (const [method, suffix] of [['GET', ''], ['GET', '/123'], ['POST', '/123:cancel']]) {
      expect(transform(Buffer.from('{}'), {
        method, url: `/${version}/projects/p/locations/us-central1/batchPredictionJobs${suffix}`,
      })).toBeNull();
    }
  });

  it('uses the resolved upstream path for Vertex batch job creation', () => {
    const transform = makeGeminiHostedWebTransform(disabled);
    expect(() => transform(Buffer.from('{}'), {
      method: 'POST', url: '/batchPredictionJobs',
      awfUpstreamPath: '/proxy/v1/projects/p/locations/us/batchPredictionJobs',
    })).toThrow(expect.objectContaining({ code: 'gemini_hosted_web_policy_unsupported' }));
    expect(transform(Buffer.from('{}'), {
      method: 'POST', url: '/v1/projects/p/locations/us/batchPredictionJobs',
      awfUpstreamPath: '/other',
    })).toBeNull();
  });

  it('rejects agent-backed Interactions with implicit retrieval even without tools', () => {
    const body = { agent: 'deep-research-preview-04-2026', input: 'private query', background: true };
    expect(() => applyGeminiHostedWebPolicy(body, disabled))
      .toThrow(expect.objectContaining({ code: 'gemini_hosted_web_disabled' }));
    expect(() => applyGeminiHostedWebPolicy(body, allow))
      .toThrow(expect.objectContaining({ code: 'gemini_hosted_web_policy_unsupported' }));
  });

  it('leaves ordinary contents and non-retrieval tools byte-for-byte unchanged', () => {
    const tools = [
      { functionDeclarations: [{ name: 'google_search', parameters: { type: 'object' } }] },
      { function_declarations: [{ name: 'url_context' }] },
      { type: 'function', name: 'google_search', parameters: { type: 'object' } },
      { type: 'function', function: { name: 'local_tool', parameters: { type: 'object' } } },
      { type: 'function', name: 'local_tool', defer_loading: true, short_description: 'Local' },
      { type: 'function', name: 'local_tool', deferLoading: true, shortDescription: 'Local' },
      { type: 'code_execution' },
      { type: 'computer_use', environment: 'browser', excluded_predefined_functions: ['click'],
        enable_prompt_injection_detection: true, disabled_safety_policies: [] },
      { type: 'computer_use', environment: 'desktop', excludedPredefinedFunctions: [],
        enablePromptInjectionDetection: true, disabledSafetyPolicies: [] },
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

  it.each([
    { type: 'computer_use', environment: 'browser', google_search: {} },
    { type: 'function', name: 'local', defer_loading: true, short_description: 'Local', urlContext: {} },
  ])('does not allow local tool options to hide recognized retrieval: %j', tool => {
    expect(() => applyGeminiHostedWebPolicy({ tools: [tool] }, allow))
      .toThrow(expect.objectContaining({ code: 'gemini_hosted_web_policy_unsupported', statusCode: 403 }));
  });

  it.each([
    { type: 'computer_use', environment: 'browser', future_tool: {} },
    { type: 'code_execution', future_tool: {} },
  ])('rejects unknown local tool siblings: %j', tool => {
    expect(() => applyGeminiHostedWebPolicy({ tools: [tool] }, allow))
      .toThrow(expect.objectContaining({ code: 'gemini_hosted_web_tool_unrecognized', statusCode: 400 }));
  });
});
