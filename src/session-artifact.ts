import * as fs from 'fs';
import * as path from 'path';
import { TextDecoder } from 'util';
import { randomUUID } from 'crypto';
import { logger } from './logger';
import { parseLogLine } from './logs/log-parser';
import { resolveTokenLogSubdir } from './artifact-token-usage';
import { resolveRunnerVisibleHostPath } from './services/host-path-prefix';
import { openArtifactDirectory, resolveArtifactOwner } from './resolved-config-artifact';
import { normalizeSessionEvidence, type SessionEvent } from './session-events';
import { preservedArtifactDirectory } from './log-paths';
import type { WrapperConfig } from './types';

export const SESSION_ARTIFACT_NAME = 'awf-session.jsonl';
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
type Config = Pick<WrapperConfig,
  'workDir' | 'proxyLogsDir' | 'dockerHostPathPrefix' | 'tokenLogDir' | 'modelRoutingBootstrap' | 'enableApiProxy'
> & Partial<Pick<WrapperConfig, 'keepContainers'>>;
interface Collection {
  id: string;
  baseline: Map<string, { contents: string; dev: number; ino: number } | undefined>;
  lock: string;
  lockFd?: number;
  lockDirectory?: number;
  artifact?: { dev: number; ino: number; name: string };
  unsafe: boolean;
}
const collections = new WeakMap<object, Collection>();
type EvidenceKind = Parameters<typeof normalizeSessionEvidence>[0];
type NativeEvent = SessionEvent & {
  provenance: { component: string; phase: string; path: string; index: number };
};

/** Read only named, bounded regular files, without following any symlink component. */
function readEvidence(file: string, fail?: () => void, observed?: (stat: fs.Stats) => void): string | undefined {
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

function roots(config: Config): { logRoot: string; proxyRoot: string } {
  const logRoot = path.resolve(config.proxyLogsDir
    ? resolveRunnerVisibleHostPath(config.proxyLogsDir, config.dockerHostPathPrefix)
    : path.join(config.workDir, 'squid-logs'));
  return { logRoot, proxyRoot: config.proxyLogsDir
    ? path.join(logRoot, 'api-proxy-logs') : path.join(config.workDir, 'api-proxy-logs') };
}

/** Snapshot append-only input before any sidecar starts; a shared directory has one collector. */
export function beginSessionArtifact(config: Config): boolean {
  const existing = collections.get(config);
  if (existing) return existing.lockFd !== undefined;
  const { logRoot, proxyRoot } = roots(config);
  const state: Collection = { id: randomUUID(), baseline: new Map(), lock: '', unsafe: true };
  collections.set(config, state);
  let unsafe = !clearSessionArtifactDiscovery();
  try {
    const dir = openArtifactDirectory(logRoot);
    try {
      state.lock = `/proc/self/fd/${dir}/.awf-session-collection.lock`;
      state.lockFd = fs.openSync(state.lock, 'wx+', 0o600);
      fs.writeFileSync(state.lockFd, state.id);
      state.lockDirectory = dir;
    } finally {
      if (state.lockDirectory === undefined) fs.closeSync(dir);
    }
  } catch {
    try {
      const dir = openArtifactDirectory(logRoot);
      try {
        const fd = fs.openSync(`/proc/self/fd/${dir}/.awf-session-collection.lock`,
          fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          const stat = fs.fstatSync(fd);
          if (stat.isFile() && stat.nlink === 1) {
            const contents = Buffer.alloc(37);
            const length = fs.readSync(fd, contents, 0, contents.length, 0);
            if (length === 36 &&
                /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(contents.subarray(0, length).toString())) {
              fs.writeFileSync(fd, '\nconflict');
            }
          }
        } finally { fs.closeSync(fd); }
      } finally { fs.closeSync(dir); }
    } catch { /* The other collector also checks its lock before publishing. */ }
    state.lock = '';
    return false;
  }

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
    const value = readEvidence(file, () => { unsafe = true; }, result => { stat = result; });
    if (value !== undefined && !file.endsWith('.json') && value !== '' && !value.endsWith('\n')) unsafe = true;
    state.baseline.set(file, value === undefined || !stat ? undefined
      : { contents: value, dev: stat.dev, ino: stat.ino });
  }
  state.unsafe = unsafe;
  return true;
}

export function clearSessionArtifactDiscovery(): boolean {
  delete process.env.AWF_SESSION_ARTIFACT;
  return appendGithubEnv('AWF_SESSION_ARTIFACT=\n');
}

