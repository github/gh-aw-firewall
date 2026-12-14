import * as path from 'path';
import type { CleanupRecord, MountIdentity } from './cleanup-identity';

export function validateMountRecords(record: CleanupRecord): void {
  for (const mount of record.mounts) {
    if (
      !Number.isSafeInteger(mount.mountId) ||
      mount.mountId <= 0 ||
      !mount.device ||
      !path.isAbsolute(mount.mountPoint) ||
      (
        mount.mountPoint !== record.paths.virtiofsdShareDirectory &&
        !mount.mountPoint.startsWith(`${record.paths.virtiofsdShareDirectory}${path.sep}`)
      ) ||
      !mount.filesystemType ||
      !mount.source
    ) throw new Error('cleanup mount identity is malformed');
  }
}

export function sameMountIdentity(left: MountIdentity, right: MountIdentity): boolean {
  return left.mountId === right.mountId &&
    left.device === right.device &&
    left.root === right.root &&
    left.mountPoint === right.mountPoint &&
    left.filesystemType === right.filesystemType &&
    left.source === right.source;
}

export function parseMountInfoLine(line: string): MountIdentity {
  const fields = line.split(' ');
  const separator = fields.indexOf('-');
  const mountId = Number(fields[0]);
  if (
    separator < 6 ||
    !Number.isSafeInteger(mountId) ||
    !fields[2] ||
    !fields[3] ||
    !fields[4] ||
    !fields[separator + 1] ||
    !fields[separator + 2]
  ) throw new Error('Malformed /proc/self/mountinfo entry');
  return {
    mountId,
    device: fields[2],
    root: decodeMountInfoPath(fields[3]),
    mountPoint: decodeMountInfoPath(fields[4]),
    filesystemType: fields[separator + 1],
    source: decodeMountInfoPath(fields[separator + 2]),
  };
}

export function decodeMountInfoPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)));
}
