import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadAndAggregate } from './log-aggregator';
import { formatStats } from './stats-formatter';

/* eslint-disable security/detect-non-literal-fs-filename -- paths are inside the test's temporary directory */
it('reports text log traffic when the structured audit log is empty', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-log-fallback-'));
  try {
    fs.writeFileSync(path.join(directory, 'audit.jsonl'), '');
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
