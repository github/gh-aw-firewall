import { promises as fs } from 'fs';
import {
  assertPositiveInteger,
  assertSafeName,
} from './confinement-assertions';
import type {
  NvxCgroupLimits,
  NvxLaunchConfinementPolicy,
} from './confinement-launch-command';
import { verifyNvxCgroup } from './confinement-verify-cgroup';
import {
  verifyNvxNamespaces,
  verifyNvxProcessIdentity,
  verifyStableNvxProcessIdentity,
} from './confinement-verify-process';
import { verifyNvxThreads } from './confinement-verify-threads';

export {
  parseNamespaceLink,
  parseNumericEntries,
  parseNumericFields,
  parseNumericLines,
  parseProcessStartTime,
  parseSingleNumber,
  parseStatus,
  parseUnifiedCgroup,
} from './confinement-verify-parsers';

export interface NvxConfinementEvidence {
  readonly schemaVersion: 1;
  readonly verifiedAt: string;
  readonly process: {
    readonly pid: number;
    readonly startTimeTicks: string;
    readonly executable: string;
    readonly threadCount: number;
  };
  readonly identity: {
    readonly uid: number;
    readonly gid: number;
    readonly supplementaryGroups: readonly number[];
  };
  readonly capabilities: NvxLaunchConfinementPolicy['capabilities'];
  readonly noNewPrivs: 1;
  readonly seccompMode: 2;
  readonly namespaces: {
    readonly network: string;
    readonly mount: string;
  };
  readonly cgroup: {
    readonly path: string;
    readonly membership: string;
    readonly processIds: readonly number[];
    readonly limits: NvxCgroupLimits;
  };
}

export interface NvxConfinementVerifierDependencies {
  readFile(filePath: string, encoding: BufferEncoding): Promise<string>;
  readlink(filePath: string): Promise<string>;
  readdir(directory: string): Promise<string[]>;
  realpath(filePath: string): Promise<string>;
  stat(filePath: string): Promise<{ dev: bigint; ino: bigint }>;
}

const defaultVerifierDependencies: NvxConfinementVerifierDependencies = {
  readFile: (filePath, encoding) => fs.readFile(filePath, encoding),
  readlink: fs.readlink,
  readdir: (directory) => fs.readdir(directory),
  realpath: fs.realpath,
  stat: (filePath) => fs.stat(filePath, { bigint: true }),
};

export async function verifyNvxConfinement(options: {
  readonly openvmmPid: number;
  readonly expectedOpenvmmExecutable: string;
  readonly expectedCgroupPids: readonly number[];
  readonly identity: { readonly uid: number; readonly gid: number };
  readonly launchPolicy: NvxLaunchConfinementPolicy;
  readonly networkNamespace: string;
  readonly expectedMountNamespaceInode: string;
  readonly cgroupPath: string;
  readonly cgroupLimits: NvxCgroupLimits;
}, dependencies: NvxConfinementVerifierDependencies = defaultVerifierDependencies):
Promise<NvxConfinementEvidence> {
  assertPositiveInteger(options.openvmmPid, 'NVX OpenVMM pid');
  assertSafeName(options.networkNamespace, 'NVX network namespace');
  if (!/^\d+$/.test(options.expectedMountNamespaceInode)) {
    throw new Error('NVX mount namespace inode must be numeric');
  }
  const procDirectory = `/proc/${options.openvmmPid}`;
  // Keep the initial checks and final race rechecks in this order.
  const processIdentity = await verifyNvxProcessIdentity(
    procDirectory,
    options.expectedOpenvmmExecutable,
    dependencies,
  );
  const threads = await verifyNvxThreads(procDirectory, options, dependencies);
  const cgroup = await verifyNvxCgroup(procDirectory, options, dependencies);
  const namespaces = await verifyNvxNamespaces(procDirectory, options, dependencies);
  const verifiedThreadCount = await threads.verifyFinalThreadSet();
  await verifyStableNvxProcessIdentity(
    procDirectory,
    options.openvmmPid,
    processIdentity,
    dependencies,
  );

  return {
    schemaVersion: 1,
    verifiedAt: new Date().toISOString(),
    process: {
      pid: options.openvmmPid,
      startTimeTicks: processIdentity.startTimeTicks,
      executable: processIdentity.executable,
      threadCount: verifiedThreadCount,
    },
    identity: {
      uid: options.identity.uid,
      gid: options.identity.gid,
      supplementaryGroups: [],
    },
    capabilities: { ...options.launchPolicy.capabilities },
    noNewPrivs: 1,
    seccompMode: 2,
    namespaces,
    cgroup,
  };
}
