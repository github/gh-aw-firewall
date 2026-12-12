import { promises as fs } from 'fs';
import * as path from 'path';
import { NVX_GUEST_HOME_SEED } from './workspace-export';

/**
 * Derive the final overlay from the private merged tree, never host NSS.
 * The writable HOME is created by the entrypoint, too late for nvx-init's
 * account check, so passwd points to the immutable seed directory.
 */
export async function stageWorkloadAccount(
  distro: string,
  overlay: string,
  uid: number,
  gid: number,
): Promise<void> {
  const etc = path.join(distro, 'etc');
  const stat = await fs.lstat(etc).catch(missing);
  if (stat && !stat.isDirectory()) throw new Error('NVX /etc must be a real directory');

  const passwd = await readDatabase(etc, 'passwd');
  const group = await readDatabase(etc, 'group');
  const user = findEntry(passwd, uid, 'passwd');
  const primary = findEntry(group, gid, 'group');
  if (user) {
    user[3] = String(gid);
    user[5] = NVX_GUEST_HOME_SEED;
  } else {
    passwd.push([
      unusedName(passwd, uid), 'x', String(uid), String(gid),
      'AWF workload', NVX_GUEST_HOME_SEED, '/bin/sh',
    ]);
  }
  if (!primary) group.push([unusedName(group, gid), 'x', String(gid), '']);

  const home = path.join(overlay, NVX_GUEST_HOME_SEED);
  await fs.mkdir(home, { recursive: true });
  await fs.chown(home, uid, gid);
  await fs.chmod(home, 0o700);
  const target = path.join(overlay, 'etc');
  await fs.mkdir(target);
  if (stat) await fs.chown(target, stat.uid, stat.gid);
  await fs.chmod(target, stat ? stat.mode & 0o777 : 0o755);
  for (const [file, rows] of Object.entries({ passwd, group })) {
    const output = path.join(target, file);
    const sourceStat = await fs.lstat(path.join(etc, file)).catch(missing);
    await fs.writeFile(output, rows.map(row => row.join(':') + '\n').join(''), { flag: 'wx' });
    await fs.chown(output, sourceStat?.uid ?? 0, sourceStat?.gid ?? 0);
    await fs.chmod(output, sourceStat ? sourceStat.mode & 0o777 : 0o644);
  }
}

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
}

async function readDatabase(etc: string, file: string): Promise<string[][]> {
  const source = path.join(etc, file);
  const stat = await fs.lstat(source).catch(missing);
  if (!stat) return [];
  if (!stat.isFile()) throw new Error(`NVX /etc/${file} must be a regular file`);
  return (await fs.readFile(source, 'utf8')).split(/\r?\n/).filter(Boolean).map(row => row.split(':'));
}

function findEntry(rows: string[][], id: number, file: 'passwd' | 'group'): string[] | undefined {
  const matches = rows.filter(row => Number(row[2]) === id);
  const entry = matches[0];
  if (!entry) return undefined;
  if (matches.length > 1 || !entry[0] || entry.length !== (file === 'passwd' ? 7 : 4)) {
    throw new Error(`Invalid or ambiguous NVX /etc/${file} entry for ${id}`);
  }
  return entry;
}

function unusedName(rows: string[][], id: number): string {
  for (const name of ['awf', `awf-${id}`]) {
    if (!rows.some(row => row[0] === name)) return name;
  }
  throw new Error(`No available NVX account name for ${id}`);
}
