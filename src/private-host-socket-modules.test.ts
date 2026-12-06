import * as facade from './private-host-sockets';
import * as mountInfo from './private-host-socket-mount-info';
import * as assertions from './private-host-socket-runtime-assertions';
import * as gates from './private-host-socket-gate-scripts';
import * as gate from './private-host-socket-gate';

describe('private host socket module boundaries', () => {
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

  test.each([
    ['/private', '/private', true, true],
    ['/private', '/private/socket', true, true],
    ['/private/socket', '/private', false, true],
    ['/private', '/private-sibling', false, false],
  ])('preserves path boundaries for %s and %s', (parent, child, contained, overlapping) => {
    expect(mountInfo.contains(parent, child)).toBe(contained);
    expect(mountInfo.overlaps(parent, child)).toBe(overlapping);
  });

  test('wraps command arguments without interpreting or mutating them', () => {
    const command = ['/bin/echo', 'two words', '$HOME', '"quoted"'];
    const original = [...command];
    expect(gates.wrapPrivateHostSocketCommand(command)).toEqual([...gates.COMMAND_GATE, ...original]);
    expect(command).toEqual(original);
  });
});
