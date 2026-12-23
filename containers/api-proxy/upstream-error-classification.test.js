const {
  isDecisionEndpointRejection,
  parseModelNotSupportedFromBody,
  parseModelEndpointBlockedFromBody,
  parseUpstreamRejection,
} = require('./upstream-error-classification');

describe('upstream-error-classification', () => {
  test.each([
    ['{"error":{"message":"The requested model is not supported"}}', true, false],
    ['THE REQUESTED MODEL IS NOT SUPPORTED', true, false],
    ['model "test" is not accessible via the /chat/completions endpoint', false, true],
    ['Model is NOT ACCESSIBLE VIA THE /responses ENDPOINT', false, true],
    ['The requested model is not supported and is not accessible via the /responses endpoint', true, true],
    ['{"error":{"message":"Invalid API key"}}', false, false],
    ['not accessible via the endpoint', false, false],
    ['', false, false],
  ])('classifies %j', (text, unsupported, endpointBlocked) => {
    const body = Buffer.from(text);
    expect(parseModelNotSupportedFromBody(body)).toBe(unsupported);
    expect(parseModelEndpointBlockedFromBody(body)).toBe(endpointBlocked);
  });

  it.each([
    [400, { code: 'unsupported_api_for_model' }, true],
    [400, 'The requested model is not supported', true],
    [404, { message: 'Model is not accessible via the /v1/systemone endpoint' }, true],
    [404, { code: 'model_not_found' }, true],
    [404, { code: 'not_found' }, false],
    [400, { code: 'invalid_request' }, false],
    [400, 'The request could not be processed', false],
    [400, { code: 'insufficient_quota', message: 'The requested model is not supported' }, false],
    [401, { message: 'The requested model is not supported' }, false],
    [429, { type: 'rate_limit_exceeded' }, false],
  ])('recognizes a decision endpoint rejection (%s, %p): %s', (status, error, expected) => {
    expect(isDecisionEndpointRejection(status, parseUpstreamRejection(JSON.stringify({ error })))).toBe(expected);
  });
});
