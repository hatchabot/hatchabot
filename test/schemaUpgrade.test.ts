import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';

/**
 * Upgrading an install that already has the tables.
 *
 * `CREATE TABLE IF NOT EXISTS` does nothing to a table that exists, so a
 * column added to one after it shipped reaches a fresh database (where the
 * CREATE runs in full) and NOT an upgraded one — where every read of that
 * column then throws. v2.14.0 shipped exactly that bug: `pairing_window.expect`
 * was added to the CREATE with no ALTER, so on the live install every pairing
 * read threw "no such column: expect" and the whole approve flow stopped.
 *
 * This builds each table in its older shape FIRST, then opens the Store, and
 * exercises the paths that read the newer columns.
 */
function olderDb(path = ':memory:'): Database.Database {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE pairing_window (agent_id TEXT PRIMARY KEY, until TEXT NOT NULL, opened_for TEXT);
  `);
  return db;
}

describe('opening a database that predates the current columns', () => {
  it('adds window generations without losing an existing per-seat invitation (HB-0692)', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE pairing_windows (agent_id TEXT NOT NULL, seat TEXT NOT NULL, until TEXT NOT NULL, opened_for TEXT, expect TEXT, PRIMARY KEY (agent_id, seat))`);
      const until = new Date(Date.now() + 60_000).toISOString();
      db.prepare(`INSERT INTO pairing_windows VALUES ('a1', 'telegram:guest', ?, 'guest', 'expected_person')`).run(until);
      const store = new Store(db);
      expect(store.pairingWindow('a1')).toMatchObject({ until, openedFor: 'guest', expect: 'expected_person' });
      const first = store.openPairingWindow('a1', until, 'guest', { expect: 'expected_person' });
      expect(first).toBeTruthy();
      new Store(db); // another startup preserves the generation
      expect(store.pairingWindows('a1')[0]?.generation).toBe(first);
      expect(store.openPairingWindow('a1', until, 'guest', { expect: 'expected_person', generation: first })).toBe(first);
      expect(store.openPairingWindow('a1', until, 'guest', { expect: 'expected_person' })).not.toBe(first);
    } finally { db.close(); }
  });

  it('migrates pairing_window and still reads and writes a window', () => {
    const store = new Store(olderDb());
    store.openPairingWindow('a1', new Date(Date.now() + 60_000).toISOString(), 'user-guest', { expect: '@maria_k' });
    expect(store.pairingWindow('a1')?.expect).toBe('maria_k');
    expect(store.pairingWindowOpen('a1')).toBe(true);
    store.closePairingWindow('a1');
    expect(store.pairingWindow('a1')).toBeUndefined();
  });

  it('every column the code selects exists after opening an older database', () => {
    const db = olderDb();
    const store = new Store(db);
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols('pairing_window')).toContain('expect');
    expect(cols('invites')).toContain('expect_handle');
    expect(cols('agents')).toContain('allow_knocks');
    expect(cols('ai_profiles')).toContain('sort_order');
    expect(store.sectionsOf('nobody')).toEqual([]);
  });
});

describe('a window an older release wrote again (HB-1221 review)', () => {
  it('passes over none of the ids the window before it did: an older release leaves their column as it was', () => {
    const db = new Database(':memory:');
    try {
      const store = new Store(db);
      const until = new Date(Date.now() + 60_000).toISOString();
      const first = store.openPairingWindow('a1', until, 'guest', { kind: 'telegram', excludeIds: ['9077'] });
      expect(store.pairingWindows('a1')[0]).toMatchObject({ excludeIds: ['9077'] });
      // A write as an older release makes it (before exclude_ids): the window, with this generation.
      const asAnOlderRelease = (generation: string) => db.prepare(
        `INSERT INTO pairing_windows (agent_id, seat, until, opened_for, expect, generation)
         VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(agent_id, seat) DO UPDATE SET until = excluded.until,
             opened_for = excluded.opened_for, expect = excluded.expect, generation = excluded.generation`,
      ).run('a1', 'telegram:guest', until, 'guest', null, generation);
      // Its renewal (the same window, its generation): the ids are still that window's.
      asAnOlderRelease(first);
      expect(store.pairingWindows('a1')[0]).toMatchObject({ excludeIds: ['9077'] });
      // Its owner's Reopen (a window of its own), and this release again. Was: still passing them over.
      asAnOlderRelease('made-up-generation');
      expect(store.pairingWindows('a1')[0]).not.toHaveProperty('excludeIds');
    } finally { db.close(); }
  });
});

