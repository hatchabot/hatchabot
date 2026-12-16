import { readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { realPlace } from '../store/instanceLock.js';
import { machineBootId, writerAlive } from '../domain/processAlive.js';

/** An empty directory entry can still fit when the switch note and the database row cannot. */
export const OFF_MARK = '.public-off-unkept.';
const markName = /^([1-9]\d*)(?:\.(unknown|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))?$/;
export const offMarkPath = (dbPath: string, pid = process.pid): string => `${realPlace(dbPath)}${OFF_MARK}${pid}.${machineBootId()}`;

export function markUnkeptOff(dbPath: string, pid = process.pid): boolean {
  try { writeFileSync(offMarkPath(dbPath, pid), '', { mode: 0o600, flag: 'wx' }); return true; }
  catch { return false; }
}

// Only an absent path rules out a migration link. Permission and I/O failures must reach the caller.
function existingPlace(path: string): string | undefined {
  try { return realpathSync(path); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/** Include PID-only marks from earlier releases. A service must be able to inspect its database folder. */
export function unkeptOffMarks(dbPath: string, canonical = realPlace(dbPath)) {
  const folders = new Set([realPlace(dirname(dbPath)), dirname(canonical)]);
  // migrate-rename-host leaves the original database symlink in the old checkout.
  // A PID-only mark written there by an older release can predate this canonical naming.
  const home = homedir();
  if (canonical === existingPlace(join(home, 'hatchabot-data', 'hatchabot.sqlite'))) {
    for (const checkout of ['agentclaw-prod', 'agentclaw']) {
      const legacy = join(home, checkout, 'data', 'agentclaw.sqlite');
      if (existingPlace(legacy) === canonical) folders.add(realpathSync(dirname(legacy)));
    }
  }
  const marks: { path: string; pid: number; bootId?: string }[] = [];
  for (const folder of folders) {
    for (const name of readdirSync(folder)) {
      const split = name.lastIndexOf(OFF_MARK);
      if (split < 1) continue;
      const match = markName.exec(name.slice(split + OFF_MARK.length));
      if (!match) continue;
      const database = resolve(folder, name.slice(0, split));
      if (database !== canonical && existingPlace(database) !== canonical) continue;
      marks.push({ path: join(folder, name), pid: Number(match[1]), bootId: match[2] });
    }
  }
  return marks;
}

export function unkeptOffHolders(dbPath: string): { pid: number; running: boolean }[] {
  const out: { pid: number; running: boolean }[] = [];
  for (const { path, pid, bootId } of unkeptOffMarks(dbPath)) {
    let writtenMs: number | undefined;
    try { writtenMs = statSync(path).mtimeMs; }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; }
    out.push({ pid, running: writerAlive(pid, writtenMs, bootId) });
  }
  return out;
}

/** A failed unlink leaves the decision in force. ENOENT also completes a retry after a partial removal. */
export function clearUnkeptOffMarks(paths: string[]): void {
  for (const path of paths) {
    try { unlinkSync(path); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  }
}
