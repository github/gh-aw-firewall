import { mapApiProxyConfig } from './api-proxy';

describe('mapApiProxyConfig', () => {
  it('preserves explicit false and zero values over deprecated aliases', () => {
    expect(mapApiProxyConfig({
      enabled: false,
      steering: { budget: false },
      enableTokenSteering: true,
      maxTurns: 0,
      maxRuns: 10,
    })).toMatchObject({ steeringBudget: false, maxRuns: 0 });
    expect(mapApiProxyConfig({ enabled: true })).not.toHaveProperty('enableApiProxy');
    expect(mapApiProxyConfig({ enabled: false })).not.toHaveProperty('enableApiProxy');
  });

  it('uses deprecated aliases when the preferred options are absent', () => {
    expect(mapApiProxyConfig({ enableTokenSteering: false, maxRuns: 5 }))
      .toMatchObject({ steeringBudget: false, maxRuns: 5 });
  });

  it.each([-1, 0])('maps disabled credit budgets to undefined (%s)', (maxAiCredits) => {
    expect(mapApiProxyConfig({ maxAiCredits })).toHaveProperty('maxAiCredits', undefined);
  });

  it.each([0.5, 100, '10$'])('preserves other credit budgets (%s)', (maxAiCredits) => {
    expect(mapApiProxyConfig({ maxAiCredits }).maxAiCredits).toBe(maxAiCredits);
  });

  it('prefers antigravity targets with per-field Gemini fallbacks', () => {
    expect(mapApiProxyConfig({
      targets: {
        antigravity: { host: 'antigravity.example.com' },
        gemini: { host: 'gemini.example.com', basePath: '/v1beta' },
      },
    })).toMatchObject({ geminiApiTarget: 'antigravity.example.com', geminiApiBasePath: '/v1beta' });
    expect(mapApiProxyConfig({
      targets: {
        antigravity: { basePath: '/v2' },
        gemini: { host: 'gemini.example.com', basePath: '/v1beta' },
      },
    })).toMatchObject({ geminiApiTarget: 'gemini.example.com', geminiApiBasePath: '/v2' });
  });

  it('passes through structured values without copying or mutating them', () => {
    const models = { alias: ['model-a'] };
    const diagnostics = { captureBlockedRequests: false, maxCapturedBytes: 0 };
    const result = mapApiProxyConfig({ models, diagnostics, logging: { debugTokens: false } });
    expect(result.modelAliases).toBe(models);
    expect(result).toMatchObject({
      captureBlockedRequests: false,
      maxCapturedBytes: 0,
      debugTokens: false,
    });
    expect(models).toStrictEqual({ alias: ['model-a'] });
  });

  it('handles missing sections and nested targets', () => {
    const result = mapApiProxyConfig(undefined);
    expect(result).toHaveProperty('geminiApiTarget', undefined);
    expect(Object.values(result).every(value => value === undefined)).toBe(true);
    expect(mapApiProxyConfig({ targets: {}, auth: {}, steering: {} })).toStrictEqual(result);
  });
});