describe('the row moves an upgrade does (night review, 2026-09-27)', () => {
  it('an open window in the old one-per-agent table moves to the per-seat table, its @handle with it', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE pairing_window (agent_id TEXT PRIMARY KEY, until TEXT NOT NULL, opened_for TEXT, expect TEXT);`);
    const until = new Date(Date.now() + 60_000).toISOString();
    db.prepare(`INSERT INTO pairing_window VALUES ('a1', ?, 'user-guest', 'maria_k')`).run(until);
    const store = new Store(db);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM pairing_window`).get() as { n: number }).n).toBe(0);
    const moved = db.prepare(`SELECT seat, until, opened_for, expect FROM pairing_windows WHERE agent_id = 'a1'`).get() as Record<string, string>;
    expect(moved).toEqual({ seat: 'telegram:user-guest', until, opened_for: 'user-guest', expect: 'maria_k' });
    expect(store.pairingWindowOpen('a1')).toBe(true);
  });
  it('opens a pre-handle invitation on the first upgraded start (HB-1872)', () => {
    const db = olderDb();
    try {
      const until = new Date(Date.now() + 60_000).toISOString();
      db.prepare("INSERT INTO pairing_window VALUES ('a1', ?, 'guest')").run(until);
      const store = new Store(db);
      expect(store.pairingWindows('a1')).toEqual([
        { seat: 'telegram:guest', until, openedFor: 'guest', expect: undefined, generation: undefined },
      ]);
      expect(db.prepare('SELECT * FROM pairing_window').all()).toEqual([]);
    } finally { db.close(); }
  });
  it('retries an interrupted migration without replacing a newer invitation (HB-1872)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-pairing-migration-'));
    const path = join(dir, 'store.sqlite');
    let db = olderDb(path);
    try {
      const until = new Date(Date.now() + 60_000).toISOString();
      const newUntil = new Date(Date.now() + 120_000).toISOString();
      const insert = db.prepare('INSERT INTO pairing_window VALUES (?, ?, ?)');
      insert.run('garden', until, null);
      insert.run('kitchen', until, 'guest');
      db.exec(`CREATE TABLE pairing_windows (agent_id TEXT NOT NULL, seat TEXT NOT NULL, until TEXT NOT NULL,
        opened_for TEXT, expect TEXT, PRIMARY KEY (agent_id, seat));
        CREATE TRIGGER interrupt_move BEFORE DELETE ON pairing_window BEGIN SELECT RAISE(ABORT, 'interrupted move'); END`);
      db.prepare('INSERT INTO pairing_windows VALUES (?, ?, ?, ?, ?)').run('kitchen', 'telegram:guest', newUntil, 'guest', 'garden');
      expect(() => new Store(db)).toThrow('interrupted move');
      expect(db.prepare('SELECT agent_id FROM pairing_windows').pluck().all()).toEqual(['kitchen']);
      expect(db.prepare('SELECT agent_id FROM pairing_window ORDER BY agent_id').pluck().all()).toEqual(['garden', 'kitchen']);
      db.exec('DROP TRIGGER interrupt_move');
      for (let start = 0; start < 2; start++) {
        db.close();
        db = new Database(path);
        const store = new Store(db);
        expect(store.pairingWindows('garden')).toEqual([expect.objectContaining({ seat: 'telegram:owner', until })]);
        expect(store.pairingWindows('kitchen')).toEqual([expect.objectContaining({ seat: 'telegram:guest', until: newUntil, expect: 'garden' })]);
        expect(db.prepare('SELECT * FROM pairing_window').all()).toEqual([]);
      }
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('model_call_hours under the old two-column key is rebuilt under three, keeping every count', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE model_call_hours (agent_id TEXT NOT NULL, profile_id TEXT, hour TEXT NOT NULL, ok INTEGER NOT NULL DEFAULT 0, limited INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (agent_id, hour));`);
    db.prepare(`INSERT INTO model_call_hours VALUES ('a1', 'p1', '2026-09-27T10', 3, 1, 0)`).run();
    db.prepare(`INSERT INTO model_call_hours VALUES ('a2', 'p1', '2026-09-27T10', 2, 0, 1)`).run();
    new Store(db);
    const sql = (db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'model_call_hours'`).get() as { sql: string }).sql;
    expect(sql).toMatch(/PRIMARY KEY \(agent_id, profile_id, hour\)/);
    const rows = db.prepare(`SELECT agent_id, ok, limited, failed FROM model_call_hours ORDER BY agent_id`).all();
    expect(rows).toEqual([{ agent_id: 'a1', ok: 3, limited: 1, failed: 0 }, { agent_id: 'a2', ok: 2, limited: 0, failed: 1 }]);
  });
});
