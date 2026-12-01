import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import execa from 'execa';
import type { WrapperConfig } from './types';
import { AGENT_CONTAINER_NAME } from './constants';
import { getLocalDockerEnv } from './docker-host';
import {
  contains, coordinate, failure, inspectHostSource, parseSocketMountInfo,
} from './private-host-socket-mount-info';
import {
  assertAgentMountsIsolated, assertDisjoint, assertDockerSocketDisjoint, assertNestedTargetHasNoSymlink,
  assertPrivateHostSocketRuntime, assertRootOverlayBackingsIsolated, dockerStoragePaths,
  privateSocketDockerHost, readPrivateDirectories,
} from './private-host-socket-runtime-assertions';
import {
  BOOTSTRAP_ENV, BOOTSTRAP_PATH, CHROOT_GATE_VERSION, COMMAND_GATE, CONTROL_DIR,
  ENTRYPOINT, ENTRYPOINT_PATH, wrapPrivateHostSocketCommand,
} from './private-host-socket-gate-scripts';

export { parseSocketMountInfo } from './private-host-socket-mount-info';
export { assertPrivateHostSocketRuntime, privateSocketDockerHost } from './private-host-socket-runtime-assertions';

/**
 * Applied to the final Compose service, after optional mounts and path translation.
 * Hold even entrypoint/profile/harness execution until the kernel topology is checked.
 */
export function configurePrivateHostSocketIsolation(config: WrapperConfig, service: {
  volumes: string[];
  tmpfs: string[];
  environment: Record<string, string>;
  entrypoint?: string[];
  runtime?: string;
  healthcheck: { test: string[] };
  command?: string[];
}): void {
  if (!config.privateHostSocketDirs?.length) return;
  assertPrivateHostSocketRuntime(config);
  const mounts = parseSocketMountInfo(fs.readFileSync('/proc/self/mountinfo', 'utf8'));
  const roots = readPrivateDirectories(config, mounts);
  const volumes: Array<{ source: string; target: string }> = [];
  for (const spec of service.volumes) {
    const parts = spec.split(':');
    const [source, target, mode] = parts;
    if (parts.length < 2 || parts.length > 3 || !source || !path.isAbsolute(target)
      || (mode !== undefined && mode !== 'ro' && mode !== 'rw')) {
      throw failure('unsupported mount syntax');
    }
    if (target.split('/').some(component => component === '.' || component === '..')) {
      throw failure('path traversal components are unsupported');
    }
    if (source.split('/').some(component => component === '.' || component === '..')) {
      throw failure('path traversal components are unsupported');
    }
    volumes.push({ source, target: path.normalize(target) });
    // Standalone named volumes are checked using their actual kernel mounts before release.
    if (!path.isAbsolute(source)) continue;
    const visible = inspectHostSource(source, mounts);
    assertDisjoint(roots, visible);
    assertDockerSocketDisjoint(config, mounts, visible);
  }
  for (const target of [...service.volumes.map(spec => spec.split(':')[1]), ...service.tmpfs.map(spec => spec.split(':')[0])]) {
    const resolved = path.normalize(target);
    for (const cover of volumes) {
      if (cover.target !== resolved && contains(cover.target, resolved)) {
        if (!path.isAbsolute(cover.source)) throw failure('uninspectable nested target under a named volume');
        assertNestedTargetHasNoSymlink(cover.source, cover.target, resolved);
      }
    }
  }
  for (const key of BOOTSTRAP_ENV) {
    if (service.environment[key]) throw failure(`unsupported bootstrap environment variable ${key}`);
    // Also override inherited image defaults before the first ELF process starts.
    service.environment[key] = '';
  }
  for (const key of Object.keys(service.environment)) {
    if (/^BASH_FUNC_.*%%$/.test(key)) delete service.environment[key];
  }
  service.environment.PATH = BOOTSTRAP_PATH;
  service.entrypoint = ENTRYPOINT.map(argument => argument.replace(/\$/g, '$$$$'));
  service.command = wrapPrivateHostSocketCommand(service.command ?? ['/bin/bash', '-c', config.agentCommand]);
  service.runtime = 'runc';
  service.healthcheck.test = ['CMD', '/bin/true'];
  const uid = service.environment.AWF_CHROOT_IDENTITY_UID || service.environment.AWF_USER_UID || '1001';
  const gid = service.environment.AWF_CHROOT_IDENTITY_GID || service.environment.AWF_USER_GID || '1001';
  if (!/^[1-9]\d*$/.test(uid) || !/^[1-9]\d*$/.test(gid)) throw failure('unsupported agent identity');
  for (const prefix of ['', '/host']) {
    service.tmpfs.push(
      `${prefix}${CONTROL_DIR}:rw,noexec,nosuid,nodev,size=64k,mode=0711,uid=0,gid=0`,
      `${prefix}${CONTROL_DIR}/probe:rw,noexec,nosuid,nodev,size=64k,mode=0700,uid=${uid},gid=${gid}`,
    );
  }
}

