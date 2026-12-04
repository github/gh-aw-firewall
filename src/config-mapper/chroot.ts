import type { AwfFileConfig } from '../config-file';
import { toStringIfDefined } from './helpers';

export function mapChrootConfig(config: AwfFileConfig['chroot']): Record<string, unknown> {
  return {
    chrootBinariesSourcePath: config?.binariesSourcePath,
    chrootIdentityHome: config?.identity?.home,
    chrootIdentityUser: config?.identity?.user,
    chrootIdentityUid: toStringIfDefined(config?.identity?.uid),
    chrootIdentityGid: toStringIfDefined(config?.identity?.gid),
  };
}
