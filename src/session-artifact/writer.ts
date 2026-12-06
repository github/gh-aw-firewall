import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { logger } from '../logger';
import { resolveTokenLogSubdir } from '../artifact-token-usage';
import { openArtifactDirectory, resolveArtifactOwner } from '../resolved-config-artifact';
import { MAX_LINE_BYTES, readEvidence, readEvidenceDelta, roots, type Config } from './evidence-reader';
import { collect, json, orderSources, type EvidenceCollection, type NativeEvent } from './normalize-collect';
import {
  getSessionArtifactCollection, releaseSessionArtifact, verifyCollectionLock, type Collection,
} from './lock-state';

export const SESSION_ARTIFACT_NAME = 'awf-session.jsonl';

interface WriterContext extends EvidenceCollection {
  config: Config;
  state: Collection | undefined;
  read: (file: string) => string | undefined;
}

function checkIncomplete(contents: string | undefined, fail: () => void): void {
  for (const line of (contents ?? '').split('\n')) {
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) { fail(); continue; }
    const marker = json(line);
    const event = marker && typeof marker === 'object' ? (marker as Record<string, unknown>).event : undefined;
    if (event === 'proxy_events_incomplete' || event === 'token_log_error' || event === 'token_log_init_error') fail();
  }
}

function collectProxy(
  context: WriterContext, directory: string, prefix: string, component: string,
  consoleDirectory = directory, consolePrefix = prefix,
): void {
  const { read, fail, state, config } = context;
  if (readEvidence(path.join(directory, 'proxy-events.overflow'), fail) !== undefined) fail();
  const routing = read(path.join(directory, 'model-routing.jsonl'));
  const errors = read(path.join(directory, 'upstream-errors.jsonl'));
  const tokens = read(path.join(directory, 'token-usage.jsonl'));
  collect(context, tokens, `${prefix}/token-usage.jsonl`, component, 'usage');
  collect(context, routing, `${prefix}/model-routing.jsonl`, component, 'routing');
  collect(context, errors, `${prefix}/upstream-errors.jsonl`, component, 'proxy');
  collect(context, read(path.join(directory, 'adaptive-selection.jsonl')),
    `${prefix}/adaptive-selection.jsonl`, component, 'proxy');
  collect(context, read(path.join(directory, 'token-tracker-audit.jsonl')),
    `${prefix}/token-tracker-audit.jsonl`, component, 'proxy');
  const persistedPath = path.join(directory, 'proxy-events.jsonl');
  const persistedEvents = read(persistedPath);
  const previousEvents = state?.baseline.get(persistedPath)?.contents ?? '';
  checkIncomplete(`${previousEvents}${persistedEvents ?? ''}`, fail);
  const consoleEvents = read(path.join(consoleDirectory, 'proxy.log'));
  checkIncomplete(consoleEvents, fail);
  if (config.enableApiProxy && !persistedEvents) fail();
  collect(context, persistedEvents ?? consoleEvents,
    persistedEvents === undefined ? `${consolePrefix}/proxy.log` : `${prefix}/proxy-events.jsonl`,
    component, 'proxy', false, [
      ...(routing === undefined ? [] : ['firewall.model_routing']),
      ...(errors === undefined ? [] : ['firewall.upstream_error']),
      ...(tokens === undefined ? [] : ['firewall.token_usage']),
    ]);
}

function collectRoutingOutcome(context: WriterContext, logRoot: string): void {
  const { read, config } = context;
  const outcome = read(path.join(logRoot, 'awf-routing-outcome.json'));
  if (outcome !== undefined) {
    collect(context, outcome, 'awf-routing-outcome.json', 'awf', 'outcome', true);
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
      collect(context, JSON.stringify({
        status: failure ? 'failed' : 'completed',
        wire_model: selection?.wire_model,
        selected_endpoint: selection?.endpoint,
        effort: choice?.effort,
        failure_code: failure?.code,
      }), `routing/output/${runtimeFailure ? 'runtime-failure' : failure ? 'failure' : 'complete'}.json`,
      'awf', 'outcome', true);
    }
  }
}

function collectSources(context: WriterContext, logRoot: string, proxyRoot: string): void {
  const { read, fail, config } = context;
  const audit = read(path.join(logRoot, 'audit.jsonl'));
  if (!collect(context, audit, 'audit.jsonl', 'squid', 'http')) {
    collect(context, read(path.join(logRoot, 'access.log')), 'access.log', 'squid', 'http');
  }
  const tokenSubdir = resolveTokenLogSubdir(config.tokenLogDir);
  if (tokenSubdir !== undefined) {
    collectProxy(context, path.join(proxyRoot, tokenSubdir),
      path.posix.join('api-proxy-logs', tokenSubdir), 'api-proxy', proxyRoot, 'api-proxy-logs');
  } else {
    if (config.enableApiProxy) fail();
    const consoleEvents = read(path.join(proxyRoot, 'proxy.log'));
    checkIncomplete(consoleEvents, fail);
    collect(context, consoleEvents, 'api-proxy-logs/proxy.log', 'api-proxy', 'proxy');
  }
  const models = read(path.join(proxyRoot, 'models.json'));
  collect(context, models ?? read(path.join(logRoot, 'awf-reflect.json')),
    models === undefined ? 'awf-reflect.json' : 'api-proxy-logs/models.json',
    'api-proxy', 'inventory', true);
  collectRoutingOutcome(context, logRoot);
}

function publishArtifact(
  config: Config, state: Collection | undefined, logRoot: string, sources: NativeEvent[][],
): string | undefined {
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

/**
 * AWF is a P-class source producer, not the conclusion collector. In particular,
 * the collector-owned session.format header is not part of this source fragment.
 */
export function writeSessionArtifact(config: Config): string | undefined {
  const { logRoot, proxyRoot } = roots(config);
  const state = getSessionArtifactCollection(config);
  let unsafe = state?.unsafe ?? false;
  const fail = (): void => { unsafe = true; };
  const context: WriterContext = {
    config, state, fail,
    read: file => readEvidenceDelta(file, state?.baseline, fail),
    phase: process.env.GH_AW_AWF_EXECUTION_COMPONENT || 'agent',
    sources: [],
  };
  collectSources(context, logRoot, proxyRoot);
  verifyCollectionLock(state, fail);
  if (unsafe) {
    logger.warn('Native AWF session evidence is incomplete; use legacy logs instead.');
    releaseSessionArtifact(config);
    return undefined;
  }

  return publishArtifact(config, state, logRoot, context.sources);
}
