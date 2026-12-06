import { parseLogLine } from '../logs/log-parser';
import { normalizeSessionEvidence, type SessionEvent } from '../session-events';
import { MAX_LINE_BYTES, MAX_SOURCE_BYTES } from './evidence-reader';

type EvidenceKind = Parameters<typeof normalizeSessionEvidence>[0];
export type NativeEvent = SessionEvent & {
  provenance: { component: string; phase: string; path: string; index: number };
};
export interface EvidenceCollection {
  sources: NativeEvent[][];
  phase: string;
  fail: () => void;
}

export function json(value: string | undefined): unknown {
  try { return value === undefined ? undefined : JSON.parse(value); } catch { return undefined; }
}

export function collect(
  context: EvidenceCollection, contents: string | undefined, sourcePath: string, component: string,
  kind: EvidenceKind, single = false, skipTypes: readonly string[] = [],
): number {
  if (contents === undefined) return 0;
  const events: NativeEvent[] = [];
  for (const line of single ? [contents] : contents.split('\n')) {
    if (Buffer.byteLength(line) > (single ? MAX_SOURCE_BYTES : MAX_LINE_BYTES)) { context.fail(); continue; }
    if (!line.trim()) continue;
    const value = kind === 'http' && sourcePath.endsWith('access.log') ? parseLogLine(line) : json(line);
    for (const event of normalizeSessionEvidence(kind, value)) {
      if (skipTypes.includes(event.type)) continue;
      events.push({
        ...event,
        provenance: { component, phase: context.phase, path: sourcePath, index: events.length },
      });
    }
  }
  context.sources.push(events);
  return events.length;
}

/** ISO clocks retain sub-millisecond precision for ordering, not fabricated timestamps. */
export function timestampKey(event: SessionEvent): bigint | undefined {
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

export function orderSources(sources: NativeEvent[][]): NativeEvent[] {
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
