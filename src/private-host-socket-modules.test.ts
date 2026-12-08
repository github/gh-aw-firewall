import * as facade from './private-host-sockets';
import * as mountInfo from './private-host-socket-mount-info';
import * as mounts from './private-host-socket-mounts';
import * as assertions from './private-host-socket-runtime-assertions';
import * as gateConstants from './private-host-socket-gate-constants';
import * as gates from './private-host-socket-gate-scripts';
import * as gate from './private-host-socket-gate';

describe('private host socket module boundaries', () => {
  test('shares canonical security constants between gate modules', () => {
    expect(gate.CONTROL_DIR).toBe(gateConstants.CONTROL_DIR);
    expect(gates.CONTROL_DIR).toBe(gateConstants.CONTROL_DIR);
    expect(gate.BOOTSTRAP_ENV).toBe(gateConstants.BOOTSTRAP_ENV);
    expect(gates.BOOTSTRAP_ENV).toBe(gateConstants.BOOTSTRAP_ENV);
    expect(gateConstants.BOOTSTRAP_ENV).toEqual([
      'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'GCONV_PATH', 'GLIBC_TUNABLES',
      'BASH_ENV', 'ENV', 'NODE_OPTIONS', 'SHELLOPTS', 'BASHOPTS', 'PS4',
    ]);
  });

  test.each(Object.keys(gate) as Array<keyof typeof gate>)('shares the canonical gate export %s', name => {
    expect(gates[name]).toBe(gate[name]);
  });

  test('preserves the facade public exports', () => {
    expect(Object.keys(facade).sort()).toEqual([
      'assertPrivateHostSocketRuntime',
      'configurePrivateHostSocketIsolation',
      'parseSocketMountInfo',
      'preparePrivateHostSocketIsolation',
      'privateSocketDockerHost',
      'privateSocketTestHelpers',
    ]);
    expect(facade.parseSocketMountInfo).toBe(mountInfo.parseSocketMountInfo);
    expect(facade.assertPrivateHostSocketRuntime).toBe(assertions.assertPrivateHostSocketRuntime);
    expect(facade.privateSocketDockerHost).toBe(assertions.privateSocketDockerHost);
  });

  test('keeps adversarial test helpers connected to the extracted implementations', () => {
    expect(facade.privateSocketTestHelpers).toEqual({
      readPrivateDirectories: assertions.readPrivateDirectories,
      assertDisjoint: assertions.assertDisjoint,
      coordinate: mountInfo.coordinate,
      inspectHostSource: mountInfo.inspectHostSource,
      assertAgentMountsIsolated: assertions.assertAgentMountsIsolated,
      assertRootOverlayBackingsIsolated: assertions.assertRootOverlayBackingsIsolated,
      dockerStoragePaths: assertions.dockerStoragePaths,
      ENTRYPOINT: gates.ENTRYPOINT,
      COMMAND_GATE: gates.COMMAND_GATE,
      CONTROL_DIR: gates.CONTROL_DIR,
      wrapPrivateHostSocketCommand: gates.wrapPrivateHostSocketCommand,
    });
  });

  test('keeps the mounts compatibility exports connected to their single implementations', () => {
    expect(mounts).toEqual({
      contains: mountInfo.contains,
      coordinate: mountInfo.coordinate,
      failure: mountInfo.failure,
      inspectHostSource: mountInfo.inspectHostSource,
      overlaps: mountInfo.overlaps,
      parseSocketMountInfo: mountInfo.parseSocketMountInfo,
      assertAgentMountsIsolated: assertions.assertAgentMountsIsolated,
      assertDisjoint: assertions.assertDisjoint,
      assertNestedTargetHasNoSymlink: assertions.assertNestedTargetHasNoSymlink,
      assertRootOverlayBackingsIsolated: assertions.assertRootOverlayBackingsIsolated,
      dockerStoragePaths: assertions.dockerStoragePaths,
      readPrivateDirectories: assertions.readPrivateDirectories,
    });
  });

  test('wraps command arguments without interpreting or mutating them', () => {
    const command = ['/bin/echo', 'two words', '$HOME', '"quoted"'];
    const original = [...command];
    expect(gates.wrapPrivateHostSocketCommand(command)).toEqual([...gates.COMMAND_GATE, ...original]);
    expect(command).toEqual(original);
  });
});
