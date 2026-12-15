import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { validateAwfFileConfig } from '../config-file';
import { withEnv } from '../services/service-test-setup.test-utils';
import { applyActionsDefaults, assertRuntimeDirectoryDoesNotOverlapHandoff } from './actions-defaults';

describe('runner.actions', () => {
  const actions = { runtimeDirectory: 'gh-aw', workspaceAsWorkdir: true, arcDindChroot: true, requireToolCache: true };

  it.each([
    { arcDindChroot: true }, { workspaceAsWorkdir: '$HOME' }, { unknown: true },
    ...['', '.', '..', '../other', '/etc', 'a/b', '$HOME', '$(id)', 'dir:rw'].map(runtimeDirectory => ({ runtimeDirectory })),
  ])('rejects invalid selectors %j', invalid => {
    expect(validateAwfFileConfig({ runner: { actions: invalid } })).not.toEqual([]);
  });

  it.each(['/tmp', '/tmp/gh-aw', '/tmp/gh-aw/runtime'])(
    'rejects runtime directories that overlap the writable handoff (%s)',
    runtime => expect(() => assertRuntimeDirectoryDoesNotOverlapHandoff(runtime)).toThrow('writable /tmp/gh-aw'),
  );

  it('allows runtime directories outside the writable handoff', () => {
    expect(() => assertRuntimeDirectoryDoesNotOverlapHandoff('/tmp/runner-runtime')).not.toThrow();
  });

  it.each([undefined, '', '/', 'relative', '/tmp/..', '/tmp:$HOME', '/tmp\n'])('rejects unsafe path %j', value => {
    withEnv({ RUNNER_TEMP: value, RUNNER_TOOL_CACHE: value, GITHUB_WORKSPACE: value }, () => {
      expect(() => applyActionsDefaults({}, { workspaceAsWorkdir: true })).toThrow('GITHUB_WORKSPACE');
      expect(() => applyActionsDefaults({}, { requireToolCache: true })).toThrow('RUNNER_TOOL_CACHE');
      expect(() => applyActionsDefaults({}, { runtimeDirectory: 'gh-aw' })).toThrow('RUNNER_TEMP');
    });
  });

  it('rejects missing and symlinked runtime directories', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'actions-'));
    try {
      withEnv({ RUNNER_TEMP: temp }, () => {
        const resolve = () => applyActionsDefaults({}, { runtimeDirectory: 'gh-aw' });
        expect(resolve).toThrow();
        fs.symlinkSync(os.tmpdir(), path.join(temp, 'gh-aw'));
        expect(resolve).toThrow('runtimeDirectory');
        fs.unlinkSync(path.join(temp, 'gh-aw'));
        fs.mkdirSync(path.join(temp, 'gh-aw'));
        expect(() => applyActionsDefaults({ runnerTopology: 'arc-dind' }, {
          runtimeDirectory: 'gh-aw', arcDindChroot: true,
        })).toThrow('Actions runtime bin directory');
        fs.mkdirSync(path.join(temp, 'gh-aw', 'bin'));
        fs.symlinkSync(os.tmpdir(), path.join(temp, 'gh-aw', 'home'));
        expect(() => applyActionsDefaults({ runnerTopology: 'arc-dind' }, {
          runtimeDirectory: 'gh-aw', arcDindChroot: true,
        })).toThrow('runtime home');
      });
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('preserves explicit fields and mount destinations and validates sudo identity', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'actions-'));
    const runtime = path.join(temp, 'gh-aw');
    jest.spyOn(jest.requireActual<typeof os>('os'), 'userInfo').mockReturnValue({
      username: 'root', uid: 0, gid: 0, homedir: '/root', shell: '/bin/bash',
    });
    try {
      fs.mkdirSync(runtime);
      fs.mkdirSync(path.join(runtime, 'bin'));
      fs.mkdirSync(path.join(runtime, 'home'));
      const explicit = {
        runnerTopology: 'arc-dind', containerWorkdir: '/work', runnerToolCachePath: temp,
        chrootBinariesSourcePath: '/custom', chrootIdentityHome: '/home/custom', chrootIdentityUser: 'custom',
        mount: [`${runtime}:${runtime}:ro`],
      };
      withEnv({
        RUNNER_TEMP: temp, RUNNER_TOOL_CACHE: undefined, GITHUB_WORKSPACE: undefined,
        SUDO_UID: '1001', SUDO_GID: '1002', SUDO_USER: 'runner',
      }, () => {
        const options = { ...explicit };
        applyActionsDefaults(options, actions);
        expect(options).toEqual({
          ...explicit,
          chrootRuntimeHome: path.join(runtime, 'home'),
          chrootIdentityUid: '1001',
          chrootIdentityGid: '1002',
        });
        process.env.SUDO_UID = '0';
        expect(() => applyActionsDefaults({ ...explicit }, actions)).toThrow('non-root');
      });
    } finally {
      jest.restoreAllMocks();
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
