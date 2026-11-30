import { assertAgentContainerInspection } from './private-host-socket-inspection';
import {
  BOOTSTRAP_ENV, BOOTSTRAP_PATH, COMMAND_GATE, ENTRYPOINT, wrapPrivateHostSocketCommand,
} from './private-host-socket-gate';

function inspection() {
  return {
    Id: 'a'.repeat(64),
    State: { Running: true, Pid: 123 },
    HostConfig: {
      Runtime: 'runc', Privileged: false, PidMode: '', IpcMode: 'private',
      NetworkMode: 'awf-net', VolumesFrom: [],
    },
    Config: {
      Entrypoint: [...ENTRYPOINT],
      Cmd: wrapPrivateHostSocketCommand(['/bin/true']),
      Env: [`PATH=${BOOTSTRAP_PATH}`],
    },
    Mounts: [
      { Type: 'bind', Source: '/workspace' },
      { Type: 'volume', Driver: 'local', Source: '/var/lib/docker/volumes/home/_data' },
      { Type: 'tmpfs' },
    ],
  };
}

describe('agent container inspection', () => {
  test('accepts supported topology without mutating the inspection', () => {
    const inspected = [inspection()];
    const snapshot = JSON.stringify(inspected);
    expect(() => assertAgentContainerInspection(inspected)).not.toThrow();
    expect(JSON.stringify(inspected)).toBe(snapshot);
  });

  test.each([undefined, null, {}, [], [inspection(), inspection()]])(
    'rejects invalid inspection envelopes: %j', inspected => {
      expect(() => assertAgentContainerInspection(inspected)).toThrow('invalid container inspection');
    },
  );

  test.each<[string, (container: ReturnType<typeof inspection>) => void]>([
    ['short container ID', container => { container.Id = 'a'.repeat(63); }],
    ['uppercase container ID', container => { container.Id = 'A'.repeat(64); }],
    ['missing state', container => { Object.assign(container, { State: undefined }); }],
    ['stopped container', container => { container.State.Running = false; }],
    ['zero PID', container => { container.State.Pid = 0; }],
    ['negative PID', container => { container.State.Pid = -1; }],
    ['fractional PID', container => { container.State.Pid = 1.5; }],
    ['unsafe PID', container => { container.State.Pid = Number.MAX_SAFE_INTEGER + 1; }],
    ['string PID', container => { Object.assign(container.State, { Pid: '123' }); }],
    ['missing host config', container => { Object.assign(container, { HostConfig: undefined }); }],
    ['non-runc runtime', container => { container.HostConfig.Runtime = 'runsc'; }],
    ['privileged mode', container => { container.HostConfig.Privileged = true; }],
    ['host PID namespace', container => { container.HostConfig.PidMode = 'host'; }],
    ['shared PID namespace', container => { container.HostConfig.PidMode = 'container:other'; }],
    ['host IPC namespace', container => { container.HostConfig.IpcMode = 'host'; }],
    ['shared IPC namespace', container => { container.HostConfig.IpcMode = 'container:other'; }],
    ['host network', container => { container.HostConfig.NetworkMode = 'host'; }],
    ['shared network namespace', container => { container.HostConfig.NetworkMode = 'container:other'; }],
    ['inherited volumes', container => { Object.assign(container.HostConfig, { VolumesFrom: ['other'] }); }],
    ['missing config', container => { Object.assign(container, { Config: undefined }); }],
    ['missing entrypoint', container => { Object.assign(container.Config, { Entrypoint: undefined }); }],
    ['changed entrypoint', container => { container.Config.Entrypoint = ['/bin/true']; }],
    ['missing command', container => { Object.assign(container.Config, { Cmd: undefined }); }],
    ['non-array command', container => { Object.assign(container.Config, { Cmd: '/bin/true' }); }],
    ['empty command', container => { container.Config.Cmd = []; }],
    ['gate without a command', container => { container.Config.Cmd = [...COMMAND_GATE]; }],
    ['ungated command', container => { container.Config.Cmd = ['/bin/true']; }],
    ['missing environment', container => { Object.assign(container.Config, { Env: undefined }); }],
    ['non-array environment', container => { Object.assign(container.Config, { Env: `PATH=${BOOTSTRAP_PATH}` }); }],
    ['missing trusted PATH', container => { container.Config.Env = []; }],
    ['changed PATH', container => { container.Config.Env = ['PATH=/workspace/bin']; }],
    ['missing mounts', container => { Object.assign(container, { Mounts: undefined }); }],
    ['non-array mounts', container => { Object.assign(container, { Mounts: {} }); }],
    ['unsupported mount type', container => { container.Mounts = [{ Type: 'image' }]; }],
    ['remote volume driver', container => { container.Mounts = [{ Type: 'volume', Driver: 'remote', Source: '/volume' }]; }],
    ['missing volume driver', container => { container.Mounts = [{ Type: 'volume' }]; }],
  ])('rejects %s', (_reason, change) => {
    const container = inspection();
    change(container);
    expect(() => assertAgentContainerInspection([container])).toThrow('unsupported actual container topology');
  });

  test.each(COMMAND_GATE.map((_, index) => index))('rejects altered command gate argument %i', index => {
    const container = inspection();
    container.Config.Cmd[index] += '-changed';
    expect(() => assertAgentContainerInspection([container])).toThrow('unsupported actual container topology');
  });

  test.each(BOOTSTRAP_ENV)('rejects nonempty bootstrap variable %s', key => {
    const container = inspection();
    container.Config.Env.push(`${key}=untrusted`);
    expect(() => assertAgentContainerInspection([container])).toThrow('unsupported actual container topology');
  });

  test('accepts explicitly cleared bootstrap variables', () => {
    const container = inspection();
    container.Config.Env.push(...BOOTSTRAP_ENV.map(key => `${key}=`));
    expect(() => assertAgentContainerInspection([container])).not.toThrow();
  });

  test.each([undefined, '', 'private'])('accepts supported IPC mode %j', IpcMode => {
    const container = inspection();
    Object.assign(container.HostConfig, { IpcMode });
    expect(() => assertAgentContainerInspection([container])).not.toThrow();
  });

  test.each([undefined, 'bridge', 'awf-net'])('accepts supported network mode %j', NetworkMode => {
    const container = inspection();
    Object.assign(container.HostConfig, { NetworkMode });
    expect(() => assertAgentContainerInspection([container])).not.toThrow();
  });
});