/**
 * Snapshot before startup, then prove the actual running container's complete mount
 * namespace and unchanged private roots before opening its pre-entrypoint gate.
 * No host socket is removed, chmodded, masked, or exported to another service.
 */
export function preparePrivateHostSocketIsolation(config: WrapperConfig): (() => Promise<'setup-exited' | void>) | undefined {
  if (!config.privateHostSocketDirs?.length) return undefined;
  assertPrivateHostSocketRuntime(config);
  const roots = readPrivateDirectories(config, parseSocketMountInfo(fs.readFileSync('/proc/self/mountinfo', 'utf8')));
  return async () => {
    const dockerOptions = {
      env: { ...getLocalDockerEnv(), DOCKER_HOST: privateSocketDockerHost(config) },
      timeout: 10_000, maxBuffer: 1024 * 1024,
    };
    const result = await execa('docker', ['inspect', AGENT_CONTAINER_NAME], dockerOptions);
    const inspected = JSON.parse(result.stdout);
    if (!Array.isArray(inspected) || inspected.length !== 1) throw failure('invalid container inspection');
    const container = inspected[0];
    const hostConfig = container.HostConfig;
    if (
      !/^[a-f0-9]{64}$/.test(container.Id) || !container.State?.Running
      || !Number.isSafeInteger(container.State.Pid) || container.State.Pid <= 0
      || hostConfig?.Runtime !== 'runc' || hostConfig.Privileged
      || hostConfig.PidMode || (hostConfig.IpcMode && hostConfig.IpcMode !== 'private')
      || hostConfig.NetworkMode === 'host' || hostConfig.NetworkMode?.startsWith('container:')
      || hostConfig.VolumesFrom?.length
      || JSON.stringify(container.Config?.Entrypoint) !== JSON.stringify(ENTRYPOINT)
      || !Array.isArray(container.Config?.Cmd) || container.Config.Cmd.length <= COMMAND_GATE.length
      || !COMMAND_GATE.every((argument, index) => container.Config.Cmd[index] === argument)
      || !Array.isArray(container.Config?.Env)
      || BOOTSTRAP_ENV.some(key => container.Config.Env.some((entry: string) =>
        entry.startsWith(`${key}=`) && entry !== `${key}=`))
      || !container.Config.Env.includes(`PATH=${BOOTSTRAP_PATH}`)
      || !Array.isArray(container.Mounts)
      || container.Mounts.some((mount: { Type: string; Driver?: string }) =>
        !['bind', 'volume', 'tmpfs'].includes(mount.Type)
        || (mount.Type === 'volume' && mount.Driver !== 'local'))
    ) throw failure('unsupported actual container topology');

    const hostMounts = parseSocketMountInfo(fs.readFileSync('/proc/self/mountinfo', 'utf8'));
    for (const mount of container.Mounts as Array<{ Type: string; Source?: string }>) {
      if (mount.Type === 'tmpfs') continue;
      if (!mount.Source || !path.isAbsolute(mount.Source)) throw failure('uninspectable actual mount source');
      const visible = inspectHostSource(mount.Source, hostMounts);
      assertDisjoint(roots, visible);
      assertDockerSocketDisjoint(config, hostMounts, visible);
    }
    const assertRootsUnchanged = (): void => {
      const current = readPrivateDirectories(config, parseSocketMountInfo(fs.readFileSync('/proc/self/mountinfo', 'utf8')));
      if (JSON.stringify(current) !== JSON.stringify(roots)) throw failure('private paths changed during startup');
    };
    assertRootsUnchanged();
    const procRoot = `/proc/${container.State.Pid}/root`;
    const chroot = container.Config.Env.includes('AWF_CHROOT_ENABLED=true');
    if (chroot && !fs.readFileSync(path.join(procRoot, ENTRYPOINT_PATH), 'utf8').includes(CHROOT_GATE_VERSION)) {
      throw failure('agent image does not support the pre-PATH chroot gate');
    }
    const agentMounts = parseSocketMountInfo(fs.readFileSync(`/proc/${container.State.Pid}/mountinfo`, 'utf8'));
    const rootMounts = agentMounts.filter(mount => mount.mountPoint === '/');
    if (rootMounts.length !== 1) throw failure('uninspectable container root mount');
    const rootMount = rootMounts[0];
    assertAgentMountsIsolated(roots, agentMounts, rootMount);
    assertDockerSocketDisjoint(config, hostMounts, agentMounts);

    // Docker storage can be an overlay backing directory, an alias not represented
    // by its overlay device number. Private sockets may never live in that storage.
    const info = await execa('docker', ['info', '--format', '{{json .}}'], dockerOptions);
    const storagePaths = dockerStoragePaths(JSON.parse(info.stdout));
    for (const storagePath of storagePaths) assertDisjoint(roots, [coordinate(storagePath, hostMounts)]);
    assertRootOverlayBackingsIsolated(roots, rootMount, hostMounts, storagePaths);

    const control = path.join(procRoot, CONTROL_DIR);
    const gateMounts = agentMounts.filter(mount => mount.mountPoint === CONTROL_DIR);
    const controlStat = fs.statSync(control);
    if (gateMounts.length !== 1 || gateMounts[0].filesystem !== 'tmpfs'
      || !controlStat.isDirectory() || controlStat.uid !== 0 || (controlStat.mode & 0o022) !== 0) {
      throw failure('missing private startup gate');
    }
    // Prove this PID and filesystem belong to the selected daemon, not a remote
    // daemon or another PID namespace. The nonce is not a credential.
    const nonce = randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(control, 'challenge'), nonce, { flag: 'wx', mode: 0o600 });
    const challengePath = CONTROL_DIR + '/challenge';
    const proof = await execa('docker', [
      'exec', '--user', '0:0', container.Id, '/bin/cat', challengePath,
    ], dockerOptions);
    if (proof.stdout !== nonce) throw failure('runner and daemon do not share an inspectable filesystem');
    fs.unlinkSync(path.join(control, 'challenge'));
    fs.writeFileSync(path.join(control, 'allow-setup'), '', { flag: 'wx', mode: 0o400 });
    const commandControl = chroot
      ? path.join(procRoot, '/host', CONTROL_DIR)
      : control;
    const deadline = Date.now() + 120_000;
    let nextStateCheck = Date.now() + 1000;
    while (!fs.existsSync(path.join(commandControl, 'probe', 'ready'))) {
      if (Date.now() >= deadline) throw failure('post-setup command gate was not reached');
      if (Date.now() >= nextStateCheck) {
        const state = await execa('docker', ['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', container.Id], dockerOptions);
        if (/^exited [1-9]\d*$/.test(state.stdout)) return 'setup-exited';
        if (!state.stdout.startsWith('running ')) throw failure('entrypoint exited before the command gate');
        nextStateCheck = Date.now() + 1000;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    // The trusted entrypoint has now finished all mount setup and dropped the
    // command's privileges. Recheck its actual namespace, not just Compose binds.
    const finalMounts = parseSocketMountInfo(fs.readFileSync(`/proc/${container.State.Pid}/mountinfo`, 'utf8'));
    assertAgentMountsIsolated(roots, finalMounts, rootMount);
    assertRootOverlayBackingsIsolated(
      roots, rootMount, parseSocketMountInfo(fs.readFileSync('/proc/self/mountinfo', 'utf8')), storagePaths,
    );
    assertDockerSocketDisjoint(config, parseSocketMountInfo(fs.readFileSync('/proc/self/mountinfo', 'utf8')), finalMounts);
    const gateTarget = commandControl === control ? CONTROL_DIR : '/host' + CONTROL_DIR;
    const finalGateMounts = finalMounts.filter(mount => mount.mountPoint === gateTarget);
    const finalControlStat = fs.statSync(commandControl);
    if (finalGateMounts.length !== 1 || finalGateMounts[0].filesystem !== 'tmpfs'
      || finalControlStat.uid !== 0 || (finalControlStat.mode & 0o022) !== 0) throw failure('missing final command gate');
    const state = await execa('docker', [
      'inspect', '--format', '{{.State.Pid}} {{.State.Running}}', container.Id,
    ], dockerOptions);
    if (state.stdout !== `${container.State.Pid} true`) throw failure('container changed during inspection');
    assertRootsUnchanged();
    fs.writeFileSync(path.join(commandControl, 'allow'), '', { flag: 'wx', mode: 0o444 });
  };
}

/** @internal Exported for adversarial mount-table regression tests. */
// ts-prune-ignore-next
export const privateSocketTestHelpers = {
  readPrivateDirectories, assertDisjoint, coordinate, inspectHostSource,
  assertAgentMountsIsolated, assertRootOverlayBackingsIsolated, dockerStoragePaths,
  ENTRYPOINT, COMMAND_GATE, CONTROL_DIR, wrapPrivateHostSocketCommand,
};
