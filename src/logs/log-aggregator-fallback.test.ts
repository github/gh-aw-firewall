import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadAndAggregate } from './log-aggregator';
import { formatStats } from './stats-formatter';

/* eslint-disable security/detect-non-literal-fs-filename -- paths are inside the test's temporary directory */
it.each([
  ['absent', null],
  ['empty', ''],
  ['nonempty but unparseable', '{broken\nnull\n'],
])('reports forwarded HTTP errors as allowed from text logs when the audit log is %s', async (_description, audit) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-log-fallback-'));
  try {
    if (audit !== null) {
      fs.writeFileSync(path.join(directory, 'audit.jsonl'), audit);
    }
    fs.writeFileSync(path.join(directory, 'access.log'), [
      '1700000000.125 172.30.0.20:40000 api.example:443 192.0.2.1:443 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT api.example:443 "-"',
      '1700000001.000 172.30.0.20:40001 api.example:443 -:- 1.1 CONNECT 403 TCP_DENIED:HIER_NONE api.example:443 "-"',
      '1700000002.875 172.30.0.20:40002 api.example:80 192.0.2.1:80 1.1 GET 404 TCP_MISS:HIER_DIRECT http://api.example/missing "-"',
    ].join('\n'));

    const stats = await loadAndAggregate({ type: 'preserved', path: directory });
    expect(JSON.parse(formatStats(stats, 'json'))).toEqual({
      totalRequests: 3,
      allowedRequests: 2,
      deniedRequests: 1,
      uniqueDomains: 1,
      timeRange: { start: 1700000000.125, end: 1700000002.875 },
      byDomain: { 'api.example': { allowed: 2, denied: 1, total: 3 } },
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('reports forwarded HTTP errors as allowed from audit logs despite a malformed line', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-log-partial-audit-'));
  try {
    fs.writeFileSync(path.join(directory, 'audit.jsonl'), [
      JSON.stringify({ timestamp: '2023-11-14T22:13:20.125Z', event: 'http_access', client: '172.30.0.20', host: 'api.example:443', dest: '192.0.2.1:443', method: 'CONNECT', status: 200, decision: 'TCP_TUNNEL', url: 'api.example:443' }),
      '{broken',
      JSON.stringify({ timestamp: '2023-11-14T22:13:21.000Z', event: 'http_access', client: '172.30.0.20', host: 'blocked.example:443', dest: '-:-', method: 'CONNECT', status: 403, decision: 'TCP_DENIED', url: 'blocked.example:443' }),
      JSON.stringify({ timestamp: '2023-11-14T22:13:22.875Z', event: 'http_access', client: '172.30.0.20', host: 'api.example:80', dest: '192.0.2.1:80', method: 'GET', status: 404, decision: 'TCP_MISS', url: 'http://api.example/missing' }),
    ].join('\n'));
    fs.writeFileSync(path.join(directory, 'access.log'),
      '1700000002.000 172.30.0.20:40000 other.example:443 192.0.2.1:443 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT other.example:443 "-"\n');

    const stats = await loadAndAggregate({ type: 'preserved', path: directory });
    expect(JSON.parse(formatStats(stats, 'json'))).toEqual({
      totalRequests: 3,
      allowedRequests: 2,
      deniedRequests: 1,
      uniqueDomains: 2,
      timeRange: { start: 1700000000.125, end: 1700000002.875 },
      byDomain: {
        'api.example': { allowed: 2, denied: 0, total: 2 },
        'blocked.example': { allowed: 0, denied: 1, total: 1 },
      },
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
