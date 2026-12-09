import {
  assertAbsolutePath,
  assertPositiveInteger,
  assertSafeName,
} from './confinement-assertions';
import { buildNvxJailArguments } from './confinement-jail-args';
import { validateNvxConfinementPaths } from './confinement-path-policy';

type NvxCapabilitySet = '00000000000000c0' | '0000000000000000';

export interface NvxLaunchConfinementPolicy {
  readonly supplementaryGroups: readonly number[];
  readonly capabilities: {
    readonly inheritable: NvxCapabilitySet;
    readonly permitted: NvxCapabilitySet;
    readonly effective: NvxCapabilitySet;
    readonly bounding: NvxCapabilitySet;
    readonly ambient: NvxCapabilitySet;
  };
  readonly noNewPrivs: 1;
  readonly seccompMode: 2;
}

export interface NvxLaunchCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly confinementPolicy: NvxLaunchConfinementPolicy;
  readonly allowCallerMount: boolean;
}

export interface NvxCgroupLimits {
  readonly memoryMax: string;
  readonly cpuMax: string;
  readonly pidsMax: string;
}

export function buildNvxConstrainedLaunchCommand(options: {
  readonly tools: {
    readonly ip: string;
    readonly bwrap: string;
    readonly setpriv: string;
  };
  readonly namespaceName: string;
  readonly identity: { readonly uid: number; readonly gid: number };
  readonly nvxRoot: string;
  readonly runDirectory: string;
  readonly systemReadOnlyPaths: readonly string[];
  readonly shareRoots?: readonly {
    readonly source: string;
    readonly jailPath: string;
    readonly mode: 'ro' | 'rw';
  }[];
  readonly openvmmArguments: readonly string[];
}): NvxLaunchCommand {
  assertSafeName(options.namespaceName, 'NVX network namespace');
  assertPositiveInteger(options.identity.uid, 'NVX VMM uid');
  assertPositiveInteger(options.identity.gid, 'NVX VMM gid');
  for (const [name, value] of Object.entries(options.tools)) {
    assertAbsolutePath(value, `NVX ${name} tool`);
  }
  for (const argument of options.openvmmArguments) {
    if (argument.includes('\0')) throw new Error('NVX launch arguments must not contain NUL bytes');
  }
  const paths = validateNvxConfinementPaths(options);
  const jail = buildNvxJailArguments({
    paths,
    identity: options.identity,
    setpriv: options.tools.setpriv,
    openvmmArguments: options.openvmmArguments,
  });

  return {
    command: options.tools.ip,
    args: [
      'netns', 'exec', options.namespaceName,
      options.tools.bwrap,
      ...jail.jailArguments,
    ],
    allowCallerMount: jail.allowCallerMount,
    confinementPolicy: jail.confinementPolicy,
  };
}

export function computeNvxCgroupLimits(options: {
  readonly guestMemoryMib: number;
  readonly vcpuCount: number;
  readonly hostPidsMax: number;
}): NvxCgroupLimits {
  assertPositiveInteger(options.guestMemoryMib, 'NVX guest memory');
  assertPositiveInteger(options.vcpuCount, 'NVX vCPU count');
  assertPositiveInteger(options.hostPidsMax, 'NVX host process limit');
  const memoryHeadroomMib = 256;
  const period = 100_000;
  return {
    memoryMax: String((options.guestMemoryMib + memoryHeadroomMib) * 1024 * 1024),
    cpuMax: `${(options.vcpuCount + 1) * period} ${period}`,
    pidsMax: String(options.hostPidsMax),
  };
}
