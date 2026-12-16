import { generateDockerCompose } from './compose-generator';
import { applyConfigFilePrecedence } from './commands/preflight';
import { buildConfig } from './commands/build-config';
import { buildMinimalBuildConfigInput } from './test-helpers/build-config.test-utils';
import { getRealUserHome } from './host-identity';
import * as hostIdentity from './host-identity';
import * as dockerHostStaging from './services/agent-volumes/docker-host-staging';
import { spawnSync } from 'child_process';
import { logger } from './logger';
import { WrapperConfig } from './types';
import { baseConfig, mockNetworkConfig } from './test-helpers/docker-test-fixtures.test-utils';
import { withEnv } from './services/service-test-setup.test-utils';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveAgentHome } from './agent-home';

// Mocks must remain per-file because jest.mock() is hoisted before imports.
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('./test-helpers/mock-execa.test-utils').execaMockFactory());

// Mock host-gateway resolution (runs execa.sync against Docker, which we don't want in unit tests)
const mockResolveDockerHostGateway = jest.fn();
jest.mock('./services/host-gateway', () => ({
  resolveDockerHostGateway: (...args: any[]) => mockResolveDockerHostGateway(...args),
}));

let mockConfig: WrapperConfig;

beforeEach(() => {
  mockConfig = { ...baseConfig, workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'awf-test-')) };
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(mockConfig.workDir, { recursive: true, force: true });
});

describe('Actions launch defaults', () => {
  it.each(['standard', 'arc-dind'])('matches explicit gh-aw launch settings on %s', topology => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'actions-'));
    const runtime = path.join(temp, 'gh-aw');
    const workspace = path.join(temp, 'workspace');
    const cache = path.join(temp, '_tool');
    const configPath = path.join(temp, 'config.json');
    const actions = { workspaceAsWorkdir: true, runtimeDirectory: 'gh-aw', arcDindChroot: true, requireToolCache: true };
    const raw = JSON.stringify({ runner: { topology, actions } });
    const arc = topology === 'arc-dind';
    const caller = { username: 'runner', uid: 1234, gid: 1235, homedir: '/home/runner', shell: '/bin/bash' };
    jest.spyOn(jest.requireActual<typeof os>('os'), 'userInfo').mockReturnValue(caller);
    try {
      for (const dir of [runtime, workspace, cache]) fs.mkdirSync(dir);
      fs.mkdirSync(path.join(runtime, 'bin'));
      fs.mkdirSync(path.join(runtime, 'home'));
      fs.writeFileSync(configPath, raw);
      withEnv({
        RUNNER_TEMP: temp, GITHUB_WORKSPACE: workspace, RUNNER_TOOL_CACHE: cache,
        DOCKER_HOST: 'tcp://localhost:2375',
      }, () => {
        const inputs = buildMinimalBuildConfigInput();
        const options: typeof inputs.options = { ...inputs.options, config: configPath, workDir: mockConfig.workDir };
        applyConfigFilePrecedence(options, () => undefined);
        const config = buildConfig({ ...inputs, options, volumeMounts: options.mount as string[] });
        const agent = generateDockerCompose(config, mockNetworkConfig).services.agent;
        const explicit = generateDockerCompose({
          ...config,
          containerWorkDir: workspace,
          runnerToolCachePath: undefined,
          volumeMounts: [`${runtime}:${runtime}:ro`, `${cache}:${cache}:ro`],
          chrootBinariesSourcePath: arc ? path.join(runtime, 'bin') : undefined,
          chrootIdentity: arc ? { user: 'runner', uid: 1234, gid: 1235, home: `${runtime}/home` } : undefined,
        }, mockNetworkConfig).services.agent;
        expect(agent.environment).toEqual(explicit.environment);
        expect(agent.environment?.AWF_WORKDIR).toBe(workspace);
        const targets = (volumes?: string[]) => volumes?.map(spec => spec.slice(spec.indexOf(':'))).sort();
        expect(targets(agent.volumes)).toEqual(targets(explicit.volumes));
        expect(agent.volumes).toEqual(expect.arrayContaining([
          `${workspace}:/host${workspace}:rw`, `${runtime}:/host${runtime}:ro`, `${cache}:/host${cache}:ro`,
        ]));
        expect(agent.volumes?.includes(`${path.join(runtime, 'bin')}:/host/tmp/awf-runner-bin:ro`)).toBe(arc);
        if (arc) {
          expect(agent.tmpfs).toContain(`/host${runtime}/home:rw,exec,nosuid,nodev,size=1g,uid=1234,gid=1235,mode=0700`);
        } else {
          expect(agent.tmpfs).not.toContain(`/host${runtime}/home:rw,exec,nosuid,nodev,size=1g`);
        }
        expect(fs.readFileSync(configPath, 'utf8')).toBe(raw);
      });
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('keeps the derived runtime home private when an explicit identity home overrides it', () => {
    const config: WrapperConfig = {
      ...mockConfig,
      runnerTopology: 'arc-dind',
      chrootRuntimeHome: '/runner/runtime/home',
      chrootIdentity: { home: '/home/custom', uid: 1234, gid: 1235 },
    };

    const agent = generateDockerCompose(config, mockNetworkConfig).services.agent;

    expect(agent.tmpfs).toContain(
      '/host/runner/runtime/home:rw,exec,nosuid,nodev,size=1g,uid=1234,gid=1235,mode=0700',
    );
    expect(agent.tmpfs).not.toContain('/host/home/custom:rw,exec,nosuid,nodev,size=1g,uid=1234,gid=1235,mode=0700');
  });
});