function appendGithubEnv(record: string): boolean {
  const file = process.env.GITHUB_ENV;
  if (!file) return true;
  if (!path.isAbsolute(file) || /[\r\n]/.test(file)) return false;
  const uid = process.geteuid?.();
  if (uid === undefined) return false;
  let directory: number | undefined;
  let fd: number | undefined;
  try {
    directory = openArtifactDirectory(path.dirname(file));
    const directoryStat = fs.fstatSync(directory);
    if (directoryStat.uid !== uid && directoryStat.uid !== 0) return false;
    fd = fs.openSync(`/proc/self/fd/${directory}/${path.basename(file)}`,
      fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.uid !== uid && stat.uid !== 0)) return false;
    fs.writeFileSync(fd, record);
    return true;
  } catch { return false; }
  finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (directory !== undefined) fs.closeSync(directory);
  }
}

function json(value: string | undefined): unknown {
  try { return value === undefined ? undefined : JSON.parse(value); } catch { return undefined; }
}

/** ISO clocks retain sub-millisecond precision for ordering, not fabricated timestamps. */
function timestampKey(event: SessionEvent): bigint | undefined {
  const { timestamp } = event;
  if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
    const nanoseconds = timestamp * (event.type === 'firewall.http_access' ? 1_000_000_000 : 1_000_000);
    return Number.isFinite(nanoseconds) ? BigInt(Math.trunc(nanoseconds)) : undefined;
  }
  if (typeof timestamp !== 'string' ||
      !/T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(timestamp)) return undefined;
  const milliseconds = Date.parse(timestamp);
  if (!Number.isFinite(milliseconds)) return undefined;
  const fraction = timestamp.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/i)?.[1] ?? '';
  return BigInt(milliseconds) * 1_000_000n + BigInt(fraction.padEnd(9, '0').slice(3, 9));
}

function orderSources(sources: NativeEvent[][]): NativeEvent[] {
  const ordered = sources.flatMap((events, source) => {
    let anchor = events.map(timestampKey).find(key => key !== undefined);
    return events.map((event, index) => {
      const observed = timestampKey(event);
      if (observed !== undefined && (anchor === undefined || observed > anchor)) anchor = observed;
      return { event, anchor, source, index };
    });
  });
  ordered.sort((left, right) => {
    if (left.anchor !== right.anchor) {
      if (left.anchor === undefined) return 1;
      if (right.anchor === undefined) return -1;
      return left.anchor < right.anchor ? -1 : 1;
    }
    return left.source - right.source || left.index - right.index;
  });
  return ordered.map(item => item.event);
}

/**
 * AWF is a P-class source producer, not the conclusion collector. In particular,
 * the collector-owned session.format header is not part of this source fragment.
 */
