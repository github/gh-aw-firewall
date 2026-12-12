import { constants, promises as fs, type Stats } from 'fs';
import type { FileHandle } from 'fs/promises';
import * as path from 'path';
import { assertSourceUnchanged, descriptorPath, noFollowFlag, openDirectoryNoFollow } from './fs-no-follow';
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
  const directory = await openDirectoryNoFollow(etc).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    if (error.code === 'ENOTDIR' || error.code === 'ELOOP') {
      throw new Error('NVX /etc must be a real directory');
    }
    throw error;
  });
  let stat: Stats | undefined;
  let passwdDatabase: Database;
  let groupDatabase: Database;
  try {
    stat = await directory?.stat();
    passwdDatabase = await readDatabase(directory, 'passwd');
    groupDatabase = await readDatabase(directory, 'group');
  } finally {
    await directory?.close();
  }
  const passwd = passwdDatabase.rows;
  const group = groupDatabase.rows;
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
  for (const [file, database] of Object.entries({ passwd: passwdDatabase, group: groupDatabase })) {
    const output = path.join(target, file);
    const sourceStat = database.stat;
    await fs.writeFile(output, database.rows.map(row => row.join(':') + '\n').join(''), { flag: 'wx' });
    await fs.chown(output, sourceStat?.uid ?? 0, sourceStat?.gid ?? 0);
    await fs.chmod(output, sourceStat ? sourceStat.mode & 0o777 : 0o644);
  }
}

interface Database {
  rows: string[][];
  stat?: Stats;
}

async function readDatabase(directory: FileHandle | undefined, file: string): Promise<Database> {
  if (!directory) return { rows: [] };
  const source = path.join(descriptorPath(directory), file);
  const handle = await fs.open(source, constants.O_RDONLY | constants.O_NONBLOCK | noFollowFlag())
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      if (error.code === 'ELOOP') throw new Error(`NVX /etc/${file} must be a regular file`);
      throw error;
    });
  if (!handle) return { rows: [] };
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`NVX /etc/${file} must be a regular file`);
    const content = await handle.readFile('utf8');
    assertSourceUnchanged(stat, await handle.stat(), `etc/${file}`);
    return { rows: content.split(/\r?\n/).filter(Boolean).map(row => row.split(':')), stat };
  } finally {
    await handle.close();
  }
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