describe('generateDockerCompose: ARC/DinD shared-file ownership', () => {
  function sharedWriters() {
    return generateDockerCompose({
      ...mockConfig,
      runnerTopology: 'arc-dind',
      dockerHostPathPrefix: '/tmp',
      enableApiProxy: true,
      difcProxyHost: 'host.docker.internal:18443',
    }, {
      ...mockNetworkConfig,
      proxyIp: '172.30.0.30',
      cliProxyIp: '172.30.0.50',
    }).services;
  }

  it('uses the runner identity rather than image-defined users for shared log writers', () => {
    jest.spyOn(hostIdentity, 'getSafeHostUid').mockReturnValue('12345');
    jest.spyOn(hostIdentity, 'getSafeHostGid').mockReturnValue('23456');

    const services = sharedWriters();
    for (const name of ['api-proxy', 'cli-proxy']) {
      expect(services[name].user).toBe('12345:23456');
    }
  });

  const testRunnerOwnership = process.platform === 'linux'
    && (process.getuid?.() ?? 0) >= 1000 && (process.getgid?.() ?? 0) > 0
    ? it : it.skip;
  testRunnerOwnership('creates runner-owned files that the runner can rewrite and atomically replace', () => {
    const services = sharedWriters();
    for (const name of ['api-proxy', 'cli-proxy']) {
      const [uid, gid] = (services[name].user as string).split(':').map(Number);
      const file = path.join(mockConfig.workDir, `${name}.jsonl`);
      const child = spawnSync(process.execPath, ['-e',
        'require("fs").writeFileSync(process.argv[1], "original\\n", {mode: 0o600})', file,
      ], { uid, gid, encoding: 'utf8', env: {}, timeout: 10000 });

      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      const fileFd = fs.openSync(file, 'r+');
      try {
        expect(fs.fstatSync(fileFd)).toMatchObject({ uid: process.getuid!(), gid: process.getgid!() });
        expect(fs.fstatSync(fileFd).mode & 0o777).toBe(0o600);
        fs.writeFileSync(fileFd, 'rewritten\n');

        const replacement = `${file}.tmp`;
        const replacementFd = fs.openSync(replacement, 'wx+', 0o600);
        try {
          fs.writeFileSync(replacementFd, 'replaced\n');
          fs.renameSync(replacement, file);
          const contents = Buffer.alloc(Buffer.byteLength('replaced\n'));
          expect(fs.readSync(replacementFd, contents, 0, contents.length, 0)).toBe(contents.length);
          expect(contents.toString()).toBe('replaced\n');
          const entries = fs.readdirSync(mockConfig.workDir);
          expect(entries).toContain(path.basename(file));
          expect(entries).not.toContain(path.basename(replacement));
        } finally {
          fs.closeSync(replacementFd);
        }
      } finally {
        fs.closeSync(fileFd);
      }
    }
  });
});

