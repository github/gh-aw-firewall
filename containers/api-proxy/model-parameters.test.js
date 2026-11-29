const {
  splitModelParameters,
  appendModelParameters,
} = require('./model-parameters');

describe('model parameters', () => {
  it.each([null, undefined, 42, 'gpt-5'])('leaves a model without parameters unchanged: %p', model => {
    expect(splitModelParameters(model)).toEqual({ baseModel: model, parameterSuffix: '' });
  });

  it('splits only at the first question mark', () => {
    expect(splitModelParameters('gpt-5?reasoning=high&value=?')).toEqual({
      baseModel: 'gpt-5', parameterSuffix: '?reasoning=high&value=?',
    });
  });

  it('preserves parameters already present on a candidate', () => {
    expect(appendModelParameters('gpt-5?reasoning=low', '?reasoning=high')).toBe('gpt-5?reasoning=low');
    expect(appendModelParameters('gpt-5', '?reasoning=high')).toBe('gpt-5?reasoning=high');
    expect(appendModelParameters(null, '?reasoning=high')).toBeNull();
  });
});
