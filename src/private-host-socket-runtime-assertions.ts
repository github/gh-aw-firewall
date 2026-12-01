import * as fs from 'fs';
import * as path from 'path';
import type { WrapperConfig } from './types';
import { getLocalDockerEnv } from './docker-host';
import { normalizeDockerHostPathPrefix } from './services/host-path-prefix';
import {
  ancestorIdentities, contains, coordinate, decodeMountPath, failure, inspectHostSource,
  INSPECTABLE_FILESYSTEMS, overlaps, PRIVATE_FILESYSTEMS,
} from './private-host-socket-mount-info';
import type { MountIdentity, PrivateDirectory } from './private-host-socket-mount-info';
import { BOOTSTRAP_TARGETS } from './private-host-socket-gate-scripts';

export function assertDisjoint(roots: PrivateDirectory[], mounts: MountIdentity[]): void {
  for (const mount of mounts) {
    if (roots.some(root => root.identity.device === mount.device && overlaps(root.identity.root, mount.root))) {
      throw failure(`agent-visible mount "${mount.mountPoint}" overlaps a private directory`);
    }
  }
}

export function assertAgentMountsIsolated(roots: PrivateDirectory[], mounts: MountIdentity[], rootMount: MountIdentity): void {
  const currentRoots = mounts.filter(mount => mount.mountPoint === '/');
  if (currentRoots.length !== 1 || JSON.stringify(currentRoots[0]) !== JSON.stringify(rootMount)) {
    throw failure('container root mount changed during setup');
  }
  if (mounts.some(mount =>
    mount.propagation.length !== 0
    || (!INSPECTABLE_FILESYSTEMS.has(mount.filesystem)
      && !(mount.filesystem === 'overlay' && rootMount.filesystem === 'overlay' && mount.device === rootMount.device))
  )) throw failure('unsupported or propagating post-setup agent mounts');
  assertDisjoint(roots, mounts);
}

export function assertRootOverlayBackingsIsolated(
  roots: PrivateDirectory[], rootMount: MountIdentity, hostMounts: MountIdentity[], storagePaths: string[],
): void {
  if (rootMount.filesystem !== 'overlay') return;
  const storage = storagePaths.map(storagePath => coordinate(storagePath, hostMounts));
  const backings = rootMount.superOptions.flatMap(option => {
    if (option.startsWith('lowerdir=')) return option.slice('lowerdir='.length).split(':');
    if (option.startsWith('upperdir=') || option.startsWith('workdir=')) return [option.slice(option.indexOf('=') + 1)];
    return [];
  });
  if (!rootMount.superOptions.some(option => option.startsWith('lowerdir=')) || backings.length === 0) {
    throw failure('uninspectable container overlay backing paths');
  }
  for (const backing of backings) {
    const resolved = fs.realpathSync.native(decodeMountPath(backing));
    if (!path.isAbsolute(resolved) || !fs.statSync(resolved).isDirectory()) throw failure('invalid overlay backing path');
    const identity = coordinate(resolved, hostMounts);
    if (!storage.some(candidate => identity.device === candidate.device && contains(candidate.root, identity.root))) {
      throw failure('overlay backing outside verified Docker storage');
    }
    assertDisjoint(roots, inspectHostSource(resolved, hostMounts));
  }
}

export function dockerStoragePaths(info: { DockerRootDir?: unknown; Driver?: unknown; DriverStatus?: unknown } | null): string[] {
  if (!info || typeof info.DockerRootDir !== 'string' || !path.isAbsolute(info.DockerRootDir)) {
    throw failure('uninspectable Docker storage');
  }
  const paths = [info.DockerRootDir];
  if (info.Driver === 'overlayfs' && Array.isArray(info.DriverStatus)
    && info.DriverStatus.some(entry => Array.isArray(entry)
      && entry[0] === 'driver-type' && entry[1] === 'io.containerd.snapshotter.v1')) {
    paths.push('/var/lib/containerd');
  }
  return paths;
}

