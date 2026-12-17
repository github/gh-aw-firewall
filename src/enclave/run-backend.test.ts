import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import { resolveRunSandboxBackend, validateRunSandboxBackend } from './run-backend';

describe('run sandbox backend', () => {
  it.each([
    ['primary-only', []],
    ['script-only', [{ script: {} }]],
    ['agent-only', [{ agent: { model: 'trusted-model' } }]],
    ['primary-plus-both', [{ script: {} }, { agent: { model: 'trusted-model' } }]],
  ])('keeps backend selection separate from launch admission for %s', (_name, entries) => {
    for (const runtime of ['docker', 'cloud-hypervisor'] as const) {
      const enclaves = normalizeEnclavesConfig(entries.map(entry => ({
        ...entry,
        runtime,
        repos: [{ repo: 'octo/private', sensitivity: 'internal' as const }],
      })))!;
      const snapshot = structuredClone(enclaves);
      expect(validateRunSandboxBackend(runtime, enclaves)).toEqual([]);
      expect(enclaves).toEqual(snapshot);
      if (enclaves.enabled) {
        expect(validateRunSandboxBackend('nvx', enclaves)).toEqual(
          Object.values(enclaves.executors)
            .filter(executor => executor.enabled)
            .map(() => expect.stringContaining('one sandbox backend is required per run; no runtime fallback')),
        );
        expect(enclaves).toEqual(snapshot);
      }
    }
  });

  it.each([
    [undefined, 'docker'], ['docker', 'docker'], ['runc', 'docker'],
    ['runsc', 'gvisor'], ['gvisor', 'gvisor'], ['sbx', 'sbx'],
    ['cloud-hypervisor', 'cloud-hypervisor'], ['nvx', 'nvx'],
  ])('resolves %s to %s', (runtime, expected) => {
    expect(resolveRunSandboxBackend(runtime)).toBe(expected);
  });

  it('does not equate Docker orchestration with gVisor isolation', () => {
    const enclaves = normalizeEnclavesConfig([{ script: {}, repos: [] }])!;
    expect(validateRunSandboxBackend('gvisor', enclaves)).toEqual([
      expect.stringContaining('differs from primary backend "gvisor"'),
    ]);
    expect(validateRunSandboxBackend(undefined, enclaves)).toEqual([]);
  });

  it('validates all enabled executors in an already assembled configuration', () => {
    const enclaves = normalizeEnclavesConfig([
      { script: {}, runtime: 'gvisor', repos: [] },
      { agent: { model: 'model' }, runtime: 'cloud-hypervisor', repos: [] },
    ])!;
    expect(validateRunSandboxBackend(undefined, enclaves)).toHaveLength(2);
    expect(validateRunSandboxBackend('cloud-hypervisor', enclaves)).toHaveLength(1);
  });

  it.each([undefined, 'docker', 'runc'])(
    'rejects a static VM agent enclave under Docker primary %s without runtime substitution', (primary) => {
      const enclaves = normalizeEnclavesConfig([{
        agent: { model: 'trusted-model' }, runtime: 'cloud-hypervisor',
        repos: [{ repo: 'octo/private', sensitivity: 'confidential' }],
      }])!;
      expect(validateRunSandboxBackend(primary, enclaves)).toEqual([expect.stringContaining('agent backend')]);
      expect(enclaves.executors.agent.runtime).toBe('cloud-hypervisor');
      expect(validateRunSandboxBackend('gvisor', enclaves)).toHaveLength(1);
      enclaves.executors.script.enabled = true;
      enclaves.executors.script.runtime = 'cloud-hypervisor';
      expect(validateRunSandboxBackend(primary, enclaves)).toHaveLength(2);
    },
  );

  it('ignores disabled executors and rejects unknown enclave run backends', () => {
    const enclaves = normalizeEnclavesConfig([{ script: {}, runtime: 'gvisor', repos: [] }])!;
    expect(validateRunSandboxBackend('runsc', enclaves)).toEqual([]);
    expect(validateRunSandboxBackend('custom', enclaves)).toEqual([
      expect.stringContaining('known primary sandbox backend'),
    ]);
    expect(validateRunSandboxBackend('custom', normalizeEnclavesConfig([])!)).toEqual([]);
  });

  it('validates paired server + browser enclave backend consistency with no Docker fallback', () => {
    const enclaves = normalizeEnclavesConfig([{
      server: {
        runtime: 'cloud-hypervisor',
        image: `ghcr.io/example/app@sha256:${'a'.repeat(64)}`,
        port: 8080,
        healthcheck: '/health',
        browser: {
          image: `ghcr.io/example/browser@sha256:${'b'.repeat(64)}`,
        },
      },
    }])!;
    expect(validateRunSandboxBackend('cloud-hypervisor', enclaves)).toEqual([]);
    expect(validateRunSandboxBackend(undefined, enclaves)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('server backend "cloud-hypervisor"'),
        expect.stringContaining('browser backend "cloud-hypervisor"'),
      ]),
    );
    expect(validateRunSandboxBackend('gvisor', enclaves)).toEqual(
      expect.arrayContaining([expect.stringContaining('browser backend "cloud-hypervisor"')]),
    );
  });
});
