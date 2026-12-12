import * as path from 'path';
import type { NvxLiveMount } from './live-mount-policy';
import type { NvxOneShotExecutionRequest } from './one-shot-adapter';
import {
  NVX_DEFAULT_WORKLOAD_ID,
  NVX_ONE_SHOT_CPU_PROFILE,
  assertSafeDiskPath,
  validateNvxExecutionRequest,
} from './one-shot-validation';

export function buildNvxOneShotArguments(
  request: NvxOneShotExecutionRequest,
  outcomePath?: string,
): readonly string[] {
  validateNvxExecutionRequest(request);
  const { layers, scratch } = request.filesystem;
  if (layers.length !== 1 || layers[0].role !== 'distro') {
    throw new Error('NVX launch requires exactly one distro layer');
  }
  for (const file of [request.nvxRoot, layers[0].path, scratch.path, outcomePath]) {
    if (file === undefined) continue;
    if (!path.isAbsolute(file)) throw new Error(`NVX launch path must be absolute: ${file}`);
    assertSafeDiskPath(file);
  }
  const uid = request.workloadUid ?? NVX_DEFAULT_WORKLOAD_ID;
  const gid = request.workloadGid ?? NVX_DEFAULT_WORKLOAD_ID;
  const args = [
    '--root', request.nvxRoot,
    'sandbox',
    'run',
    '--layer', `distro,${layers[0].path},${layers[0].uuid}`,
  ];
  appendMountArguments(args, request.mounts ?? []);
  args.push(
    '--scratch', scratch.path,
    '--entrypoint', request.entrypoint,
  );
  for (const argument of request.args ?? []) args.push(`--arg=${argument}`);
  args.push(
    '--hostname', request.hostname ?? 'awf-nvx',
    '--workload-user', `${uid}:${gid}`,
  );
  if (request.memoryMaxBytes !== undefined) {
    args.push('--memory-max', String(request.memoryMaxBytes));
  }
  if (request.pidsMax !== undefined) args.push('--pids-max', String(request.pidsMax));
  args.push(
    '--memory-mib', String(request.memoryMib ?? 512),
    '--hypervisor', 'kvm',
    '--cpu-profile', request.cpuProfile ?? NVX_ONE_SHOT_CPU_PROFILE,
    // NVX's default 60s control timeout also caps workload duration. Leave
    // termination to the host watchdog, whose maximum interval is one day.
    '--timeout', String(Math.ceil((request.timeoutMs ?? 86_400_000) / 1000)),
    '--net', request.network.guestAddress,
    '--network-profile', 'portable',
    '--network-egress', 'deny',
    '--network-ingress', 'deny',
  );
  for (const rule of request.network.egressAllow ?? []) {
    args.push('--network-egress-allow', rule);
  }
  for (const rule of request.network.egressDeny ?? []) {
    args.push('--network-egress-deny', rule);
  }
  const forwards = request.network.hostLoopbackForwards ?? [];
  args.push('--host-loopback', forwards.length > 0 ? 'allow' : 'deny');
  if (request.network.proxyAddress !== undefined) {
    args.push('--network-proxy', request.network.proxyAddress);
  }
  for (const forward of forwards) args.push('--host-loopback-forward', forward);
  if (outcomePath !== undefined) args.push('--outcome-report', outcomePath);
  return args;
}

export function appendMountArguments(
  args: string[],
  mounts: readonly NvxLiveMount[],
): void {
  for (const mount of mounts) {
    args.push('--mount', `${mount.guestTarget},${mount.hostPath},${mount.mode}`);
    for (const denied of mount.deniedPaths) args.push('--mount-deny', denied);
    for (const allowed of mount.allowedPaths) args.push('--mount-allow', allowed);
    for (const writable of mount.writablePaths) args.push('--mount-write', writable);
  }
  if (mounts.length > 0) args.push('--mount-owner', 'caller');
}

export function buildNvxHostEnvironment(runDirectory: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TMPDIR: runDirectory,
    NVX_AUTO_DOWNLOAD: '0',
  };
  return environment;
}