export function writeSessionArtifact(config: Config): string | undefined {
  const { logRoot, proxyRoot } = roots(config);
  const state = collections.get(config);
  let unsafe = state?.unsafe ?? false;
  const fail = (): void => { unsafe = true; };
  const read = (file: string): string | undefined => {
    let stat: fs.Stats | undefined;
    const value = readEvidence(file, fail, result => { stat = result; });
    if (value !== undefined && !file.endsWith('.json') && value !== '' && !value.endsWith('\n')) fail();
    if (!state?.baseline.has(file)) return value;
    const before = state.baseline.get(file);
    if (before === undefined) return value;
    if (value === undefined) { fail(); return undefined; }
    if (file.endsWith('.json')) return value === before.contents ? undefined : value;
    if (!stat || stat.dev !== before.dev || stat.ino !== before.ino || !value.startsWith(before.contents)) {
      fail(); return undefined;
    }
    return value.slice(before.contents.length);
  };
  const phase = process.env.GH_AW_AWF_EXECUTION_COMPONENT || 'agent';
  const sources: NativeEvent[][] = [];
  function collect(
    contents: string | undefined, sourcePath: string, component: string,
    kind: EvidenceKind, single = false, skipTypes: readonly string[] = [],
  ): number {
    if (contents === undefined) return 0;
    const events: NativeEvent[] = [];
    for (const line of single ? [contents] : contents.split('\n')) {
      if (Buffer.byteLength(line) > (single ? MAX_SOURCE_BYTES : MAX_LINE_BYTES)) { fail(); continue; }
      if (!line.trim()) continue;
      const value = kind === 'http' && sourcePath.endsWith('access.log') ? parseLogLine(line) : json(line);
      for (const event of normalizeSessionEvidence(kind, value)) {
        if (skipTypes.includes(event.type)) continue;
        events.push({
          ...event,
          provenance: { component, phase, path: sourcePath, index: events.length },
        });
      }
    }
    sources.push(events);
    return events.length;
  }
  const audit = read(path.join(logRoot, 'audit.jsonl'));
  if (!collect(audit, 'audit.jsonl', 'squid', 'http')) {
    collect(read(path.join(logRoot, 'access.log')), 'access.log', 'squid', 'http');
  }

  function checkIncomplete(contents: string | undefined): void {
    for (const line of (contents ?? '').split('\n')) {
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) { fail(); continue; }
      const marker = json(line);
      const event = marker && typeof marker === 'object' ? (marker as Record<string, unknown>).event : undefined;
      if (event === 'proxy_events_incomplete' || event === 'token_log_error' || event === 'token_log_init_error') fail();
    }
  }

  function collectProxy(
    directory: string, prefix: string, component: string,
    consoleDirectory = directory, consolePrefix = prefix,
  ): void {
    if (readEvidence(path.join(directory, 'proxy-events.overflow'), fail) !== undefined) fail();
    const routing = read(path.join(directory, 'model-routing.jsonl'));
    const errors = read(path.join(directory, 'upstream-errors.jsonl'));
    const tokens = read(path.join(directory, 'token-usage.jsonl'));
    collect(tokens, `${prefix}/token-usage.jsonl`, component, 'usage');
    collect(routing, `${prefix}/model-routing.jsonl`, component, 'routing');
    collect(errors, `${prefix}/upstream-errors.jsonl`, component, 'proxy');
    collect(read(path.join(directory, 'adaptive-selection.jsonl')),
      `${prefix}/adaptive-selection.jsonl`, component, 'proxy');
    collect(read(path.join(directory, 'token-tracker-audit.jsonl')),
      `${prefix}/token-tracker-audit.jsonl`, component, 'proxy');
    const persistedPath = path.join(directory, 'proxy-events.jsonl');
    const persistedEvents = read(persistedPath);
    const previousEvents = state?.baseline.get(persistedPath)?.contents ?? '';
    checkIncomplete(`${previousEvents}${persistedEvents ?? ''}`);
    const consoleEvents = read(path.join(consoleDirectory, 'proxy.log'));
    checkIncomplete(consoleEvents);
    if (config.enableApiProxy && !persistedEvents) fail();
    collect(persistedEvents ?? consoleEvents,
      persistedEvents === undefined ? `${consolePrefix}/proxy.log` : `${prefix}/proxy-events.jsonl`,
      component, 'proxy', false, [
        ...(routing === undefined ? [] : ['firewall.model_routing']),
        ...(errors === undefined ? [] : ['firewall.upstream_error']),
        ...(tokens === undefined ? [] : ['firewall.token_usage']),
      ]);
  }
  const tokenSubdir = resolveTokenLogSubdir(config.tokenLogDir);
  if (tokenSubdir !== undefined) {
    collectProxy(path.join(proxyRoot, tokenSubdir),
      path.posix.join('api-proxy-logs', tokenSubdir), 'api-proxy', proxyRoot, 'api-proxy-logs');
  } else {
    if (config.enableApiProxy) fail();
    const consoleEvents = read(path.join(proxyRoot, 'proxy.log'));
    checkIncomplete(consoleEvents);
    collect(consoleEvents, 'api-proxy-logs/proxy.log', 'api-proxy', 'proxy');
  }
  const models = read(path.join(proxyRoot, 'models.json'));
  collect(models ?? read(path.join(logRoot, 'awf-reflect.json')),
    models === undefined ? 'awf-reflect.json' : 'api-proxy-logs/models.json',
    'api-proxy', 'inventory', true);
  const outcome = read(path.join(logRoot, 'awf-routing-outcome.json'));
  if (outcome !== undefined) {
    collect(outcome, 'awf-routing-outcome.json', 'awf', 'outcome', true);
  } else if (config.modelRoutingBootstrap) {
    const output = config.modelRoutingBootstrap.outputDir;
    const object = (name: string): Record<string, unknown> | undefined => {
      const value = json(read(path.join(output, name)));
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : undefined;
    };
    const selection = object('selection.json');
    const runtimeFailure = object('runtime-failure.json');
    const failure = runtimeFailure ?? object('failure.json');
    const complete = object('complete.json');
    const choice = selection?.choice as Record<string, unknown> | undefined;
    if (failure || complete) {
      collect(JSON.stringify({
        status: failure ? 'failed' : 'completed',
        wire_model: selection?.wire_model,
        selected_endpoint: selection?.endpoint,
        effort: choice?.effort,
        failure_code: failure?.code,
      }), `routing/output/${runtimeFailure ? 'runtime-failure' : failure ? 'failure' : 'complete'}.json`,
      'awf', 'outcome', true);
    }
  }
  if (state?.lockFd !== undefined) {
    try {
      const bytes = Buffer.alloc(Buffer.byteLength(state.id) + 1);
      if (fs.readSync(state.lockFd, bytes, 0, bytes.length, 0) !== bytes.length - 1 ||
          bytes.subarray(0, -1).toString() !== state.id) fail();
      const lock = fs.lstatSync(state.lock);
      const held = fs.fstatSync(state.lockFd);
      if (lock.dev !== held.dev || lock.ino !== held.ino || lock.nlink !== 1) fail();
    } catch { fail(); }
  }
  if (unsafe) {
    logger.warn('Native AWF session evidence is incomplete; use legacy logs instead.');
    releaseSessionArtifact(config);
    return undefined;
  }

  let directory: number | undefined;
  let fd: number | undefined;
  let temporary: string | undefined;
  try {
    // The parent is an existing AWF log or work directory; never create ancestors.
    if (!config.proxyLogsDir) {
      const parent = openArtifactDirectory(config.workDir);
      try {
        try { fs.mkdirSync(`/proc/self/fd/${parent}/squid-logs`, { mode: 0o755 }); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      } finally { fs.closeSync(parent); }
    }
    directory = openArtifactDirectory(logRoot);
    temporary = `/proc/self/fd/${directory}/.${SESSION_ARTIFACT_NAME}-${randomUUID()}`;
    fd = fs.openSync(temporary, 'wx', 0o600);
    const owner = resolveArtifactOwner();
    for (const event of orderSources(sources)) {
      fs.writeFileSync(fd, `${JSON.stringify(event)}\n`);
    }
    fs.fsyncSync(fd);
    fs.fchownSync(fd, owner.uid, owner.gid);
    fs.fchmodSync(fd, 0o644);
    // link is atomic and refuses an existing destination, including a symlink.
    const name = state ? `awf-session-${state.id}.jsonl` : SESSION_ARTIFACT_NAME;
    fs.linkSync(temporary, `/proc/self/fd/${directory}/${name}`);
    const stat = fs.fstatSync(fd);
    if (state) state.artifact = { name, dev: stat.dev, ino: stat.ino };
    return path.join(logRoot, name);
  } catch {
    logger.warn('Could not publish the native AWF session artifact.');
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (temporary !== undefined) {
      try { fs.unlinkSync(temporary); } catch { /* Best-effort temporary-file cleanup. */ }
    }
    if (directory !== undefined) fs.closeSync(directory);
    releaseSessionArtifact(config);
  }
}

