import {
  admissionKey,
  invocationKeyOf,
  selectorAllowedByPolicy,
} from './dynamic-registry-selectors';

describe('dynamic registry selectors', () => {
  const policy = { allowedOwners: ['octo'], allowedRepositories: ['other/exact'] };

  it.each([
    ['octo/any', true],
    ['octo-team/any', false],
    ['other/exact', true],
    ['other/exact-fork', false],
  ])('matches %s against exact owners and repositories', (selector, allowed) => {
    expect(selectorAllowedByPolicy(policy, selector)).toBe(allowed);
  });

  it('binds the invocation independently of the repository but keys retries by both', () => {
    const request = { runId: 'run', entryId: 'entry', invocationId: 'id', selector: 'octo/a' };
    const other = { ...request, selector: 'octo/b' };

    expect(invocationKeyOf(request)).toBe('run\0entry\0id');
    expect(invocationKeyOf(other)).toBe(invocationKeyOf(request));
    expect(admissionKey(request)).toBe('run\0entry\0id\0octo/a');
    expect(admissionKey(other)).not.toBe(admissionKey(request));
  });
});
