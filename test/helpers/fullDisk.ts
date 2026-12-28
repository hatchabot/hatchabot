import type Database from 'better-sqlite3';

/**
 * The database as it is on a full disk: every read answers, a statement that
 * changes no row passes, and a row written is refused with SQLite's error. The
 * first `room` rows still fit, for a disk that fills part-way through a change.
 * Returns what frees the disk again.
 */
export function fullDisk(db: Database.Database, room = 0): () => void {
  let left = room;
  db.function('fixture_write', () => {
    if (left-- > 0) return 1;
    throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
  });
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).pluck().all() as string[];
  const triggers = tables.flatMap((table) => ['INSERT', 'UPDATE', 'DELETE'].map((verb) => ({ table, verb, name: `full_${table}_${verb}` })));
  for (const { table, verb, name } of triggers) {
    db.exec(`CREATE TEMP TRIGGER "${name}" BEFORE ${verb} ON main."${table}" BEGIN SELECT fixture_write(); END`);
  }
  return () => { for (const { name } of triggers) db.exec(`DROP TRIGGER IF EXISTS temp."${name}"`); };
}