export function publishSessionArtifactPath(config: Config): void {
  const artifact = collections.get(config)?.artifact;
  if (!artifact) return;
  const { logRoot } = roots(config);
  const directoryPath = config.proxyLogsDir || config.keepContainers
    ? logRoot : preservedArtifactDirectory(config.workDir, 'squid-logs');
  const published = path.join(directoryPath, artifact.name);
  let directory: number | undefined;
  let fd: number | undefined;
  try {
    if (/[\r\n]/.test(published)) throw new Error('Invalid artifact path');
    directory = openArtifactDirectory(directoryPath);
    fd = fs.openSync(`/proc/self/fd/${directory}/${artifact.name}`,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== artifact.dev || stat.ino !== artifact.ino) {
      throw new Error('Preserved artifact unavailable');
    }
    if (!appendGithubEnv(`AWF_SESSION_ARTIFACT=${published}\n`)) throw new Error('Discovery unavailable');
    logger.info(`Native AWF session artifact: ${published}`);
  } catch {
    logger.warn('Could not publish native AWF session artifact discovery; use legacy logs instead.');
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* Best effort during teardown. */ }
    if (directory !== undefined) try { fs.closeSync(directory); } catch { /* Best effort during teardown. */ }
  }
}

export function releaseSessionArtifact(config: Config): void {
  const state = collections.get(config);
  if (state?.lock) {
    try {
      const stat = fs.lstatSync(state.lock);
      const held = state.lockFd === undefined ? undefined : fs.fstatSync(state.lockFd);
      if (held && stat.dev === held.dev && stat.ino === held.ino) fs.unlinkSync(state.lock);
    } catch { /* Best effort; a stale lock fails closed. */ }
    state.lock = '';
  }
  if (state?.lockFd !== undefined) {
    try { fs.closeSync(state.lockFd); } catch { /* Best effort during teardown. */ }
    state.lockFd = undefined;
  }
  if (state?.lockDirectory !== undefined) {
    try { fs.closeSync(state.lockDirectory); } catch { /* Best effort during teardown. */ }
    state.lockDirectory = undefined;
  }
}

export function hasSessionArtifactCollection(config: Config): boolean {
  return collections.has(config);
}
