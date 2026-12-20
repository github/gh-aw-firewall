import { withEnv } from './service-test-setup.test-utils';

describe('withEnv', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { EXISTING: '' });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('restores empty and absent values immediately after a throw', () => {
    expect(() => withEnv({ EXISTING: undefined, ADDED: 'temporary' }, () => {
      expect(process.env).toEqual({ ADDED: 'temporary' });
      throw new Error('sync failure');
    })).toThrow('sync failure');
    expect(process.env).toEqual({ EXISTING: '' });
  });

  it('returns synchronous results without delaying restoration', () => {
    expect(withEnv({ EXISTING: 'temporary' }, () => process.env.EXISTING)).toBe('temporary');
    expect(process.env.EXISTING).toBe('');
  });

  it('keeps overrides through await and restores them on resolution and rejection', async () => {
    await expect(withEnv({ ADDED: 'temporary' }, async () => {
      await Promise.resolve();
      return process.env.ADDED;
    })).resolves.toBe('temporary');
    expect(process.env.ADDED).toBeUndefined();

    await expect(withEnv({ EXISTING: undefined }, async () => {
      await Promise.resolve();
      expect(process.env.EXISTING).toBeUndefined();
      throw new Error('async failure');
    })).rejects.toThrow('async failure');
    expect(process.env.EXISTING).toBe('');
  });
});
