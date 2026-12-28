import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { backupsDir, DATE_DIR, KEY_FILE, listBackups, OWNER_FILE, regularFiles, STATUS_FILE, type FolderReads } from './backupFiles.js';
import { drillsDir, RECORD } from './drills.js';

/**
 * The backup folder, read for a page without holding anybody else (HB-2215).
 * It may be a NAS (HATCHABOT_BACKUP_DIR), and one whose disks are asleep, or
 * that is off, answers a read after seconds or never. Read with Node's …Sync
 * calls, as a command reads it, that held every page, web chat and timer, and
 * the home screen asks every minute.
 *
 * What it says is copied here first, and backupFiles.ts and drills.ts, which
 * own the rules, read the copy (FolderReads). It is asked one thing at a time,
 * whoever wants it: a read that never ends keeps one of Node's four file
 * threads, not all of them.
 */

/** The longest silence waited through. A NAS whose disks were asleep needs about ten seconds; a later one goes on waking it, and the next look finds it awake. */
const FOLDER_WAIT_MS = 15_000;
/** How many answers the folder has given: what tells one that is slow, or holds very many sets, from one that is silent. */
let answers = 0;

export class BackupFolderSilentError extends Error {
  readonly statusCode = 503;
  readonly userMessage = 'The backup folder is not answering. If it is on a NAS or an external disk, check that it is on and connected, then try again.';
  constructor() { super('the backup folder did not answer in time'); }
}

async function copyOf(base: string, newestOnly: boolean): Promise<FolderReads> {
  const told = new Map<string, { value: unknown } | { error: unknown }>();
  const ask = async <T>(what: 'stat' | 'names' | 'files' | 'text', path: string, read: () => Promise<T>): Promise<T | undefined> => {
    try {
      const value = await read();
      told.set(`${what} ${path}`, { value });
      return value;
    } catch (error) { told.set(`${what} ${path}`, { error }); return undefined; } finally { answers++; }
  };
  const answer = <T>(what: string, path: string): T => {
    const t = told.get(`${what} ${path}`);
    if (t && 'value' in t) return t.value as T;
    throw t?.error ?? Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  };
  const copy: FolderReads = {
    exists: (path) => { try { answer('stat', path); return true; } catch { return false; } },
    names: (dir) => answer('names', dir),
    files: (dir) => answer('files', dir),
    stat: (file) => answer('stat', file),
    text: (file) => answer('text', file),
  };
  const size = (path: string) => ask('stat', path, () => stat(path));
  const names = (dir: string) => ask('names', dir, () => readdir(dir));
  const text = (file: string) => ask('text', file, () => readFile(file, 'utf8'));

  await size(base);
  for (const date of (await names(base) ?? []).filter((name) => DATE_DIR.test(name)).sort().reverse()) {
    const dir = join(base, date);
    const files = await ask('files', dir, async () => regularFiles(await readdir(dir, { withFileTypes: true })));
    if (!files) continue;
    for (const f of new Set([...files, OWNER_FILE, KEY_FILE])) await size(join(dir, f));
    await text(join(dir, STATUS_FILE));
    // The saved key only where the set names no owner, as setOwner reads it.
    if (!(await text(join(dir, OWNER_FILE)))?.trim()) await text(join(dir, KEY_FILE));
    if (newestOnly && listBackups(base, { limit: 1, io: copy }).length) return copy;
  }
  if (newestOnly) return copy;
  const drills = drillsDir(base);
  await size(drills);
  for (const f of (await names(drills) ?? []).filter((name) => RECORD.test(name))) await text(join(drills, f));
  return copy;
}

/** The read going on, and the one that starts when it ends: for everybody who asked meanwhile, since what they ask after may have changed since the first began. */
let underWay: Promise<void> | undefined;
let next: { base: string; newestOnly: boolean; copy: Promise<FolderReads> } | undefined;
function read(base: string, newestOnly: boolean): Promise<FolderReads> {
  if (!underWay) {
    const copy = copyOf(base, newestOnly), over = () => { underWay = undefined; };
    underWay = copy.then(over, over);
    return copy;
  }
  if (next?.base === base) { next.newestOnly &&= newestOnly; return next.copy; }
  const mine: NonNullable<typeof next> = {
    base, newestOnly, copy: underWay.then(() => { if (next === mine) next = undefined; return read(base, mine.newestOnly); }),
  };
  next = mine;
  return mine.copy;
}

/**
 * The backup folder as it is now, for listBackups and listDrills to read.
 * `newestOnly`: no further than this install's newest set, and no drills (the
 * home screen's look). Throws BackupFolderSilentError once it has answered
 * nothing for `waitMs`.
 */
export async function backupFolder(o: { newestOnly?: boolean; base?: string; waitMs?: number } = {}): Promise<FolderReads> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    const listen = () => { const before = answers; timer = setTimeout(() => (answers === before ? reject(new BackupFolderSilentError()) : listen()), o.waitMs ?? FOLDER_WAIT_MS); };
    listen();
  });
  try { return await Promise.race([read(o.base ?? backupsDir(), !!o.newestOnly), late]); } finally { clearTimeout(timer); }
}
