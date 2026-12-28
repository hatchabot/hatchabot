import { closeSync, fdatasyncSync, openSync } from 'node:fs';
import type Database from 'better-sqlite3';
import type { CommitEffects } from './commitEffects.js';

/**
 * What the operations' journal says is on the disk before the step it leads to
 * (HB-2189). In WAL mode better-sqlite3 opens a database with `synchronous`
 * NORMAL: a commit is written to the log and not synced, so a power cut takes
 * back the last half minute of them, while what they led to (a volume deleted
 * on the machine a moved agent left) stays done. So once a write of an
 * operation's row has committed, the log is synced, which carries every commit
 * before it too.
 *
 * Not `synchronous = FULL`: every request that writes would wait for the disk,
 * on the event loop. And an fdatasync of the log, not one FULL commit made for
 * its sync: that pragma cannot change inside a transaction, and a commit that
 * changes no page writes nothing and syncs nothing. SQLite's locks are on the
 * database and the `-shm` file, never on the log, so closing it drops none.
 */
export class JournalSync {
  /** An operation's row was written since the last sync: of the effects one commit runs, the first syncs for the rest. */
  #due = false;
  /** The log's own path as SQLite has it (a database behind a link has its log beside the real one); null: none (in memory). */
  #log?: string | null;
  #failing = false;

  constructor(private readonly effects: CommitEffects) {}

  /** An operation's row was written: one sync once it is committed, however many writes commit with it. */
  written(db: Database.Database): void {
    this.#due = true;
    this.effects.afterCommit(() => {
      if (!this.#due) return;
      this.#due = false;
      this.#sync(db);
    });
  }

  /** Never throws: the write is made, and an operation does not fail for a disk that will not say it is safe. */
  #sync(db: Database.Database): void {
    try {
      this.#log ??= logOf(db);
      if (!this.#log) return;
      const fd = openSync(this.#log, 'r');
      try { fdatasyncSync(fd); } finally { closeSync(fd); }
      this.#failing = false;
    } catch (err) {
      // No log: not in WAL mode (a file system that cannot), where SQLite syncs each commit itself.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      if (!this.#failing) console.warn('[store] the operations journal could not be synced to the disk', err);
      this.#failing = true;
    }
  }
}

function logOf(db: Database.Database): string | null {
  const main = (db.pragma('database_list') as Array<{ name: string; file: string }>).find((d) => d.name === 'main');
  return main?.file ? `${main.file}-wal` : null;
}