export function assertDockerSocketDisjoint(config: WrapperConfig, hostMounts: MountIdentity[], agentMounts: MountIdentity[]): void {
  for (const socket of new Set([privateSocketDockerHost(config)!.slice('unix://'.length), '/run/docker.sock', '/var/run/docker.sock'])) {
    if (!fs.existsSync(socket)) continue;
    if (fs.statSync(socket).nlink !== 1) throw failure('hard-linked Docker control socket');
    const identity = coordinate(socket, hostMounts);
    if (agentMounts.some(mount => mount.device === identity.device && overlaps(mount.root, identity.root))) {
      throw failure('an agent mount exposes the Docker control socket');
    }
  }
}

function assertSocketLinks(directory: string): void {
  for (const name of fs.readdirSync(directory)) {
    const entry = path.join(directory, name);
    const stat = fs.lstatSync(entry);
    if (stat.isSymbolicLink() || (stat.isSocket() && stat.nlink !== 1)) {
      throw failure('private directories must not contain symlinks or hard-linked sockets');
    }
    if (stat.isDirectory()) assertSocketLinks(entry);
  }
}

export function readPrivateDirectories(config: WrapperConfig, mounts: MountIdentity[]): PrivateDirectory[] {
  return (config.privateHostSocketDirs ?? []).map(original => {
    if (typeof original !== 'string' || !path.isAbsolute(original)) throw failure('directories must be absolute');
    if (original.split('/').some(component => component === '.' || component === '..')) {
      throw failure('path traversal components are unsupported');
    }
    const resolved = fs.realpathSync.native(original);
    if (!fs.statSync(resolved).isDirectory()) throw failure('a declared directory does not exist');
    const identity = coordinate(resolved, mounts);
    if (!PRIVATE_FILESYSTEMS.has(identity.filesystem)) throw failure('unsupported private-directory filesystem');
    if (mounts.some(mount => mount.mountPoint !== resolved && contains(resolved, mount.mountPoint))) {
      throw failure('private directories must not contain descendant mounts');
    }
    assertSocketLinks(resolved);
    return { original, resolved, identity, ancestors: ancestorIdentities(resolved) };
  });
}

export function privateSocketDockerHost(config: WrapperConfig): string | undefined {
  if (!config.privateHostSocketDirs?.length) return undefined;
  const dockerEnv = getLocalDockerEnv();
  const host = config.awfDockerHost ?? dockerEnv.DOCKER_HOST ?? 'unix:///var/run/docker.sock';
  if (dockerEnv.DOCKER_CONTEXT || !/^unix:\/\/\/[^/\s][^\s]*$/.test(host)) {
    throw failure('requires an explicit local Linux Docker/runc Unix endpoint without DOCKER_CONTEXT');
  }
  // Explicit DOCKER_HOST takes precedence over a persisted currentContext.
  return host;
}

export function assertPrivateHostSocketRuntime(config: WrapperConfig): void {
  if (!config.privateHostSocketDirs?.length) return;
  privateSocketDockerHost(config);
  if (
    process.platform !== 'linux'
    || process.getuid?.() !== 0
    || (config.containerRuntime !== undefined && config.containerRuntime !== 'runc')
    || config.enableDind || config.runnerTopology === 'arc-dind' || config.legacySecurity
    || config.chrootBinariesSourcePath
    || (config.dockerHostPathPrefix && normalizeDockerHostPathPrefix(config.dockerHostPathPrefix) !== '/')
  ) {
    throw failure('requires privileged host inspection with local Linux Docker/runc without DinD, host-path translation, or legacy security');
  }
  if (config.enableHostAccess) throw failure('host access could expose Docker control endpoints');
  for (const volume of config.volumeMounts ?? []) {
    const [source, target] = volume.split(':');
    if (!source || source.split('/').some(component => component === '.' || component === '..')) {
      throw failure('path traversal components are unsupported');
    }
    if (!target || !path.isAbsolute(target) || target.split('/').some(component => component === '.' || component === '..')) {
      throw failure('unsupported custom mount target');
    }
    const guestTarget = target === '/host' ? '/' : target.startsWith('/host/') ? target.slice('/host'.length) : target;
    if (BOOTSTRAP_TARGETS.some(protectedTarget => overlaps(protectedTarget, guestTarget))) {
      throw failure('custom mounts may not replace trusted bootstrap paths');
    }
  }
}

export function assertNestedTargetHasNoSymlink(source: string, parent: string, target: string): void {
  let current = source;
  for (const component of path.relative(parent, target).split(path.sep)) {
    current = path.join(current, component);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw failure(`symlink in composed mount target "${target}"`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}
