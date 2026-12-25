import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadAndAggregate } from './log-aggregator';
import { formatStats } from './stats-formatter';

/* eslint-disable security/detect-non-literal-fs-filename -- paths are inside the test's temporary directory */
it.each([
  ['empty', ''],
  ['nonempty but unparseable', '{broken\nnull\n'],
])('reports text log traffic when the structured audit log is %s', async (_description, audit) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-log-fallback-'));
  try {
    fs.writeFileSync(path.join(directory, 'audit.jsonl'), audit);
    fs.writeFileSync(path.join(directory, 'access.log'), [
      '1700000000.000 172.30.0.20:40000 api.example:443 192.0.2.1:443 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT api.example:443 "-"',
      '1700000001.000 172.30.0.20:40001 api.example:443 -:- 1.1 CONNECT 403 TCP_DENIED:HIER_NONE api.example:443 "-"',
    ].join('\n'));

    const stats = await loadAndAggregate({ type: 'preserved', path: directory });
    expect(JSON.parse(formatStats(stats, 'json'))).toEqual({
      totalRequests: 2,
      allowedRequests: 1,
      deniedRequests: 1,
      uniqueDomains: 1,
      timeRange: { start: 1700000000, end: 1700000001 },
      byDomain: { 'api.example': { allowed: 1, denied: 1, total: 2 } },
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('retains normalized audit events when another audit line is malformed', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-log-partial-audit-'));
  try {
    fs.writeFileSync(path.join(directory, 'audit.jsonl'), [
      JSON.stringify({ timestamp: '2023-11-14T22:13:20.000Z', event: 'http_access', client: '172.30.0.20', host: 'api.example:443', dest: '192.0.2.1:443', method: 'CONNECT', status: 200, decision: 'TCP_TUNNEL', url: 'api.example:443' }),
      '{broken',
      JSON.stringify({ timestamp: '2023-11-14T22:13:21.000Z', event: 'http_access', client: '172.30.0.20', host: 'blocked.example:443', dest: '-:-', method: 'CONNECT', status: 403, decision: 'TCP_DENIED', url: 'blocked.example:443' }),
    ].join('\n'));
    fs.writeFileSync(path.join(directory, 'access.log'),
      '1700000002.000 172.30.0.20:40000 other.example:443 192.0.2.1:443 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT other.example:443 "-"\n');

    const stats = await loadAndAggregate({ type: 'preserved', path: directory });
    expect(JSON.parse(formatStats(stats, 'json'))).toEqual({
      totalRequests: 2,
      allowedRequests: 1,
      deniedRequests: 1,
      uniqueDomains: 2,
      timeRange: { start: 1700000000, end: 1700000001 },
      byDomain: {
        'api.example': { allowed: 1, denied: 0, total: 1 },
        'blocked.example': { allowed: 0, denied: 1, total: 1 },
      },
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
