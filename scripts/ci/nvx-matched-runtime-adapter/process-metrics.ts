import * as fs from 'fs';

export interface ProcessMetrics {
  peakMemoryMiB: number;
  peakPids: number;
}

export function readProcessTreeMetrics(rootPid: number): ProcessMetrics {
  const descendants = new Set<number>([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const close = stat.lastIndexOf(')');
        const fields = stat.slice(close + 2).split(' ');
        const parent = Number(fields[1]);
        if (descendants.has(parent) && !descendants.has(pid)) {
          descendants.add(pid);
          changed = true;
        }
      } catch {
        // The process exited between discovery and reading.
      }
    }
  }
  let rssKiB = 0;
  for (const pid of descendants) {
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const rss = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
      rssKiB += rss ? Number(rss[1]) : 0;
    } catch {
      // The process exited between discovery and reading.
    }
  }
  return {
    peakMemoryMiB: rssKiB / 1024,
    peakPids: descendants.size,
  };
}
