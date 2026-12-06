import * as fs from 'fs';
import * as path from 'path';
import { TextDecoder } from 'util';
import { logger } from '../logger';
import { resolveTokenLogSubdir } from '../artifact-token-usage';
import { resolveRunnerVisibleHostPath } from '../services/host-path-prefix';
import { openArtifactDirectory } from '../resolved-config-artifact';
import type { WrapperConfig } from '../types';

export const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
export const MAX_LINE_BYTES = 1024 * 1024;
export type Config = Pick<WrapperConfig,
  'workDir' | 'proxyLogsDir' | 'dockerHostPathPrefix' | 'tokenLogDir' | 'modelRoutingBootstrap' | 'enableApiProxy'
> & Partial<Pick<WrapperConfig, 'keepContainers'>>;
export type EvidenceBaseline = Map<string, { contents: string; dev: number; ino: number } | undefined>;

/** Read only named, bounded regular files, without following any symlink component. */
export function readEvidence(file: string, fail?: () => void, observed?: (stat: fs.Stats) => void): string | undefined {
  let directory: number | undefined;
  let fd: number | undefined;
  try {
    directory = openArtifactDirectory(path.dirname(file));
    fd = fs.openSync(`/proc/self/fd/${directory}/${path.basename(file)}`,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) { fail?.(); return undefined; }
    if (stat.size > MAX_SOURCE_BYTES) {
      logger.warn('Native session evidence source exceeds the size limit.');
      fail?.();
      return undefined;
    }
    const bytes = Buffer.alloc(Math.min(stat.size + 1, MAX_SOURCE_BYTES + 1));
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    const after = fs.fstatSync(fd);
    if (length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs ||
        after.ctimeMs !== stat.ctimeMs) {
      logger.warn('Native session evidence changed during collection.');
      fail?.();
      return undefined;
    }
    const contents = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
    observed?.(stat);
    return contents;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.debug('Could not read a native session evidence source.');
      fail?.();
    }

    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (directory !== undefined) fs.closeSync(directory);
  }
}

export function roots(config: Config): { logRoot: string; proxyRoot: string } {
  const logRoot = path.resolve(config.proxyLogsDir
    ? resolveRunnerVisibleHostPath(config.proxyLogsDir, config.dockerHostPathPrefix)
    : path.join(config.workDir, 'squid-logs'));
  return { logRoot, proxyRoot: config.proxyLogsDir
    ? path.join(logRoot, 'api-proxy-logs') : path.join(config.workDir, 'api-proxy-logs') };
}

export function snapshotEvidenceBaseline(config: Config, baseline: EvidenceBaseline, fail: () => void): void {
  const { logRoot, proxyRoot } = roots(config);
  const tokenSubdir = resolveTokenLogSubdir(config.tokenLogDir);
  const proxyDir = tokenSubdir === undefined ? proxyRoot : path.join(proxyRoot, tokenSubdir);
  const files = [
    path.join(logRoot, 'audit.jsonl'), path.join(logRoot, 'access.log'),
    path.join(logRoot, 'awf-reflect.json'), path.join(logRoot, 'awf-routing-outcome.json'),
    path.join(proxyRoot, 'models.json'), path.join(proxyRoot, 'proxy.log'),
    ...['model-routing.jsonl', 'upstream-errors.jsonl', 'token-usage.jsonl',
      'adaptive-selection.jsonl', 'token-tracker-audit.jsonl', 'proxy-events.jsonl']
      .map(name => path.join(proxyDir, name)),
    ...(config.modelRoutingBootstrap
      ? ['selection.json', 'runtime-failure.json', 'failure.json', 'complete.json']
        .map(name => path.join(config.modelRoutingBootstrap!.outputDir, name)) : []),
  ];
  for (const file of files) {
    let stat: fs.Stats | undefined;
    const value = readEvidence(file, fail, result => { stat = result; });
    if (value !== undefined && !file.endsWith('.json') && value !== '' && !value.endsWith('\n')) fail();
    baseline.set(file, value === undefined || !stat ? undefined
      : { contents: value, dev: stat.dev, ino: stat.ino });
  }
}

export function readEvidenceDelta(
  file: string, baseline: EvidenceBaseline | undefined, fail: () => void,
): string | undefined {
  let stat: fs.Stats | undefined;
  const value = readEvidence(file, fail, result => { stat = result; });
  if (value !== undefined && !file.endsWith('.json') && value !== '' && !value.endsWith('\n')) fail();
  if (!baseline?.has(file)) return value;
  const before = baseline.get(file);
  if (before === undefined) return value;
  if (value === undefined) { fail(); return undefined; }
  if (file.endsWith('.json')) return value === before.contents ? undefined : value;
  if (!stat || stat.dev !== before.dev || stat.ino !== before.ino || !value.startsWith(before.contents)) {
    fail(); return undefined;
  }
  return value.slice(before.contents.length);
}
