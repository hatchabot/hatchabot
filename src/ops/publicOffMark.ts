import { readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { writerAlive } from '../domain/processAlive.js';

/**
 * The mark of an Off of public access that nothing could keep (HB-1726): an
 * empty file beside the database, named for the process that holds the Off
 * in memory (`unkept` in src/api/machine/reachRoutes.ts, HB-1722), written
 * and removed with it. `hatchabot doctor` reads the saved settings, the
 * database and Tailscale; without the mark it said public access was on, and
 * advised `hatchabot reach on`, which the service refuses while it holds the
 * Off.
 *
 * A file, not a question to the running service: the service has no door the
 * doctor may knock at (the ops door is the management agent's, and lets only
 * a doorman in), and what the doctor reads of it without signing in, the
 * home page, anyone on the network reads too. Beside the database, not the
 * settings file: such an Off is held because the switch note beside the
 * settings file could not be written, nor the database's row. Empty, with
 * the process's id in its name: a full disk that refuses the note and the
 * row usually still makes an empty file (it takes a directory entry and no
 * data). When even that is refused, the doctor says what it said before.
 * The start removes a mark it finds: the process that wrote it is gone, and
 * its Off with it.
 */
export const OFF_MARK = '.public-off-unkept.';

/** The mark of process `pid` beside the database at `dbPath`. */
export const offMarkPath = (dbPath: string, pid = process.pid): string => `${dbPath}${OFF_MARK}${pid}`;

/** Write this process's mark: false when it could not be written. */
export function markUnkeptOff(dbPath: string, pid = process.pid): boolean {
  try { writeFileSync(offMarkPath(dbPath, pid), '', { mode: 0o600 }); return true; }
  catch { return false; }
}

/** The processes whose mark is beside the database at `dbPath`. */
export function unkeptOffMarks(dbPath: string): number[] {
  const prefix = `${basename(dbPath)}${OFF_MARK}`;
  let names: string[];
  try { names = readdirSync(dirname(dbPath)); } catch { return []; }
  return names.filter((f) => f.startsWith(prefix) && /^[1-9]\d*$/.test(f.slice(prefix.length))).map((f) => Number(f.slice(prefix.length)));
}

/**
 * The marks beside the database at `dbPath`, each with whether the process
 * that wrote it still runs: not when the mark was last written before this
 * machine started, whatever runs with its id now (`writerAlive`). A mark
 * removed meanwhile is left out: its process let go of the Off. One whose
 * time cannot be read goes by the process id alone.
 */
export function unkeptOffHolders(dbPath: string): { pid: number; running: boolean }[] {
  const out: { pid: number; running: boolean }[] = [];
  for (const pid of unkeptOffMarks(dbPath)) {
    let writtenMs: number | undefined;
    try { writtenMs = statSync(offMarkPath(dbPath, pid)).mtimeMs; }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; }
    out.push({ pid, running: writerAlive(pid, writtenMs) });
  }
  return out;
}

/** Remove the marks of `pids` (all of them unless given): the processes whose mark is gone now. */
export function clearUnkeptOffMarks(dbPath: string, pids: number[] = unkeptOffMarks(dbPath)): number[] {
  const gone: number[] = [];
  for (const pid of pids) {
    try { unlinkSync(offMarkPath(dbPath, pid)); gone.push(pid); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') gone.push(pid); }
  }
  return gone;
}
