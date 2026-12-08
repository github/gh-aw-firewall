import { buildSysrootStageService, isSysrootEnabled, resolveSysrootImage } from './sysroot-service';
import { parseImageTag } from '../image-tag';
import { WrapperConfig } from '../types';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Minimal WrapperConfig for testing
function makeConfig(overrides: Partial<WrapperConfig> = {}): WrapperConfig {
  return {
    agentCommand: 'echo test',
    logLevel: 'info',
    keepContainers: false,
    workDir: '/tmp/awf-test',
    ...overrides,
  } as WrapperConfig;
}

describe('isSysrootEnabled', () => {
  it('returns false when runnerTopology is not set', () => {
    expect(isSysrootEnabled(makeConfig())).toBe(false);
  });

  it('returns false when runnerTopology is standard', () => {
    expect(isSysrootEnabled(makeConfig({ runnerTopology: 'standard' }))).toBe(false);
  });

  it('returns true when runnerTopology is arc-dind', () => {
    expect(isSysrootEnabled(makeConfig({ runnerTopology: 'arc-dind' }))).toBe(true);
  });
});

describe('resolveSysrootImage', () => {
  it('returns undefined when sysroot is not enabled', () => {
    expect(resolveSysrootImage(makeConfig())).toBeUndefined();
  });

  it('returns default build-tools image when no override', () => {
    const config = makeConfig({ runnerTopology: 'arc-dind' });
    expect(resolveSysrootImage(config)).toBe(
      'ghcr.io/github/gh-aw-firewall/build-tools:latest',
    );
  });

  it('uses custom imageTag in default image', () => {
    const config = makeConfig({ runnerTopology: 'arc-dind', imageTag: 'v0.28.0' });
    expect(resolveSysrootImage(config)).toBe(
      'ghcr.io/github/gh-aw-firewall/build-tools:v0.28.0',
    );
  });

  it('uses custom imageRegistry in default image', () => {
    const config = makeConfig({
      runnerTopology: 'arc-dind',
      imageRegistry: 'my-registry.example.com/awf',
    });
    expect(resolveSysrootImage(config)).toBe(
      'my-registry.example.com/awf/build-tools:latest',
    );
  });

  it('returns explicit sysrootImage when set', () => {
    const config = makeConfig({
      runnerTopology: 'arc-dind',
      sysrootImage: 'ghcr.io/my-org/custom-sysroot:v1',
    });
    expect(resolveSysrootImage(config)).toBe('ghcr.io/my-org/custom-sysroot:v1');
  });

  it('includes sha256 digest in resolved image when provided in imageTag', () => {
    const digest = 'sha256:' + 'f'.repeat(64);
    const config = makeConfig({
      runnerTopology: 'arc-dind',
      imageTag: `v0.28.0,build-tools=${digest}`,
    });
    expect(resolveSysrootImage(config)).toBe(
      `ghcr.io/github/gh-aw-firewall/build-tools:v0.28.0@${digest}`,
    );
  });
});

