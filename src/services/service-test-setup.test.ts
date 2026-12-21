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

  it('restores deleted and added keys between consecutive scopes', () => {
    withEnv({ EXISTING: undefined, ADDED: 'first' }, () => {
      expect(process.env).toEqual({ ADDED: 'first' });
    });
    withEnv({ ADDED: undefined }, () => {
      expect(process.env).toEqual({ EXISTING: '' });
    });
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

  it.each(['resolve', 'reject'] as const)(
    'rejects overlapping scopes and permits another scope after async %s',
    async (outcome) => {
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => { finish = resolve; });
      const first = withEnv({ EXISTING: 'first', ADDED: 'temporary' }, async () => {
        await gate;
        expect(process.env).toEqual({ EXISTING: 'first', ADDED: 'temporary' });
        if (outcome === 'reject') throw new Error('async failure');
      });
      const callback = jest.fn();
      expect(() => withEnv({ EXISTING: 'second', OTHER: 'value' }, callback))
        .toThrow('withEnv does not support overlapping scopes');
      expect(callback).not.toHaveBeenCalled();
      expect(process.env).toEqual({ EXISTING: 'first', ADDED: 'temporary' });

      finish();
      if (outcome === 'reject') {
        await expect(first).rejects.toThrow('async failure');
      } else {
        await expect(first).resolves.toBeUndefined();
      }
      expect(process.env).toEqual({ EXISTING: '' });
      expect(withEnv({ EXISTING: 'later' }, () => process.env.EXISTING)).toBe('later');
      expect(process.env).toEqual({ EXISTING: '' });
    },
  );

  it('rejects nested scopes and releases the guard after a synchronous throw', () => {
    expect(() => withEnv({ EXISTING: 'outer' }, () =>
      withEnv({ EXISTING: 'inner' }, () => undefined),
    )).toThrow('withEnv does not support overlapping scopes');
    expect(process.env).toEqual({ EXISTING: '' });
    expect(withEnv({ ADDED: 'later' }, () => process.env.ADDED)).toBe('later');
    expect(process.env).toEqual({ EXISTING: '' });
  });
});
