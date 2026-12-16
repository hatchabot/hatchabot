import { realPlace } from './instanceLock.js';
import type Database from 'better-sqlite3';

/**
 * Public access turned off, or a switch taken back, that the settings folder
 * could not keep (HB-1707): the note of the switch beside the settings file
 * could not be written or read, so the decision and the Funnel targets still
 * to remove are kept here, beside the data. The start, a status look and Off
 * read it as they read that note (src/api/machine/reachRoutes.ts): while it
 * is here the public listener stays closed and On is refused, and it goes
 * only once the setting is cleared and every target's removal is verified.
 * One row; `targets` is the JSON list of port pairs, checked by its reader
 * (src/ops/publicIntent.ts, readCleanupRecord).
 */
export class PublicCleanupStore {
  constructor(private readonly db: Database.Database, readonly canonicalFile = db.memory || !db.name ? undefined : realPlace(db.name)) {}

  /**
   * The database's file, beside which an Off nothing could keep leaves the
   * doctor its mark while the process holds it (HB-1726,
   * src/ops/publicOffMark.ts); undefined for a database in memory.
   */
  file(): string | undefined {
    return this.db.memory || !this.db.name ? undefined : this.db.name;
  }

  publicCleanup(): { targets: string; at: string } | undefined {
    return this.db.prepare('SELECT targets, at FROM public_cleanup WHERE id = 1').get() as { targets: string; at: string } | undefined;
  }

  keepPublicCleanup(targets: string, at: string): void {
    this.db.prepare('INSERT INTO public_cleanup (id, targets, at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET targets = excluded.targets').run(targets, at);
  }

  /** Removed only while it still holds `targets`: false when it holds others. */
  releasePublicCleanup(targets: string): boolean {
    this.db.prepare('DELETE FROM public_cleanup WHERE id = 1 AND targets = ?').run(targets);
    return this.publicCleanup() === undefined;
  }
}