describe('buildSysrootStageService', () => {
  it('generates a service with correct container name', () => {
    const service = buildSysrootStageService({
      config: makeConfig({ runnerTopology: 'arc-dind' }),
      registry: 'ghcr.io/github/gh-aw-firewall',
      parsedTag: parseImageTag('latest'),
    });
    expect(service.container_name).toBe('awf-sysroot-stage');
  });

  it('uses default build-tools image', () => {
    const service = buildSysrootStageService({
      config: makeConfig({ runnerTopology: 'arc-dind' }),
      registry: 'ghcr.io/github/gh-aw-firewall',
      parsedTag: parseImageTag('0.28.0'),
    });
    expect(service.image).toBe('ghcr.io/github/gh-aw-firewall/build-tools:0.28.0');
  });

  it('appends sha256 digest when build-tools digest is provided', () => {
    const digest = 'sha256:' + 'e'.repeat(64);
    const service = buildSysrootStageService({
      config: makeConfig({ runnerTopology: 'arc-dind' }),
      registry: 'ghcr.io/github/gh-aw-firewall',
      parsedTag: parseImageTag(`0.28.0,build-tools=${digest}`),
    });
    expect(service.image).toBe(`ghcr.io/github/gh-aw-firewall/build-tools:0.28.0@${digest}`);
  });

  it('uses explicit sysrootImage when configured', () => {
    const service = buildSysrootStageService({
      config: makeConfig({
        runnerTopology: 'arc-dind',
        sysrootImage: 'ghcr.io/my-org/sysroot:v2',
      }),
      registry: 'ghcr.io/github/gh-aw-firewall',
      parsedTag: parseImageTag('latest'),
    });
    expect(service.image).toBe('ghcr.io/my-org/sysroot:v2');
  });

  it('mounts sysroot named volume', () => {
    const service = buildSysrootStageService({
      config: makeConfig({ runnerTopology: 'arc-dind' }),
      registry: 'ghcr.io/github/gh-aw-firewall',
      parsedTag: parseImageTag('latest'),
    });
    expect(service.volumes).toEqual(['sysroot:/sysroot']);
  });

  it('uses sh entrypoint and cp -a command', () => {
    const service = buildSysrootStageService({
      config: makeConfig({ runnerTopology: 'arc-dind' }),
      registry: 'ghcr.io/github/gh-aw-firewall',
      parsedTag: parseImageTag('latest'),
    });
    expect(service.entrypoint).toEqual(['/bin/sh', '-c']);
    expect(service.command).toHaveLength(1);
    expect(service.command[0]).toContain('cp -a');
    expect(service.command[0]).toContain('/sysroot/');
  });

  it('includes sentinel file check for idempotent re-runs', () => {
    const service = buildSysrootStageService({
      config: makeConfig({ runnerTopology: 'arc-dind' }),
      registry: 'ghcr.io/github/gh-aw-firewall',
      parsedTag: parseImageTag('latest'),
    });
    expect(service.command[0]).toContain('.awf-sysroot-ready');
  });

  it('escapes $d as $$d for Docker Compose variable interpolation', () => {
    const service = buildSysrootStageService({
      config: makeConfig({ runnerTopology: 'arc-dind' }),
      registry: 'ghcr.io/github/gh-aw-firewall',
      parsedTag: parseImageTag('latest'),
    });
    // Docker Compose treats $var as variable interpolation; $$ escapes to literal $
    expect(service.command[0]).toContain('/$$d');
    expect(service.command[0]).not.toMatch(/\/\$d[^$]/);
  });

  it('uses network_mode none (no network needed for copy)', () => {
    const service = buildSysrootStageService({
      config: makeConfig({ runnerTopology: 'arc-dind' }),
      registry: 'ghcr.io/github/gh-aw-firewall',
      parsedTag: parseImageTag('latest'),
    });
    expect(service.network_mode).toBe('none');
  });

  it('copies /lib64 conditionally without masking copy failures', () => {
    const service = buildSysrootStageService({
      config: makeConfig({ runnerTopology: 'arc-dind' }),
      registry: 'ghcr.io/github/gh-aw-firewall',
      parsedTag: parseImageTag('latest'),
    });
    expect(service.command[0]).toContain('if [ -d /lib64 ]; then cp -a /lib64 /sysroot/; fi;');
    expect(service.command[0]).not.toContain('|| true');
  });

  it.each([
    { ready: false, python: 'missing', succeeds: false },
    { ready: false, python: 'non-executable', succeeds: false },
    { ready: false, python: 'executable', succeeds: true },
    { ready: true, python: 'missing', succeeds: false },
    { ready: true, python: 'executable', succeeds: true },
  ])('checks Python when ready=$ready and interpreter is $python', ({ ready, python, succeeds }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-sysroot-test-'));
    try {
      const source = path.join(root, 'image');
      const sysroot = path.join(root, 'sysroot');
      for (const dir of ['usr/bin', 'lib', 'bin', 'sbin', 'etc']) {
        fs.mkdirSync(path.join(source, dir), { recursive: true });
      }
      fs.mkdirSync(sysroot);
      if (ready) {
        fs.mkdirSync(path.join(sysroot, 'usr/bin'), { recursive: true });
        fs.writeFileSync(path.join(sysroot, '.awf-sysroot-ready'), '');
      }
      if (python !== 'missing') {
        const target = ready ? sysroot : source;
        fs.writeFileSync(path.join(target, 'usr/bin/python3'), '#!/bin/sh\n', {
          mode: python === 'executable' ? 0o755 : 0o644,
        });
      }
      const service = buildSysrootStageService({
        config: makeConfig({ runnerTopology: 'arc-dind' }),
        registry: 'ghcr.io/github/gh-aw-firewall',
        parsedTag: parseImageTag('latest'),
      });
      const command = service.command[0]
        .split('/sysroot').join(sysroot)
        .split('/lib64').join(`${source}/lib64`)
        .split('/$$d').join(`${source}/$d`);
      const result = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(succeeds ? 0 : 1);
      expect(fs.existsSync(path.join(sysroot, '.awf-sysroot-ready'))).toBe(ready || succeeds);
      if (!succeeds) expect(result.stderr).toContain('sysroot is missing executable /usr/bin/python3');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
