import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { applySchemaSteps, Store } from '../src/store/store.js';
import { APP_VERSION } from '../src/domain/appVersion.js';
import { SCHEMA_STEPS, SCHEMA_VERSION, type SchemaStep } from '../src/store/schemaVersion.js';
import { SCHEMA_WORK_SUFFIX, SchemaCopyError, beginSchemaWork, copyBeforeSchemaSteps, pruneSchemaCopies, schemaCopyName, writerRunning } from '../src/store/schemaCopy.js';

/**
 * A copy of the database before a step a release before it cannot read
 * (HB-1634, src/store/schemaCopy.ts): made by the start that runs the step,
 * from its own list, before anything changes; not made, no step runs.
 */
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) { try { chmodSync(d, 0o755); } catch { /* gone */ } rmSync(d, { recursive: true, force: true }); }
});
const folder = (): string => { const d = mkdtempSync(join(tmpdir(), 'hb-schemacopy-')); dirs.push(d); return d; };

type Db = Database.Database;
const version = (db: Db): number => Number(db.pragma('user_version', { simple: true }));
const tables = (db: Db): string[] => (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name);
const cols = (db: Db, t: string): string[] => (db.pragma(`table_info(${t})`) as Array<{ name: string }>).map((c) => c.name);
const copiesIn = (dir: string, base = 'hatchabot.sqlite'): string[] => readdirSync(dir).filter((f) => schemaCopyName(join(dir, base)).test(f)).sort();
const NOW = new Date('2026-12-04T22:15:00Z');
const STAMP = '20261204T221500Z';
const reEsc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A folder with room to spare, as fs.statfsSync answers. */
const ROOMY = () => ({ bavail: 1e9, bsize: 4096, blocks: 2e9 });
/** What `copyBeforeSchemaSteps` ran VACUUM INTO with, and the database otherwise as it is. */
function watched(db: Db, seen: string[], fail?: Error): Db {
  return new Proxy(db, {
    get(t, k) {
      if (k === 'prepare') {
        return (sql: string) => (sql.startsWith('VACUUM INTO')
          ? { run: (to: string) => { seen.push(to); if (fail) throw fail; return t.prepare(sql).run(to); } }
          : t.prepare(sql));
      }
      const v = Reflect.get(t, k, t) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

// A made-up household's notes, and the steps four releases ran on them. Step 4
// renames a column: a release before it reads `colour` and finds none.
const STEPS: SchemaStep[] = [
  { n: 1, additive: true, sql: `ALTER TABLE notes ADD COLUMN colour TEXT` },
  { n: 2, additive: true, sql: `ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0` },
  { n: 3, additive: true, sql: `ALTER TABLE notes ADD COLUMN folder TEXT` },
  // The list is read, not its text: a step written over several lines is the same step.
  {
    n: 4,
    additive: false,
    sql: `ALTER TABLE notes RENAME COLUMN colour TO tint`,
  },
  { n: 5, additive: true, sql: `ALTER TABLE notes ADD COLUMN due TEXT` },
  { n: 6, additive: false, sql: `ALTER TABLE notes RENAME COLUMN folder TO shelf` },
];

/** The notes database in a folder of its own, brought to `at` by the release `release`. */
function notesAt(at: number, release = '9.1.0'): { dir: string; file: string; db: Db } {
  const dir = folder();
  const file = join(dir, 'hatchabot.sqlite');
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)`);
  db.prepare(`INSERT INTO notes (id, body) VALUES ('n1', 'water the tomatoes')`).run();
  if (at > 0) applySchemaSteps(db, STEPS.slice(0, at), release);
  return { dir, file, db };
}

describe('the copy before a step a release before it cannot read', () => {
  it('a step due that is not additive: a copy as the database was, beside it, 0600, named for the release that made its form, before the step', () => {
    const { dir, file, db } = notesAt(3, '9.3.0');
    // A row written since the last checkpoint: in the WAL, not the file. The copy has it.
    db.prepare(`INSERT INTO notes (id, body, colour) VALUES ('n2', 'feed the cat', 'blue')`).run();
    const said: string[] = [];
    const dest = copyBeforeSchemaSteps(db, STEPS.slice(0, 4), { now: NOW, log: (m) => said.push(m) });
    expect(dest).toBe(join(dir, `hatchabot.sqlite.from-v9.3.0.${STAMP}`));
    expect(statSync(dest!).mode & 0o777).toBe(0o600);
    expect(said[0]).toMatch(new RegExp(`^Saving a copy of ${reEsc(file)} \\(about 1 MB\\) before schema step 4, which changes it in a way a release before this one cannot read: the start waits for it\\.$`));
    expect(said[1]).toBe(`Schema step 4 changes the database in a way a release before this one cannot read, so a copy of it as it was (v9.3.0's form) is in ${dest}. `
      + `To go back to the release this install was on: stop Hatchabot, put that copy in place of ${file}, then install that release (the playbook, docs/troubleshooting.md: "Going back past an upgrade that changed the database's form").`);
    expect(said).toHaveLength(2);
    // Nothing changed in the database yet; the step runs after.
    expect(version(db)).toBe(3);
    expect(applySchemaSteps(db, STEPS.slice(0, 4), '9.4.0')).toBe(1);
    expect(cols(db, 'notes')).toContain('tint');
    db.close();
    const copy = new Database(dest!, { readonly: true });
    expect(version(copy)).toBe(3);
    expect(cols(copy, 'notes')).toEqual(['id', 'body', 'colour', 'pinned', 'folder']);
    expect(copy.prepare(`SELECT id, colour FROM notes ORDER BY id`).all()).toEqual([{ id: 'n1', colour: null }, { id: 'n2', colour: 'blue' }]);
    copy.close();
    expect(readdirSync(dir).filter((f) => f.endsWith('.part'))).toEqual([]);
  });

  it('none when every step due only adds, when the database is past the step, for a new database, or one in memory', () => {
    const said: string[] = [];
    const log = (m: string) => said.push(m);
    const adds = notesAt(1);
    expect(copyBeforeSchemaSteps(adds.db, STEPS.slice(0, 3), { now: NOW, log })).toBeUndefined();
    adds.db.close();
    expect(copiesIn(adds.dir)).toEqual([]);
    const past = notesAt(4);
    expect(copyBeforeSchemaSteps(past.db, STEPS.slice(0, 5), { now: NOW, log })).toBeUndefined();
    past.db.close();
    expect(copiesIn(past.dir)).toEqual([]);
    // A new database: no tables, nothing to go back to, though every step is due.
    const dir = folder();
    const fresh = new Database(join(dir, 'hatchabot.sqlite'));
    expect(copyBeforeSchemaSteps(fresh, STEPS, { now: NOW, log })).toBeUndefined();
    fresh.close();
    expect(readdirSync(dir)).toEqual(['hatchabot.sqlite']);
    const mem = new Database(':memory:');
    mem.exec(`CREATE TABLE notes (id TEXT)`);
    expect(copyBeforeSchemaSteps(mem, STEPS, { now: NOW, log })).toBeUndefined();
    mem.close();
    expect(said).toEqual([]);
  });

  it('an old database jumping several steps: one copy at its own number, naming every step due that is not additive', () => {
    const { dir, db } = notesAt(2, '9.2.0');
    const said: string[] = [];
    const dest = copyBeforeSchemaSteps(db, STEPS, { now: NOW, log: (m) => said.push(m) });
    expect(dest).toBe(join(dir, `hatchabot.sqlite.from-v9.2.0.${STAMP}`));
    expect(said[0]).toMatch(/^Saving a copy of .+ before schema steps 4 and 6, which change it/);
    expect(said[1]).toMatch(/^Schema steps 4 and 6 change the database in a way a release before this one cannot read/);
    expect(applySchemaSteps(db, STEPS, '9.6.0')).toBe(4);
    db.close();
    const copy = new Database(dest!, { readonly: true });
    expect(version(copy)).toBe(2);
    expect(cols(copy, 'notes')).toEqual(['id', 'body', 'colour', 'pinned']);
    copy.close();
    // One from before the schema had a number (no record): named by its number.
    const old = notesAt(0);
    expect(copyBeforeSchemaSteps(old.db, STEPS, { now: NOW, log: () => {} })).toBe(join(old.dir, `hatchabot.sqlite.from-schema-0.${STAMP}`));
    old.db.close();
  });

  it('not made: no step runs, and the start ends with what to do, for an upgrade that put the release before back too', () => {
    const { dir, file, db } = notesAt(3);
    // Where the copy goes is taken: a folder in the way, under this process's own .part name.
    const blocked = join(dir, `hatchabot.sqlite.from-v9.1.0.${STAMP}.${process.pid}.part`);
    mkdirSync(blocked); writeFileSync(join(blocked, 'x'), 'x');
    let thrown: unknown;
    try { copyBeforeSchemaSteps(db, STEPS, { now: NOW, log: () => {}, statfs: ROOMY }); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(SchemaCopyError);
    expect((thrown as Error).message).toMatch(new RegExp(`^Could not save a copy of ${reEsc(file)} before schema steps 4 and 6, which change it in a way a release before this one cannot read: .+\\. Hatchabot is not starting, and has changed nothing in the database\\. `
      + `Fix that \\(hatchabot doctor\\), then start Hatchabot again, or upgrade again if an upgrade put the release before back\\.$`));
    expect(version(db)).toBe(3);
    db.close();
  });

  it('a full disk, as SQLite says it mid-copy: the room it needs, and the kept copies named as room to free; nothing left behind', () => {
    const { dir, file, db } = notesAt(3);
    const seen: string[] = [];
    const full = watched(db, seen, Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }));
    expect(() => copyBeforeSchemaSteps(full, STEPS, { now: NOW, log: () => {}, statfs: ROOMY })).toThrow(new RegExp(`: database or disk is full\\. Hatchabot is not starting, and has changed nothing in the database\\. `
      + `The disk is full: the copy needs about 65 MB free in ${reEsc(dir)} \\(its 1 MB and room to spare\\)\\. Free some room there \\(the copies kept from earlier upgrades, hatchabot\\.sqlite\\.from-\\*, can go\\), `
      + `then start Hatchabot again, or upgrade again if an upgrade put the release before back \\(hatchabot doctor\\)\\.$`));
    expect(seen).toHaveLength(1);
    expect(readdirSync(dir).filter((f) => f.includes('.from-'))).toEqual([]);
    expect(version(db)).toBe(3);
    void file;
    db.close();
  });

  it('a disk without room for the copy is said before anything is written: a start the service manager repeats every few seconds never fills it again', () => {
    const { dir, file, db } = notesAt(3);
    const seen: string[] = [];
    const said: string[] = [];
    // 40 MB free: less than the copy (1 MB) and the 64 MB it leaves to spare.
    const asked: string[] = [];
    let thrown: unknown;
    try {
      copyBeforeSchemaSteps(watched(db, seen), STEPS, { now: NOW, log: (m) => said.push(m), statfs: (d) => { asked.push(d); return { bavail: 10240, bsize: 4096, blocks: 1e6 }; } });
    } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(SchemaCopyError);
    expect((thrown as Error).message).toMatch(new RegExp(`^Could not save a copy of ${reEsc(file)} before schema steps 4 and 6, which change it in a way a release before this one cannot read: only 40 MB is free in ${reEsc(dir)}\\. Hatchabot is not starting, and has changed nothing in the database\\. The disk is full: the copy needs about 65 MB free`));
    expect(asked).toEqual([dir]);
    expect(seen, 'nothing was written').toEqual([]);
    expect(said, 'and no "Saving a copy" said').toEqual([]);
    expect(readdirSync(dir).filter((f) => f.includes('.from-'))).toEqual([]);
    // With room, the same database is copied.
    expect(copyBeforeSchemaSteps(watched(db, seen), STEPS, { now: NOW, log: () => {}, statfs: () => ({ bavail: 16640, bsize: 4096, blocks: 1e6 }) })).toBe(join(dir, `hatchabot.sqlite.from-v9.1.0.${STAMP}`));
    db.close();
  });

  it('the copy is written under a .part name of its own process: another opener\'s is left alone, one whose process is gone is removed', () => {
    const { dir, db } = notesAt(3);
    // The parent of this test runner is alive; a child that has ended is not.
    const gone = spawnSync(process.execPath, ['-e', '0']).pid!;
    const alive = `hatchabot.sqlite.from-v9.1.0.20261204T221400Z.${process.ppid}.part`;
    const dead = `hatchabot.sqlite.from-v9.1.0.20261204T221300Z.${gone}.part`;
    for (const f of [alive, `${alive}-journal`, dead, `${dead}-journal`]) writeFileSync(join(dir, f), 'made-up');
    const seen: string[] = [];
    const dest = copyBeforeSchemaSteps(watched(db, seen), STEPS, { now: NOW, log: () => {}, statfs: ROOMY });
    db.close();
    expect(seen).toEqual([`${dest}.${process.pid}.part`]);
    expect(readdirSync(dir).filter((f) => f.includes('.part')).sort()).toEqual([alive, `${alive}-journal`]);
  });

  it('keeps a foreign .part when signal zero cannot determine whether its writer is alive (HB-1761)', () => {
    const { dir, db } = notesAt(3);
    const part = join(dir, `hatchabot.sqlite.from-v9.1.0.20261204T221400Z.${process.ppid}.part`);
    writeFileSync(part, 'copy in progress');
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ENOSYS' }); });
    try {
      copyBeforeSchemaSteps(db, STEPS, { now: NOW, log: () => {}, statfs: ROOMY });
      expect(probe).toHaveBeenCalledWith(process.ppid, 0);
      expect(readFileSync(part, 'utf8')).toBe('copy in progress');
    } finally { probe.mockRestore(); db.close(); }
  });

  it('a clock behind the copies kept (stamped later than now): the new copy is kept all the same, with the newest two others', () => {
    const { dir, db } = notesAt(3);
    for (const d of ['20270101', '20270102', '20270103']) writeFileSync(join(dir, `hatchabot.sqlite.from-v9.0.0.${d}T000000Z`), 'made-up');
    const said: string[] = [];
    const dest = copyBeforeSchemaSteps(db, STEPS, { now: NOW, log: (m) => said.push(m), statfs: ROOMY });
    db.close();
    expect(existsSync(dest!)).toBe(true);
    expect(said[1]).toContain(`is in ${dest}.`);
    expect(copiesIn(dir)).toEqual(['hatchabot.sqlite.from-v9.0.0.20270102T000000Z', 'hatchabot.sqlite.from-v9.0.0.20270103T000000Z', `hatchabot.sqlite.from-v9.1.0.${STAMP}`]);
  });

  it('a database opened read-only is never copied: no step can run on it', () => {
    const { dir, file, db } = notesAt(3);
    db.close();
    const ro = new Database(file, { readonly: true });
    expect(copyBeforeSchemaSteps(ro, STEPS, { now: NOW, log: () => {}, statfs: ROOMY })).toBeUndefined();
    ro.close();
    expect(readdirSync(dir).filter((f) => f.includes('.from-'))).toEqual([]);
  });

  it('the newest three are kept, by the time in their names; files beside a copy, a .part, and other names are never one', () => {
    const { dir, db } = notesAt(3);
    const put = (f: string) => writeFileSync(join(dir, f), 'made-up');
    // Four older copies, of three releases; SQLite's files beside two of them (one opened since).
    for (const f of ['hatchabot.sqlite.from-v9.0.0.20261101T000000Z', 'hatchabot.sqlite.from-v9.0.1.20261102T000000Z',
      'hatchabot.sqlite.from-v9.1.0.20261103T000000Z', 'hatchabot.sqlite.from-v9.1.0.20261104T000000Z']) put(f);
    for (const f of ['hatchabot.sqlite.from-v9.0.0.20261101T000000Z-wal', 'hatchabot.sqlite.from-v9.0.0.20261101T000000Z-shm',
      'hatchabot.sqlite.from-v9.1.0.20261104T000000Z-wal', 'hatchabot.sqlite.from-v9.1.0.20261104T000000Z-shm']) put(f);
    // One cut off as it was written, by a process that is gone, with its journal; another database's copy; names that only look like one.
    const gone = spawnSync(process.execPath, ['-e', '0']).pid!;
    for (const f of [`hatchabot.sqlite.from-v9.1.0.20261105T000000Z.${gone}.part`, `hatchabot.sqlite.from-v9.1.0.20261105T000000Z.${gone}.part-journal`,
      'other.sqlite.from-v9.0.0.20261001T000000Z', 'hatchabot.sqlite.from-v9.0.0.notatime', 'hatchabot.sqlite.from-v9.0.0.20261001T000000Z.bak']) put(f);
    const dest = copyBeforeSchemaSteps(db, STEPS, { now: NOW, log: () => {} });
    db.close();
    expect(copiesIn(dir)).toEqual([
      'hatchabot.sqlite.from-v9.1.0.20261103T000000Z',
      'hatchabot.sqlite.from-v9.1.0.20261104T000000Z',
      `hatchabot.sqlite.from-v9.1.0.${STAMP}`,
    ]);
    expect(dest).toBe(join(dir, `hatchabot.sqlite.from-v9.1.0.${STAMP}`));
    // The two older copies gone with the files beside one; the .part and its journal gone; the rest as they were.
    expect(readdirSync(dir).filter((f) => f !== 'hatchabot.sqlite-wal' && f !== 'hatchabot.sqlite-shm').sort()).toEqual([
      'hatchabot.sqlite',
      'hatchabot.sqlite.from-v9.0.0.20261001T000000Z.bak',
      'hatchabot.sqlite.from-v9.0.0.notatime',
      'hatchabot.sqlite.from-v9.1.0.20261103T000000Z',
      'hatchabot.sqlite.from-v9.1.0.20261104T000000Z',
      'hatchabot.sqlite.from-v9.1.0.20261104T000000Z-shm',
      'hatchabot.sqlite.from-v9.1.0.20261104T000000Z-wal',
      `hatchabot.sqlite.from-v9.1.0.${STAMP}`,
      'other.sqlite.from-v9.0.0.20261001T000000Z',
    ]);
  });

  it('an older copy it cannot remove is said, and the new copy stands', () => {
    const { dir, db } = notesAt(3);
    for (let i = 1; i <= 3; i++) writeFileSync(join(dir, `hatchabot.sqlite.from-v9.0.0.2026110${i}T000000Z`), 'made-up');
    // The oldest is a folder with something in it: removing it fails.
    const stuck = join(dir, 'hatchabot.sqlite.from-v9.0.0.20261001T000000Z');
    mkdirSync(stuck); writeFileSync(join(stuck, 'x'), 'x');
    const said: string[] = [];
    const dest = copyBeforeSchemaSteps(db, STEPS, { now: NOW, log: (m) => said.push(m) });
    db.close();
    expect(existsSync(dest!)).toBe(true);
    expect(said).toHaveLength(3);
    expect(said[2]).toContain('Could not remove an older copy of the database (the newest 3 are kept): ' + stuck);
    expect(pruneSchemaCopies(join(dir, 'hatchabot.sqlite'))).toHaveLength(1);
  });
});

