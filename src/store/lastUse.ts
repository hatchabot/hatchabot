import type Database from 'better-sqlite3';

/** A last-used time is written again once it is this old. */
const EVERY_MS = 5 * 60_000;

/** Whether the time of a use is due: none is stored, that one is EVERY_MS old, or the clock was set back past it. */
export function useIsDue(stored: string | null, now: number): boolean {
  const age = now - Date.parse(stored ?? '');
  return !(age >= 0 && age < EVERY_MS);
}

/** The database refused the write, as on a full disk: not a stop out of time (servingWriteFence.ts), which ends the work. */
const refused = (err: unknown): boolean => String((err as { code?: unknown }).code).startsWith('SQLITE_');

let saidAt = -Infinity;
/**
 * Write when an account or a token was last used. The time lets nobody in and
 * keeps nobody out, so one the database cannot take is said in the log, at
 * most once in EVERY_MS, and the request goes on. On a full disk, where every
 * read still answers, it refused every page, the sign-in, the command line
 * and the agents' consults (HB-2167). In a transaction it stands or falls with
 * the rest: a full disk may end the whole of one.
 */
export function noteUse(db: Database.Database, write: () => void): void {
  if (db.inTransaction) { write(); return; }
  try { write(); } catch (err) {
    if (!refused(err)) throw err;
    if (Math.abs(Date.now() - saidAt) < EVERY_MS) return;
    saidAt = Date.now();
    console.warn(`[store] when an account or a token was last used could not be written: ${(err as Error).message}`);
  }
}

/**
 * Mark as read what an agent has just answered (Store.setAgentSeen). Its turn
 * has run and is paid for: a mark the database cannot take is said in the log
 * and the answer goes out. On a full disk an ask ran its turn, lost the answer
 * and said to try again (HB-2167).
 */
export function noteSeen(write: () => void): void {
  try { write(); } catch (err) {
    if (!refused(err)) throw err;
    console.warn(`[store] an agent's answer could not be marked as read: ${(err as Error).message}`);
  }
}
