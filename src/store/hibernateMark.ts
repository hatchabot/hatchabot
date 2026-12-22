import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

/** The store's database, without the store (store.ts imports this file). */
type HasDb = { rawDb(): Database.Database };

/** Older sleepers have a bedtime and mark but no sleep ID until their next sleep. */
export function readHibernateRecord(r: { hibernated_at?: string | null; hibernate_sleep_id?: string | null; hibernate_mark?: number | null }) {
  return {
    hibernatedAt: r.hibernated_at ?? undefined,
    hibernateSleepId: r.hibernate_sleep_id ?? undefined,
    hibernateMark: typeof r.hibernate_mark === 'number' ? r.hibernate_mark : undefined,
  };
}

/** Persist the identity and the actual Telegram cutoff in the same write. */
export function writeHibernateRecord(store: HasDb, agentId: string, at: string, mark?: number): string;
export function writeHibernateRecord(store: HasDb, agentId: string, at: string | null, mark?: number): string | undefined;
export function writeHibernateRecord(store: HasDb, agentId: string, at: string | null, mark?: number): string | undefined {
  const db = store.rawDb();
  if (at === null) {
    db.prepare(`UPDATE agents SET hibernated_at = NULL, hibernate_mark = NULL, hibernate_sleep_id = NULL, woken_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), agentId);
    return;
  }
  const sleepId = randomUUID();
  db.prepare(`UPDATE agents SET hibernated_at = ?, hibernate_mark = ?, hibernate_sleep_id = ? WHERE id = ?`)
    .run(at, mark ?? null, sleepId, agentId);
  return sleepId;
}

/** Complete a pending Telegram read only while its sleep still owns the placeholder. */
export function finishHibernateMark(store: HasDb, agentId: string, sleptAt: string, sleepId: string | undefined, mark: number): boolean {
  return store.rawDb().prepare(`UPDATE agents SET hibernate_mark = ?
    WHERE id = ? AND state = 'STOPPED' AND hibernated_at = ? AND hibernate_sleep_id IS ? AND hibernate_mark = ?`)
    .run(mark, agentId, sleptAt, sleepId ?? null, Number.MAX_SAFE_INTEGER).changes > 0;
}
