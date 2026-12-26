import { constants } from 'fs';
import type { FileHandle } from 'fs/promises';
import { createHash } from 'crypto';
import type { NvxLaunchExecutorDependencies } from './launch-executor';
import type { NvxOneShotExecutionRequest } from './one-shot-adapter';

export async function closeImages(images: readonly FileHandle[]): Promise<void> {
  const results = await Promise.allSettled(images.map((image) => image.close()));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
}

export async function openCheckedImages(
  request: NvxOneShotExecutionRequest,
  dependencies: Pick<NvxLaunchExecutorDependencies, 'open'>,
): Promise<readonly [FileHandle, FileHandle]> {
  const images: FileHandle[] = [];
  try {
    const layers = request.filesystem.layers;
    if (layers.length !== 1 || layers[0].role !== 'distro') {
      throw new Error('NVX checked image handoff requires exactly one distro layer');
    }
    const distro = await dependencies.open(
      layers[0].path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    images.push(distro);
    const distroStat = await distro.stat();
    if (!distroStat.isFile() || (distroStat.mode & 0o7777) !== 0o400 ||
      !Number.isSafeInteger(distroStat.size) || distroStat.size < 1) {
      throw new Error('NVX checked distro image must be a nonempty regular file with mode 0400');
    }
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let position = 0;
    while (position < distroStat.size) {
      const { bytesRead } = await distro.read(
        buffer, 0, Math.min(buffer.length, distroStat.size - position), position,
      );
      if (!bytesRead) throw new Error('NVX distro image size changed during descriptor verification');
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    const afterHash = await distro.stat();
    if (afterHash.size !== distroStat.size || afterHash.mode !== distroStat.mode ||
      afterHash.mtimeMs !== distroStat.mtimeMs || afterHash.ctimeMs !== distroStat.ctimeMs ||
      hash.digest('hex') !== layers[0].sha256) {
      throw new Error('NVX distro image digest changed after preparation');
    }
    const scratch = await dependencies.open(
      request.filesystem.scratch.path,
      constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    images.push(scratch);
    const scratchStat = await scratch.stat();
    if (!scratchStat.isFile() || (scratchStat.mode & 0o7777) !== 0o600 ||
      !Number.isSafeInteger(scratchStat.size) || scratchStat.size < 1 ||
      scratchStat.size !== request.filesystem.scratch.sizeBytes) {
      throw new Error('NVX checked scratch image must be a regular file with mode 0600 and the prepared size');
    }
    return [distro, scratch];
  } catch (error) {
    await closeImages(images);
    throw error;
  }
}