describe('what the copy reads of the machine (HB-1634)', () => {
  it('its size is the pages in use: a database with much deleted keeps its free pages out of it', () => {
    const { dir, db } = notesAt(3);
    db.exec(`CREATE TABLE scraps (x TEXT)`);
    const put = db.prepare(`INSERT INTO scraps (x) VALUES (?)`);
    db.transaction(() => { for (let i = 0; i < 3000; i++) put.run('y'.repeat(1000) + i); })();
    db.exec(`DELETE FROM scraps`);
    db.pragma('wal_checkpoint(TRUNCATE)');
    expect(statSync(join(dir, 'hatchabot.sqlite')).size).toBeGreaterThan(2 * 1048576);
    expect(Number(db.pragma('freelist_count', { simple: true }))).toBeGreaterThan(700);
    const said: string[] = [];
    copyBeforeSchemaSteps(db, STEPS, { now: NOW, log: (m) => said.push(m), statfs: ROOMY });
    db.close();
    expect(said[0]).toContain('(about 1 MB)');
  });

  it('a folder whose system cannot say how much room it has is copied to: statfs failing, or reporting no blocks at all (some FUSE)', () => {
    const cannotSay = [
      () => { throw Object.assign(new Error('ENOSYS: function not implemented'), { code: 'ENOSYS' }); },
      () => ({ bavail: 0, bsize: 4096, blocks: 0 }),
    ];
    for (const statfs of cannotSay) {
      const { dir, db } = notesAt(3);
      expect(copyBeforeSchemaSteps(db, STEPS, { now: NOW, log: () => {}, statfs })).toBe(join(dir, `hatchabot.sqlite.from-v9.1.0.${STAMP}`));
      db.close();
    }
  });

  it('a quota reached mid-copy (EDQUOT) is a full disk', () => {
    const { dir, db } = notesAt(3);
    const quota = watched(db, [], Object.assign(new Error('EDQUOT: disk quota exceeded, write'), { code: 'EDQUOT' }));
    expect(() => copyBeforeSchemaSteps(quota, STEPS, { now: NOW, log: () => {}, statfs: ROOMY })).toThrow(/Hatchabot is not starting, and has changed nothing in the database\. The disk is full: /);
    expect(readdirSync(dir).filter((f) => f.includes('.from-'))).toEqual([]);
    db.close();
  });

  it('a .part is another opener\'s while its process runs, another user\'s too (EPERM); this process\'s own, or one written before the machine started, is from a try before', () => {
    const { dir, db } = notesAt(3);
    const part = (pid: number, minute: string) => `hatchabot.sqlite.from-v9.1.0.20261204T22${minute}00Z.${pid}.part`;
    // pid 1 runs as another user (EPERM), unless these tests run as root, when it simply runs.
    const other = part(1, '10');
    const own = part(process.pid, '11');
    const beforeBoot = part(process.ppid, '12');
    for (const f of [other, own, beforeBoot]) writeFileSync(join(dir, f), 'made-up');
    utimesSync(join(dir, beforeBoot), new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
    copyBeforeSchemaSteps(db, STEPS, { now: NOW, log: () => {}, statfs: ROOMY });
    db.close();
    expect(readdirSync(dir).filter((f) => f.endsWith('.part'))).toEqual([other]);
    expect(writerRunning(1)).toBe(true);
    expect(writerRunning(process.pid)).toBe(false);
    expect(writerRunning(process.ppid)).toBe(true);
    expect(writerRunning(process.ppid, Date.parse('2000-01-01T00:00:00Z'))).toBe(false);
    expect(writerRunning(spawnSync(process.execPath, ['-e', '0']).pid!)).toBe(false);
  });
});

describe('the marker a start keeps while it copies and runs its steps (<database>.schema-work.<pid>)', () => {
  const MARK = `copy_test_marker`;
  const withStep = (additive: boolean): SchemaStep[] => [...SCHEMA_STEPS, { n: SCHEMA_VERSION + 1, additive, sql: `CREATE TABLE ${MARK} (x INTEGER)` }];
  const fresh = () => {
    const dir = folder();
    const file = join(dir, 'hatchabot.sqlite');
    const first = new Database(file); new Store(first); first.close();
    return { dir, file, marker: `${file}${SCHEMA_WORK_SUFFIX}.${process.pid}` };
  };
  /** The database, reading the marker as the copy starts and as the step runs. */
  const reading = (db: Db, marker: string, at: string[]): Db => new Proxy(db, {
    get(t, k) {
      const now = () => (existsSync(marker) ? readFileSync(marker, 'utf8') : '(none)');
      if (k === 'prepare') return (sql: string) => { if (sql.startsWith('VACUUM INTO')) at.push(`copy: ${now()}`); return t.prepare(sql); };
      if (k === 'exec') return (sql: string) => { if (sql.includes(MARK)) at.push(`step: ${now()}`); return t.exec(sql); };
      const v = Reflect.get(t, k, t) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });

  it('there, with this pid and what it does, from before the room check until the steps are done; then gone', () => {
    const { file, marker } = fresh();
    const at: string[] = [];
    const roomAsked: boolean[] = [];
    const said: boolean[] = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { if (String(m).includes('Saving a copy')) said.push(existsSync(marker)); });
    const db = new Database(file);
    new Store(reading(db, marker, at), withStep(false), { statfs: () => { roomAsked.push(existsSync(marker)); return ROOMY(); } });
    db.close();
    expect(roomAsked).toEqual([true]);
    expect(said).toEqual([true]);
    expect(at).toHaveLength(2);
    expect(at[0]).toMatch(new RegExp(`^copy: pid ${process.pid}\\nsince \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z\\ndoing copying the database before schema step ${SCHEMA_VERSION + 1}\\n$`));
    expect(at[1]).toMatch(new RegExp(`^step: pid ${process.pid}\\nsince .+\\ndoing running the schema steps\\n$`));
    expect(existsSync(marker)).toBe(false);
  });

  it('a start that copies nothing writes none; one whose copy fails, or whose step fails after the copy, removes it', () => {
    const { dir, file, marker } = fresh();
    const db = new Database(file);
    const at: string[] = [];
    new Store(reading(db, marker, at), withStep(true), { statfs: ROOMY });   // an additive step: no copy
    expect(at).toEqual(['step: (none)']);
    expect(existsSync(marker)).toBe(false);
    db.close();
    const db2 = new Database(file);
    expect(() => new Store(db2, [...withStep(true), { n: SCHEMA_VERSION + 2, additive: false, sql: `DROP TABLE ${MARK}` }], { statfs: () => ({ bavail: 1, bsize: 4096, blocks: 1e6 }) })).toThrow(SchemaCopyError);
    db2.close();
    expect(existsSync(marker)).toBe(false);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const db3 = new Database(file);
    const failing = [...withStep(true), { n: SCHEMA_VERSION + 2, additive: false, sql: `INSERT INTO no_such_table VALUES (1)` }];
    expect(() => new Store(db3, failing, { statfs: ROOMY })).toThrow(/no such table/);
    db3.close();
    expect(existsSync(marker)).toBe(false);
    expect(readdirSync(dir).filter((f) => f.includes('.schema-work'))).toEqual([]);
    expect(readdirSync(dir).filter((f) => schemaCopyName(file).test(f))).toHaveLength(1);   // the copy stands
  });

  it('one left by a process that is gone, or written before the machine started, is removed by the next start, with its .tmp; a running one\'s is left', () => {
    const { dir, file } = fresh();
    const named = (pid: number, tmp = false) => `${file}${SCHEMA_WORK_SUFFIX}.${pid}${tmp ? '.tmp' : ''}`;
    const text = (pid: number) => `pid ${pid}\nsince 2026-12-04T22:15:00.000Z\ndoing copying the database before schema step 999\n`;
    const gone = spawnSync(process.execPath, ['-e', '0']).pid!;
    writeFileSync(named(gone), text(gone));
    writeFileSync(named(gone, true), text(gone));
    writeFileSync(named(process.ppid), text(process.ppid));
    writeFileSync(named(1), text(1));   // another user's (EPERM), or root's tests: running
    const before = named(4242);
    writeFileSync(before, text(4242));
    utimesSync(before, new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
    writeFileSync(`${file}${SCHEMA_WORK_SUFFIX}.notes`, 'not a marker');
    const db = new Database(file); new Store(db); db.close();
    expect(readdirSync(dir).filter((f) => f.includes(SCHEMA_WORK_SUFFIX)).sort()).toEqual([
      basename(named(1)), basename(named(process.ppid)), `hatchabot.sqlite${SCHEMA_WORK_SUFFIX}.notes`,
    ].sort());
    expect(readFileSync(named(process.ppid), 'utf8')).toBe(text(process.ppid));
    // And beginSchemaWork alone: nothing due, nothing written.
    const db2 = new Database(file);
    expect(beginSchemaWork(db2, SCHEMA_STEPS)).toBeUndefined();
    db2.close();
    expect(existsSync(named(process.pid))).toBe(false);
  });

  it('a CLI command that copies while the service does: each has its own, and the one that ends first leaves the other\'s', () => {
    const { file, marker } = fresh();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // The service, busy from before: another running process (this test's runner).
    const service = `${file}${SCHEMA_WORK_SUFFIX}.${process.ppid}`;
    const serviceText = `pid ${process.ppid}\nsince 2026-12-05T10:00:00.000Z\ndoing copying the database before schema step ${SCHEMA_VERSION + 1}\n`;
    writeFileSync(service, serviceText);
    const at: string[] = [];
    const both: boolean[] = [];
    const db = new Database(file);
    const seen = new Proxy(db, {
      get(t, k) {
        if (k === 'prepare') return (sql: string) => { if (sql.startsWith('VACUUM INTO')) both.push(existsSync(marker) && existsSync(service)); return t.prepare(sql); };
        const v = Reflect.get(t, k, t) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    new Store(seen, withStep(false), { statfs: ROOMY });   // this process, the CLI, ends first
    db.close();
    expect(both).toEqual([true]);
    expect(at).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(service, 'utf8')).toBe(serviceText);
  });
});

describe('safety copy planning for a restored SQL ledger (HB-1871)', () => {
  const noRoom = () => ({ bavail: 0, blocks: 1000, bsize: 4096 });
  it('a current disk-backed ledger repairs its header even with no room for a copy', () => {
    const dir = folder(), db = new Database(join(dir, 'hatchabot.sqlite'));
    try {
      new Store(db);
      db.pragma('user_version = 0');
      const statfs = vi.fn(noRoom);
      new Store(db, SCHEMA_STEPS, { statfs });
      expect(version(db)).toBe(SCHEMA_VERSION);
      expect(statfs).not.toHaveBeenCalled();
      expect(copiesIn(dir)).toEqual([]);
    } finally { db.close(); }
  });
  it('a refused copy before step 124 leaves the disk-backed header and ledger intact', () => {
    const dir = folder(), db = new Database(join(dir, 'hatchabot.sqlite'));
    try {
      new Store(db, SCHEMA_STEPS.slice(0, 123));
      db.exec('DROP TABLE public_cleanup; DROP TABLE console_image_digests; DROP TABLE adoption_recovery; DROP TABLE move_cancellations; DROP TABLE move_offers; DROP TABLE move_request_leases; DROP TABLE adopt_task_routes; DROP TABLE member_access_intents; DROP TABLE member_unlink_epochs; DROP TABLE data_source_removed');
      db.pragma('user_version = 0');
      const before = db.serialize();
      expect(() => new Store(db, SCHEMA_STEPS, { statfs: noRoom })).toThrow(SchemaCopyError);
      expect(db.serialize().equals(before)).toBe(true);
      expect(version(db)).toBe(0);
      expect(copiesIn(dir)).toEqual([]);
      new Store(db, SCHEMA_STEPS, { statfs: ROOMY });
      expect(version(db)).toBe(SCHEMA_VERSION);
      const copy = new Database(join(dir, copiesIn(dir)[0]!), { readonly: true });
      try {
        expect(version(copy)).toBe(0);
        expect(copy.prepare('SELECT MAX(step) FROM schema_steps').pluck().get()).toBe(123);
      } finally { copy.close(); }
    } finally { db.close(); }
  });
});

describe('the start: Store copies before its steps, and runs none when it cannot', () => {
  const MARK = `copy_test_marker`;
  const withStep = (additive: boolean): SchemaStep[] => [...SCHEMA_STEPS, { n: SCHEMA_VERSION + 1, additive, sql: `CREATE TABLE ${MARK} (x INTEGER)` }];

  it('a release with a step due that is not additive: the copy first, at this release\'s number, then the step', () => {
    const dir = folder();
    const file = join(dir, 'hatchabot.sqlite');
    const first = new Database(file); new Store(first); first.close();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const db = new Database(file);
    new Store(db, withStep(false), { statfs: ROOMY });
    expect(version(db)).toBe(SCHEMA_VERSION + 1);
    expect(tables(db)).toContain(MARK);
    db.close();
    const copies = copiesIn(dir);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(new RegExp(`^hatchabot\\.sqlite\\.from-v${APP_VERSION.replace(/\./g, '\\.')}\\.\\d{8}T\\d{6}Z$`));
    expect(log.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('[store] Schema step'))).toHaveLength(1);
    const copy = new Database(join(dir, copies[0]!), { readonly: true });
    expect(version(copy)).toBe(SCHEMA_VERSION);
    expect(tables(copy)).not.toContain(MARK);
    copy.close();
    // An additive step: no copy.
    const db2 = new Database(file);
    new Store(db2, [...withStep(false), { n: SCHEMA_VERSION + 2, additive: true, sql: `ALTER TABLE ${MARK} ADD COLUMN y TEXT` }], { statfs: ROOMY });
    db2.close();
    expect(copiesIn(dir)).toHaveLength(1);
  });

  it('the copy is the database as it was before Store touched it: a table Store makes is not in it yet, and the pairing move has not run', () => {
    const dir = folder();
    const file = join(dir, 'hatchabot.sqlite');
    const first = new Database(file); new Store(first);
    // As an older release left it: without a table this one makes, and an open window in the old table, which this start moves.
    first.exec(`DROP TABLE first_account`);
    first.prepare(`INSERT INTO pairing_window (agent_id, until, opened_for, expect) VALUES ('agent-mango', '2026-12-05T00:00:00Z', 'owner', NULL)`).run();
    first.close();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const db = new Database(file);
    new Store(db, withStep(false), { statfs: ROOMY });
    expect(tables(db)).toContain('first_account');
    expect(db.prepare(`SELECT count(*) AS n FROM pairing_window`).get()).toEqual({ n: 0 });
    expect(db.prepare(`SELECT agent_id, seat FROM pairing_windows`).all()).toEqual([{ agent_id: 'agent-mango', seat: 'telegram:owner' }]);
    db.close();
    const copies = copiesIn(dir);
    expect(copies).toHaveLength(1);
    const copy = new Database(join(dir, copies[0]!), { readonly: true });
    expect(tables(copy)).not.toContain('first_account');
    expect(copy.prepare(`SELECT agent_id FROM pairing_window`).all()).toEqual([{ agent_id: 'agent-mango' }]);
    expect(copy.prepare(`SELECT count(*) AS n FROM pairing_windows`).get()).toEqual({ n: 0 });
    copy.close();
  });

  it('the copy not made: no step runs and Store reports why startup failed', () => {
    const dir = folder();
    const file = join(dir, 'hatchabot.sqlite');
    const first = new Database(file); new Store(first); first.close();
    const db = new Database(file);
    expect(version(db)).toBe(SCHEMA_VERSION);   // its WAL files are open: the folder can be closed to new files
    chmodSync(dir, 0o555);
    let thrown: unknown;
    try { new Store(db, withStep(false), { statfs: ROOMY }); } catch (e) { thrown = e; }
    chmodSync(dir, 0o755);
    expect(thrown).toBeInstanceOf(SchemaCopyError);
    expect((thrown as Error).message).toContain(`Could not save a copy of ${file} before schema step ${SCHEMA_VERSION + 1}, which changes it in a way a release before this one cannot read: `);
    expect((thrown as Error).message).toContain('Hatchabot is not starting, and has changed nothing in the database.');
    expect(version(db)).toBe(SCHEMA_VERSION);
    expect(tables(db)).not.toContain(MARK);
    db.close();
    expect(copiesIn(dir)).toEqual([]);
  });
});
