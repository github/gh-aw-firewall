import {
  closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync,
} from 'fs';
import { join, resolve } from 'path';
import { logger } from '../logger';
import { openArtifactDirectory, resolveArtifactOwner } from '../resolved-config-artifact';
import type { WrapperConfig } from '../types';

export const HOST_EXECUTOR_AUDIT_FILENAME = 'enclave-host-executor.jsonl';

function auditBytesNotYetExported(source: Buffer, destination: Buffer): Buffer {
  const destinationCounts = new Map<string, number>();
  for (const line of destination.toString('utf8').split('\n')) {
    if (line) destinationCounts.set(line, (destinationCounts.get(line) ?? 0) + 1);
  }
  const missing: string[] = [];
  for (const line of source.toString('utf8').split('\n')) {
    if (!line) continue;
    const count = destinationCounts.get(line) ?? 0;
    if (count > 0) destinationCounts.set(line, count - 1);
    else missing.push(line);
  }
  return missing.length ? Buffer.from(`${missing.join('\n')}\n`, 'utf8') : Buffer.alloc(0);
}

export function preserveHostExecutorAudit(config: WrapperConfig, hostExecutorAuditLogPath: string): void {
  let sourceFd: number | undefined;
  let outputDirectoryFd: number | undefined;
  let outputFd: number | undefined;
  try {
    sourceFd = openSync(hostExecutorAuditLogPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const sourceStat = fstatSync(sourceFd);
    const owner = resolveArtifactOwner();
    if (!sourceStat.isFile() || sourceStat.nlink !== 1 || (sourceStat.mode & 0o777) !== 0o600
      || (sourceStat.uid !== process.getuid?.() && sourceStat.uid !== owner.uid)
      || sourceStat.size > 32 * 1024 * 1024) {
      throw new Error('Unsafe browser host audit source');
    }
    const auditBytes = readFileSync(sourceFd);
    const targetDirectory = resolve(config.auditDir || join(config.workDir, 'audit'));
    mkdirSync(targetDirectory, { mode: 0o700, recursive: true });
    if (resolve(targetDirectory, HOST_EXECUTOR_AUDIT_FILENAME) === resolve(hostExecutorAuditLogPath)) return;
    outputDirectoryFd = openArtifactDirectory(targetDirectory);
    outputFd = openSync(`/proc/self/fd/${outputDirectoryFd}/${HOST_EXECUTOR_AUDIT_FILENAME}`,
      constants.O_RDWR | constants.O_APPEND | constants.O_CREAT
        | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    const outputStat = fstatSync(outputFd);
    if (!outputStat.isFile() || outputStat.nlink !== 1 || (outputStat.mode & 0o777) !== 0o600
      || (outputStat.uid !== process.getuid?.() && outputStat.uid !== owner.uid)
      || outputStat.size > 32 * 1024 * 1024) {
      throw new Error('Unsafe browser host audit destination');
    }
    const newBytes = auditBytesNotYetExported(auditBytes, readFileSync(outputFd));
    if (outputStat.size + newBytes.byteLength > 32 * 1024 * 1024) {
      throw new Error('Browser host audit artifact exceeds the size limit');
    }
    fchmodSync(outputFd, 0o600);
    fchownSync(outputFd, owner.uid, owner.gid);
    if (newBytes.byteLength > 0) writeFileSync(outputFd, newBytes);
    fsyncSync(outputFd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.error('Failed to preserve browser host audit artifact', error);
    }
  } finally {
    if (outputFd !== undefined) closeSync(outputFd);
    if (outputDirectoryFd !== undefined) closeSync(outputDirectoryFd);
    if (sourceFd !== undefined) closeSync(sourceFd);
  }
}
