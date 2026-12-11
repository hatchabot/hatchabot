import type Database from 'better-sqlite3';

/** Immutable image IDs keep their first verified inventory across restarts. */
export class ConsoleImageDigests {
  constructor(private readonly db: Database.Database) {}

  get(imageId: string): string | undefined {
    return this.db.prepare('SELECT digest FROM console_image_digests WHERE image_id = ?').pluck().get(imageId) as string | undefined;
  }

  pin(imageId: string, digest: string): void {
    this.db.prepare('INSERT INTO console_image_digests (image_id, digest) VALUES (?, ?) ON CONFLICT(image_id) DO NOTHING').run(imageId, digest);
    if (this.get(imageId) !== digest) throw new Error('Console image inventory digest changed.');
  }
}