describe('generateDockerCompose: host-gateway IP passthrough (AWF_HOST_GATEWAY_IP)', () => {
  afterEach(() => {
    mockResolveDockerHostGateway.mockReset();
  });

  it('should pass AWF_HOST_GATEWAY_IP to iptables-init when enableHostAccess is true', () => {
    mockResolveDockerHostGateway.mockReturnValue('192.168.1.100');
    const config = { ...mockConfig, enableHostAccess: true };
    const result = generateDockerCompose(config, mockNetworkConfig);
    const initEnv = result.services['iptables-init']?.environment as Record<string, string>;

    expect(mockResolveDockerHostGateway).toHaveBeenCalled();
    expect(initEnv.AWF_HOST_GATEWAY_IP).toBe('192.168.1.100');
  });

  it('should set AWF_HOST_GATEWAY_IP to empty when enableHostAccess is false', () => {
    const result = generateDockerCompose(mockConfig, mockNetworkConfig);
    const initEnv = result.services['iptables-init']?.environment as Record<string, string>;

    expect(mockResolveDockerHostGateway).not.toHaveBeenCalled();
    expect(initEnv.AWF_HOST_GATEWAY_IP).toBe('');
  });

  it('should set AWF_HOST_GATEWAY_IP to empty when detection fails', () => {
    mockResolveDockerHostGateway.mockReturnValue(undefined);
    const config = { ...mockConfig, enableHostAccess: true };
    const result = generateDockerCompose(config, mockNetworkConfig);
    const initEnv = result.services['iptables-init']?.environment as Record<string, string>;

    expect(initEnv.AWF_HOST_GATEWAY_IP).toBe('');
  });
});

