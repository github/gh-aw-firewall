import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AwfFileConfig } from '../config-file';
import { runtimeUsesComposeAgent } from '../container-runtime';
import { parseVolumeMounts } from '../parsers/volume-parsers';
import { parseOperatorId } from '../sudo-identity';

type ActionsDefaults = NonNullable<NonNullable<AwfFileConfig['runner']>['actions']>;

function directory(name: string, value: string | undefined): string {
  if (value && value.trim() === value && path.isAbsolute(value) && !/[:$\p{Cc}]/u.test(value)) {
    const dir = value.replace(/\/+$/, '');
    if (dir && path.resolve(dir) === dir && fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
        fs.realpathSync(dir) === dir) {
      return dir;
    }
  }
  throw new Error(`${name} must name an existing, absolute, non-root directory without symlinks`);
}

function applyIdentity(options: Record<string, unknown>): void {
  if (options.chrootIdentityUser !== undefined && options.chrootIdentityUid !== undefined &&
      options.chrootIdentityGid !== undefined) return;

  const caller = os.userInfo();
  const sudo = caller.uid === 0;
  const user = sudo ? process.env.SUDO_USER : caller.username;
  const uid = parseOperatorId(sudo ? process.env.SUDO_UID : String(caller.uid));
  const gid = parseOperatorId(sudo ? process.env.SUDO_GID : String(caller.gid));
  if (!user || !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(user) || user === 'root' || !uid || !gid) {
    throw new Error('runner.actions.arcDindChroot requires a non-root invoking user, UID and GID');
  }
  options.chrootIdentityUser ??= user;
  options.chrootIdentityUid ??= String(uid);
  options.chrootIdentityGid ??= String(gid);
}

export function applyActionsDefaults(options: Record<string, unknown>, actions: ActionsDefaults): void {
  if (!runtimeUsesComposeAgent(options.containerRuntime as string | undefined)) {
    throw new Error('runner.actions requires a Compose agent');
  }
  if (actions.workspaceAsWorkdir) options.containerWorkdir ??= directory('GITHUB_WORKSPACE', process.env.GITHUB_WORKSPACE);
  if (actions.requireToolCache) {
    options.runnerToolCachePath = directory('RUNNER_TOOL_CACHE',
      (options.runnerToolCachePath as string | undefined) ?? process.env.RUNNER_TOOL_CACHE);
  }
  if (!actions.runtimeDirectory) return;

  const temp = directory('RUNNER_TEMP', process.env.RUNNER_TEMP);
  const runtime = directory('runner.actions.runtimeDirectory', path.join(temp, actions.runtimeDirectory));
  const mounts = (options.mount as string[] | undefined) ?? [];
  const parsed = parseVolumeMounts(mounts);
  if (!parsed.success) throw new Error(parsed.reason);
  const explicit = parsed.mounts.some(spec => {
    const target = path.resolve(spec.split(':')[1]);
    return target === runtime || target === `/host${runtime}`;
  });
  if (!explicit) options.mount = [...mounts, `${runtime}:/host${runtime}:ro`];

  if (actions.arcDindChroot && options.runnerTopology === 'arc-dind') {
    options.chrootBinariesSourcePath ??= runtime;
    if (options.chrootIdentityHome === undefined) {
      const home = path.join(runtime, 'home');
      const entry = fs.lstatSync(home, { throwIfNoEntry: false });
      if (entry && !entry.isDirectory()) throw new Error('Actions runtime home must be a directory, not a file or symlink');
      options.chrootIdentityHome = home;
    }
    applyIdentity(options);
  }
}
