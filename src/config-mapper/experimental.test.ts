import { mapExperimentalConfig } from './experimental';

describe('mapExperimentalConfig', () => {
  it.each([true, false, undefined])('preserves the model routing flag (%s)', (modelRouting) => {
    expect(mapExperimentalConfig({ modelRouting })).toStrictEqual({
      experimentalModelRouting: modelRouting,
    });
  });

  it('keeps an absent flag undefined', () => {
    expect(mapExperimentalConfig(undefined)).toStrictEqual({ experimentalModelRouting: undefined });
  });
});
