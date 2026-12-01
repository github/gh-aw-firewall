import {
  BOOTSTRAP_ENV, BOOTSTRAP_PATH, COMMAND_GATE, ENTRYPOINT,
} from './private-host-socket-gate';
import { failure } from './private-host-socket-mounts';

interface AgentContainerInspection {
  Id: string;
  State: { Running: boolean; Pid: number };
  Config: { Entrypoint: string[]; Cmd: string[]; Env: string[] };
  Mounts: Array<{ Type: string; Source?: string; Driver?: string }>;
}

export function assertAgentContainerInspection(inspected: unknown): asserts inspected is [AgentContainerInspection] {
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
}
