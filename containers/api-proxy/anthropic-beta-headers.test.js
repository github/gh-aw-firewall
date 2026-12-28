const { mergeAnthropicBetas } = require('./providers/anthropic/beta-headers');

describe('mergeAnthropicBetas', () => {
  it('keeps first-seen order across repeated headers and comma-separated values', () => {
    expect(mergeAnthropicBetas([' client, oauth ', 'client'], 'oauth', ' cache, client '))
      .toBe('client,oauth,cache');
  });

  it('ignores missing and blank entries', () => {
    expect(mergeAnthropicBetas(undefined, '', [' ', ','], ' , ')).toBe('');
  });
});