describe('generateDockerCompose: sysroot-stage service (runner.topology = arc-dind)', () => {
  it.each([true, false])('retains executable protections and credential masks through sysroot filters (.docker exists=%s)', (dockerExists) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-install-home-'));
    try {
      fs.mkdirSync(path.join(home, '.local/lib/awf'), { recursive: true });
      if (dockerExists) fs.mkdirSync(path.join(home, '.docker'));
      fs.mkdirSync(path.join(home, '.config/gh'), { recursive: true });
      fs.writeFileSync(path.join(home, '.config/gh/hosts.yml'), 'fixture');
      jest.spyOn(hostIdentity, 'getRealUserHome').mockReturnValue(home);
      const agent = generateDockerCompose({
        ...mockConfig,
        runnerTopology: 'arc-dind',
        dockerHostPathPrefix: '/daemon',
        volumeMounts: [`${home}:${home}:rw`],
      }, mockNetworkConfig, undefined, undefined, {
        effectiveHome: home,
        prepareNestedMountpoints: () => [],
      }).services.agent;
      const narrow = dockerExists || process.platform === 'linux';
      expect(agent.volumes).toContain(`/daemon${home}:/host${home}:${narrow ? 'rw' : 'ro'}`);
      expect(agent.volumes).toContain(`/daemon${home}/.local:/host${home}/.local:ro`);
      if (narrow) {
        expect(agent.volumes).toContain(`/daemon${home}/.docker:/host${home}/.docker:ro`);
      }
      expect(agent.volumes).toContain(`/dev/null:/host${home}/.config/gh/hosts.yml:ro`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(['workspace', 'custom bind'])('keeps an explicit --home reusable when exposed as a %s', exposure => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-reusable-home-'));
    try {
      const config = {
        ...mockConfig,
        homeDir: home,
        ...(exposure === 'custom bind' ? { volumeMounts: [`${home}:${home}:rw`] } : {}),
      };
      expect(resolveAgentHome(config)).toBe(fs.realpathSync(home));
      withEnv({ GITHUB_WORKSPACE: exposure === 'workspace' ? home : process.cwd() }, () => {
        const agent = generateDockerCompose(config, mockNetworkConfig, undefined, undefined, {
          effectiveHome: home,
          prepareNestedMountpoints: () => [],
        }).services.agent;
        expect(agent.volumes).toContain(`${home}:/host${home}:ro`);
      });
      expect(fs.existsSync(path.join(home, '.docker'))).toBe(false);
      expect(resolveAgentHome(config)).toBe(fs.realpathSync(home));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([
    [undefined, '/tmp/gh-aw'],
    ['/tmp', '/tmp/gh-aw'],
    ['/host', '/host/tmp/gh-aw'],
  ])('keeps Copilot SDK paths under the handoff with private host TMPDIR (prefix=%s)',
    (dockerHostPathPrefix, handoffSource) => {
      jest.spyOn(dockerHostStaging, 'stageHostFile').mockReturnValue(undefined);
      const privateRuntime = path.join(mockConfig.workDir, 'gh-aw-runtime-private');
      fs.mkdirSync(privateRuntime, { mode: 0o700 });

      withEnv({ TMPDIR: privateRuntime, TMP: privateRuntime, TEMP: privateRuntime }, () => {
        const agent = generateDockerCompose({
          ...mockConfig,
          workDir: path.join(privateRuntime, 'awf'),
          runnerTopology: 'arc-dind',
          dockerHostPathPrefix,
          envAll: true,
        }, mockNetworkConfig).services.agent;
        const environment = agent.environment as Record<string, string>;
        const child = spawnSync(process.execPath, ['-e', `
          const path = require('path');
          const agentsBaseDir = path.join(require('os').tmpdir(), 'gh-aw');
          const defaultSessionStateBase = path.join(
            agentsBaseDir, 'sandbox', 'agent', 'logs', 'copilot-session-state');
          console.log(JSON.stringify({ agentsBaseDir, defaultSessionStateBase }));
        `], {
          env: { TMPDIR: environment.TMPDIR, TMP: environment.TMP, TEMP: environment.TEMP },
          encoding: 'utf8',
          timeout: 10000,
        });

        expect(child.error).toBeUndefined();
        expect(child.status).toBe(0);
        expect(JSON.parse(child.stdout)).toEqual({
          agentsBaseDir: '/tmp/gh-aw',
          defaultSessionStateBase: '/tmp/gh-aw/sandbox/agent/logs/copilot-session-state',
        });
        expect(agent.volumes).toEqual(expect.arrayContaining([
          `${handoffSource}:/tmp/gh-aw:rw`,
          `${handoffSource}:/host/tmp/gh-aw:rw`,
        ]));
        expect(agent.volumes?.some(volume => volume.split(':')[0].includes(privateRuntime))).toBe(false);
        expect(process.env.TMPDIR).toBe(privateRuntime);
        expect(fs.readdirSync(privateRuntime)).not.toContain('gh-aw');
      });
    },
  );

  it('adds sysroot-stage service when runnerTopology is arc-dind', () => {
    const config = { ...mockConfig, runnerTopology: 'arc-dind' as const };
    const result = generateDockerCompose(config, mockNetworkConfig);

    expect(result.services['sysroot-stage']).toBeDefined();
    expect(result.services['sysroot-stage'].container_name).toBe('awf-sysroot-stage');
    expect(result.services['sysroot-stage'].image).toBe(
      'ghcr.io/github/gh-aw-firewall/build-tools:latest',
    );
  });

  it('does not add sysroot-stage when runnerTopology is not set', () => {
    const result = generateDockerCompose(mockConfig, mockNetworkConfig);
    expect(result.services['sysroot-stage']).toBeUndefined();
  });

  it('does not add sysroot-stage when runnerTopology is standard', () => {
    const config = { ...mockConfig, runnerTopology: 'standard' as const };
    const result = generateDockerCompose(config, mockNetworkConfig);
    expect(result.services['sysroot-stage']).toBeUndefined();
  });

  it('agent depends_on sysroot-stage with service_completed_successfully', () => {
    const config = { ...mockConfig, runnerTopology: 'arc-dind' as const };
    const result = generateDockerCompose(config, mockNetworkConfig);

    expect(result.services.agent.depends_on).toMatchObject({
      'sysroot-stage': { condition: 'service_completed_successfully' },
    });
  });

  it('declares sysroot named volume', () => {
    const config = { ...mockConfig, runnerTopology: 'arc-dind' as const };
    const result = generateDockerCompose(config, mockNetworkConfig);

    expect(result.volumes).toBeDefined();
    expect(result.volumes!.sysroot).toEqual({});
  });

  it('adds sysroot:/host:rw to agent volumes', () => {
    const config = { ...mockConfig, runnerTopology: 'arc-dind' as const };
    const result = generateDockerCompose(config, mockNetworkConfig);

    expect(result.services.agent.volumes).toContain('sysroot:/host:rw');
  });

  it('does not retain base-system bind mounts that shadow sysroot', () => {
    const config = {
      ...mockConfig,
      runnerTopology: 'arc-dind' as const,
      dockerHostPathPrefix: '/daemon-root',
    };
    const result = generateDockerCompose(config, mockNetworkConfig);
    const volumes = result.services.agent.volumes as string[];

    expect(volumes).not.toContain('/usr:/host/usr:ro');
    expect(volumes).not.toContain('/bin:/host/bin:ro');
    expect(volumes).not.toContain('/lib:/host/lib:ro');
    expect(volumes).not.toContain('/lib64:/host/lib64:ro');
    expect(volumes).not.toContain('/opt:/host/opt:ro');
    expect(volumes).toContain('/sys:/host/sys:ro');
    expect(volumes).toContain('/dev:/host/dev:ro');
    expect(volumes.some(v => v.includes(':/host/usr:ro'))).toBe(false);
    expect(volumes.some(v => v.includes(':/host/bin:ro'))).toBe(false);
    expect(volumes.some(v => v.includes(':/host/sbin:ro'))).toBe(false);
    expect(volumes.some(v => v.includes(':/host/lib:ro'))).toBe(false);
    expect(volumes.some(v => v.includes(':/host/lib64:ro'))).toBe(false);
    expect(volumes.some(v => v.includes(':/host/opt:ro'))).toBe(false);
    expect(volumes.filter(v => v.endsWith(':/host/sys:ro'))).toEqual(['/sys:/host/sys:ro']);
    expect(volumes.filter(v => v.endsWith(':/host/dev:ro'))).toEqual(['/dev:/host/dev:ro']);
  });

  it('does not declare sysroot volume when topology is standard', () => {
    const result = generateDockerCompose(mockConfig, mockNetworkConfig);
    expect(result.volumes).toBeUndefined();
  });

  it('uses custom sysrootImage when configured', () => {
    const config = {
      ...mockConfig,
      runnerTopology: 'arc-dind' as const,
      sysrootImage: 'ghcr.io/my-org/custom:v1',
    };
    const result = generateDockerCompose(config, mockNetworkConfig);

    expect(result.services['sysroot-stage'].image).toBe('ghcr.io/my-org/custom:v1');
  });

  it('uses imageTag in default sysroot image', () => {
    const config = {
      ...mockConfig,
      runnerTopology: 'arc-dind' as const,
      imageTag: '0.28.0',
    };
    const result = generateDockerCompose(config, mockNetworkConfig);

    expect(result.services['sysroot-stage'].image).toBe(
      'ghcr.io/github/gh-aw-firewall/build-tools:0.28.0',
    );
  });

  it('warns when runnerToolCachePath is under /opt', () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation();
    const config = {
      ...mockConfig,
      runnerTopology: 'arc-dind' as const,
      runnerToolCachePath: '/opt/hostedtoolcache',
    };

    generateDockerCompose(config, mockNetworkConfig);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('under /opt (/opt/hostedtoolcache)')
    );
    warnSpy.mockRestore();
  });

  it('does not warn when runnerToolCachePath is on a shared path', () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation();
    const config = {
      ...mockConfig,
      runnerTopology: 'arc-dind' as const,
      runnerToolCachePath: '/var/lib/awf/tool-cache',
    };

    generateDockerCompose(config, mockNetworkConfig);

    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('under /opt'));
    warnSpy.mockRestore();
  });

  it('declares sysroot volume in network-isolation mode', () => {
    const config = {
      ...mockConfig,
      networkIsolation: true,
      runnerTopology: 'arc-dind' as const,
    };
    const result = generateDockerCompose(config, mockNetworkConfig);

    expect(result.volumes).toEqual({ sysroot: {} });
  });

  it('filters out workDir and home dot-directory bind mounts on split-fs', () => {
    const config = {
      ...mockConfig,
      runnerTopology: 'arc-dind' as const,
      workDir: '/tmp/awf-12345',
    };
    const result = generateDockerCompose(config, mockNetworkConfig);
    const volumes = result.services.agent.volumes as string[];
    const workspaceDir = process.env.GITHUB_WORKSPACE || process.cwd();

    // workDir-based mounts should be dropped
    expect(volumes.some(v => v.startsWith('/tmp/awf-12345'))).toBe(false);

    // Home dot-directory mounts should be dropped, but workspace mounts under home should remain.
    const effectiveHomeForFilter = getRealUserHome();
    const homeTargets = volumes
      .filter(v => {
        const target = v.split(':')[1];
        return target.startsWith(`/host${effectiveHomeForFilter}`) && !v.startsWith('/dev/null');
      })
      .map(v => v.split(':')[1]);

    expect(homeTargets).toContain(`/host${workspaceDir}`);
    expect(homeTargets.some(target => target.startsWith(`/host${effectiveHomeForFilter}/.`))).toBe(false);

    // An explicitly supplied home-root mount (including trailing slash source)
    // survives the filter: the caller vouches for its daemon visibility, and a
    // writable /host$HOME is required by the credential overlays and entrypoint.
    const effectiveHome = path.join(mockConfig.workDir, 'fixture-home');
    fs.mkdirSync(path.join(effectiveHome, '.local'), { recursive: true });
    fs.mkdirSync(path.join(effectiveHome, '.docker'));
    jest.spyOn(hostIdentity, 'getRealUserHome').mockReturnValue(effectiveHome);
    const configWithHomeRootMount = {
      ...config,
      volumeMounts: [`${effectiveHome}/:/host${effectiveHome}:rw`],
    };
    const resultWithHomeRootMount = generateDockerCompose(configWithHomeRootMount, mockNetworkConfig);
    const homeRootMounts = (resultWithHomeRootMount.services.agent.volumes as string[]).filter(v => {
      const target = v.split(':')[1];
      return target === `/host${effectiveHome}` || target === `/host${effectiveHome}/`;
    });
    expect(homeRootMounts).toEqual([`${effectiveHome}/:/host${effectiveHome}:rw`]);

    // The chroot-home volume sourced from workDir is still dropped.
    expect(
      (resultWithHomeRootMount.services.agent.volumes as string[]).some(v =>
        v.startsWith('/tmp/awf-12345-chroot-home'),
      ),
    ).toBe(false);

    // A writable home keeps masks only for credentials that already exist.
    for (const credentialFile of ['.npmrc', '.docker/config.json', '.composer/auth.json']) {
      expect(
        (resultWithHomeRootMount.services.agent.volumes as string[]).includes(
          `/dev/null:/host${effectiveHome}/${credentialFile}:ro`,
        ),
      ).toBe(fs.existsSync(path.join(effectiveHome, credentialFile)));
    }

    // Without such a mount, those overlays are skipped (no writable parent exists).
    expect(
      volumes.some(
        v => v.startsWith('/dev/null:') && v.split(':')[1].startsWith(`/host${effectiveHomeForFilter}/`),
      ),
    ).toBe(false);

    // Host /tmp stays isolated; the narrow handoff, kernel paths, and staged sysroot remain.
    expect(volumes).toContain('/tmp/gh-aw:/tmp/gh-aw:rw');
    expect(volumes).not.toContain('/tmp:/tmp:rw');
    expect(result.services.agent.tmpfs).toEqual(expect.arrayContaining([
      '/tmp:rw,exec,nosuid,nodev,size=2097152k',
      '/host/tmp:rw,exec,nosuid,nodev,size=2097152k',
    ]));
    expect(volumes).toContain('/sys:/host/sys:ro');
    expect(volumes).toContain('/dev:/host/dev:ro');
    expect(volumes).toContain('sysroot:/host:rw');
  });

  it('drops the workDir-adjacent chroot-home bind mount on split-fs', () => {
    const config = {
      ...mockConfig,
      runnerTopology: 'arc-dind' as const,
      workDir: '/tmp/awf-12345',
    };
    const result = generateDockerCompose(config, mockNetworkConfig);
    const volumes = result.services.agent.volumes as string[];

    // The empty-home mount is sourced from `${workDir}-chroot-home`, a sibling
    // of workDir under the runner's /tmp that the DinD daemon cannot see.
    expect(volumes.some(v => v.split(':')[0] === '/tmp/awf-12345-chroot-home')).toBe(false);
    expect(volumes.some(v => v.split(':')[0].startsWith('/tmp/awf-12345'))).toBe(false);
  });

  // Regression test for gh-aw-firewall#7994: on real ARC/DinD runners
  // `--docker-host-path-prefix` is set alongside `runnerTopology: arc-dind`.
  // `buildAgentVolumes` applies that prefix before this split-fs filter
  // ever sees the volumes, so a chroot-home/`$HOME` dot-dir mount that
  // should have been dropped as workDir/home-derived instead survived
  // pointing at a daemon-invisible path — and Docker failed creating the
  // `/dev/null` -> `.npmrc` mountpoint with a read-only-filesystem error.
  it('drops the prefixed chroot-home volume and credential overlays when docker-host-path-prefix is set', () => {
    const config = {
      ...mockConfig,
      runnerTopology: 'arc-dind' as const,
      workDir: '/tmp/awf-12345',
      dockerHostPathPrefix: '/host',
    };
    const result = generateDockerCompose(config, mockNetworkConfig);
    const volumes = result.services.agent.volumes as string[];
    const effectiveHome = getRealUserHome();

    // No mount sourced from the (prefixed) workDir or its chroot-home
    // sibling should survive — the daemon cannot resolve either path.
    expect(volumes.some(v => v.split(':')[0].includes('/tmp/awf-12345'))).toBe(false);

    // Without an explicit writable `--mount` for the home root, the
    // credential-hiding overlays for these exact files (the ones named in
    // the issue) must be dropped rather than emitted against a mountpoint
    // Docker cannot create.
    for (const credentialFile of ['.npmrc', '.docker/config.json', '.composer/auth.json']) {
      expect(volumes).not.toContain(`/dev/null:/host${effectiveHome}/${credentialFile}:ro`);
    }

    // The direct (non-chroot) overlays on the container's own rootfs are
    // unaffected and still mask the same files.
    for (const credentialFile of ['.npmrc', '.docker/config.json', '.composer/auth.json']) {
      expect(volumes).toContain(`/dev/null:${effectiveHome}/${credentialFile}:ro`);
    }
  });

  it('keeps prefixed masks only for existing credentials behind an explicit writable home mount', () => {
    const effectiveHome = getRealUserHome();
    const homeSource = path.join(mockConfig.workDir, 'home');
    fs.mkdirSync(homeSource);
    fs.writeFileSync(path.join(homeSource, '.npmrc'), '');
    const config = {
      ...mockConfig,
      runnerTopology: 'arc-dind' as const,
      workDir: '/tmp/awf-12345',
      dockerHostPathPrefix: '/host',
      volumeMounts: [`${homeSource}/:/host${effectiveHome}:rw`],
    };
    const result = generateDockerCompose(config, mockNetworkConfig);
    const volumes = result.services.agent.volumes as string[];

    // The home-root mount survives, prefixed exactly once. Only the existing
    // credential needs a mask; missing targets must not become host placeholders.
    expect(volumes).toContain(`/host${homeSource}/:/host${effectiveHome}:rw`);
    expect(volumes).toContain(`/dev/null:/host${effectiveHome}/.npmrc:ro`);

    for (const credentialFile of ['.docker/config.json', '.composer/auth.json']) {
      expect(volumes).not.toContain(`/dev/null:/host${effectiveHome}/${credentialFile}:ro`);
    }
    expect(fs.readdirSync(homeSource)).toEqual(['.npmrc']);
  });

  it.each(['', '/', '///'])('keeps a GitHub credential mask behind a read-only home after filtering (target suffix=%s)', (suffix) => {
    const effectiveHome = path.join(mockConfig.workDir, 'effective-home');
    const homeSource = path.join(mockConfig.workDir, 'home-source');
    fs.mkdirSync(path.join(homeSource, '.config/gh'), { recursive: true });
    fs.writeFileSync(path.join(homeSource, '.config/gh/hosts.yml'), 'DUMMY_SECRET_VALUE');
    fs.mkdirSync(effectiveHome);
    const config = {
      ...mockConfig,
      workDir: '/tmp/awf-12345',
      runnerTopology: 'arc-dind' as const,
      dockerHostPathPrefix: '/host',
      filesystemAllowWrite: [],
      volumeMounts: [`${homeSource}/:/host${effectiveHome}${suffix}:rw`],
    };

    const result = generateDockerCompose(config, mockNetworkConfig, undefined, undefined, { effectiveHome });
    const volumes = result.services.agent.volumes as string[];

    expect(volumes).toContain(`/host${homeSource}/:/host${effectiveHome}${suffix}:ro`);
    expect(volumes).toContain(`/dev/null:/host${effectiveHome}/.config/gh/hosts.yml:ro`);
  });

  it('drops a GitHub credential mask when only the filtered automatic .config mount contains it', () => {
    const effectiveHome = path.join(mockConfig.workDir, 'effective-home');
    const homeSource = path.join(mockConfig.workDir, 'home-source');
    fs.mkdirSync(path.join(effectiveHome, '.config/gh'), { recursive: true });
    fs.writeFileSync(path.join(effectiveHome, '.config/gh/hosts.yml'), 'DUMMY_SECRET_VALUE');
    fs.mkdirSync(homeSource);
    const config = {
      ...mockConfig,
      workDir: '/tmp/awf-12345',
      runnerTopology: 'arc-dind' as const,
      dockerHostPathPrefix: '/host',
      volumeMounts: [`${homeSource}/:/host${effectiveHome}:rw`],
    };

    const result = generateDockerCompose(config, mockNetworkConfig, undefined, undefined, { effectiveHome });
    const volumes = result.services.agent.volumes as string[];

    expect(volumes).not.toContain(`/dev/null:/host${effectiveHome}/.config/gh/hosts.yml:ro`);
    expect(fs.readdirSync(homeSource)).toEqual([]);
  });
});
