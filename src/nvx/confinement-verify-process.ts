import * as path from 'path';
import { assertStableProcessStartTime } from '../confinement-thread-verification';
import type {
  NvxConfinementEvidence,
  NvxConfinementVerifierDependencies,
} from './confinement-verify';
import { parseNamespaceLink, parseProcessStartTime } from './confinement-verify-parsers';

const NETWORK_NAMESPACE_ROOT = '/run/netns';

interface NvxProcessIdentity {
  readonly startTimeTicks: string;
  readonly executable: string;
  readonly executableIdentity: { readonly dev: bigint; readonly ino: bigint };
}

export async function verifyNvxProcessIdentity(
  procDirectory: string,
  expectedOpenvmmExecutable: string,
  dependencies: NvxConfinementVerifierDependencies,
): Promise<NvxProcessIdentity> {
  const expectedExecutable = await dependencies.realpath(expectedOpenvmmExecutable);
  const expectedExecutableIdentity = await dependencies.stat(expectedExecutable);
  const initialStartTime = parseProcessStartTime(
    await dependencies.readFile(path.join(procDirectory, 'stat'), 'utf8'),
  );
  const executable = await dependencies.readlink(path.join(procDirectory, 'exe'));
  const executableIdentity = await dependencies.stat(path.join(procDirectory, 'exe'));
  if (
    executableIdentity.dev !== expectedExecutableIdentity.dev ||
    executableIdentity.ino !== expectedExecutableIdentity.ino
  ) {
    throw new Error(
      `NVX confinement found OpenVMM executable ${JSON.stringify(executable)} ` +
      `with device/inode ${executableIdentity.dev}:${executableIdentity.ino}, expected ` +
      `${JSON.stringify(expectedExecutable)} with device/inode ` +
      `${expectedExecutableIdentity.dev}:${expectedExecutableIdentity.ino}`,
    );
  }
  return { startTimeTicks: initialStartTime, executable, executableIdentity };
}

export async function verifyNvxNamespaces(
  procDirectory: string,
  options: {
    readonly networkNamespace: string;
    readonly expectedMountNamespaceInode: string;
  },
  dependencies: NvxConfinementVerifierDependencies,
): Promise<NvxConfinementEvidence['namespaces']> {
  const networkLink = await dependencies.readlink(path.join(procDirectory, 'ns', 'net'));
  const networkInode = parseNamespaceLink(networkLink, 'network');
  const expectedNetworkInode = (
    await dependencies.stat(path.join(NETWORK_NAMESPACE_ROOT, options.networkNamespace))
  ).ino.toString();
  if (networkInode !== expectedNetworkInode) {
    throw new Error('NVX OpenVMM is not in the expected network namespace');
  }
  const mountLink = await dependencies.readlink(path.join(procDirectory, 'ns', 'mnt'));
  if (parseNamespaceLink(mountLink, 'mount') !== options.expectedMountNamespaceInode) {
    throw new Error('NVX OpenVMM is not in the expected filesystem jail namespace');
  }
  return { network: networkLink, mount: mountLink };
}

export async function verifyStableNvxProcessIdentity(
  procDirectory: string,
  openvmmPid: number,
  initialIdentity: NvxProcessIdentity,
  dependencies: NvxConfinementVerifierDependencies,
): Promise<void> {
  const { startTimeTicks: initialStartTime, executable, executableIdentity } = initialIdentity;
  const finalStartTime = parseProcessStartTime(
    await dependencies.readFile(path.join(procDirectory, 'stat'), 'utf8'),
  );
  assertStableProcessStartTime(initialStartTime, finalStartTime, (raced) => new Error(
    `NVX confinement detected a process identity race: OpenVMM pid ${openvmmPid} ` +
    `start time changed from ${initialStartTime} to ${raced}`,
  ));
  const finalExecutable = await dependencies.readlink(path.join(procDirectory, 'exe'));
  const finalExecutableIdentity = await dependencies.stat(path.join(procDirectory, 'exe'));
  if (
    finalExecutable !== executable ||
    finalExecutableIdentity.dev !== executableIdentity.dev ||
    finalExecutableIdentity.ino !== executableIdentity.ino
  ) {
    throw new Error(
      `NVX confinement detected a process identity race: OpenVMM executable changed from ` +
      `${JSON.stringify(executable)} (${executableIdentity.dev}:${executableIdentity.ino}) to ` +
      `${JSON.stringify(finalExecutable)} ` +
      `(${finalExecutableIdentity.dev}:${finalExecutableIdentity.ino})`,
    );
  }
}
