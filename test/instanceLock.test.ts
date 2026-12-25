import { gate } from './support/patchWorld.js';
import { currentShutdown } from '../src/util/appShutdown.js';
import { registerInstallSignIn } from '../src/api/routes.js';
import Fastify from 'fastify';
import { installErrorHandler } from '../src/api/errorHandler.js';
import { registerAdoptionAdmission } from '../src/api/appShutdown.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathEntry, scriptEnv } from './helpers/scriptEnv.js';
import { holdInstanceLock, InstanceLockedError, InstanceLockUnwritableError, userName } from '../src/store/instanceLock.js';

// One server process per database (HB-1436): a second one's start swept the
// first's secrets in flight. Each test has its own folder; a child process
// that holds the lock is a stand-in for the other server.

// access() that says yes to every path, for a handle SQLite opened read only
// while the path's check said it could be written (a file swapped between
// the two, an odd mount; HB-1443). Only this file's import of node:fs.
const access = vi.hoisted(() => ({ alwaysWritable: false }));
vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>();
  return { ...real, accessSync: (...a: Parameters<typeof real.accessSync>) => (access.alwaysWritable ? undefined : real.accessSync(...a)) };
});

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const dbIn = () => { const d = mkdtempSync(join(tmpdir(), 'hb-lock-')); dirs.push(d); return join(d, 'hatchabot.sqlite'); };

/** Another process holding the lock on `db`; it lets go after `exitAfterMs`, or holds until killed. */
async function otherServer(db: string, exitAfterMs?: number): Promise<ChildProcess> {
  // The handle kept, as src/index.ts keeps it: one dropped could be collected, closing the lock with it.
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'hb-lock-child-'))), bin = join(cwd, 'bin');
  dirs.push(cwd);
  mkdirSync(bin, { recursive: true });
  const path = pathEntry(bin);
  const code = `import { holdInstanceLock } from ${JSON.stringify(new URL('../src/store/instanceLock.ts', import.meta.url).href)};
if (process.cwd() !== process.env.HOME || process.env.NODE_OPTIONS || process.env.PATH !== ${JSON.stringify(path)} || process.env.GIT_CONFIG_KEY_0 !== 'core.hooksPath') throw Error('lock fixture needs its isolated script environment');
globalThis.heldLock = holdInstanceLock(${JSON.stringify(db)}, 0);
process.stdout.write('held\\n');
${exitAfterMs === undefined ? 'setInterval(() => {}, 60_000);' : `setTimeout(() => process.exit(0), ${exitAfterMs});`}`;
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', code], { cwd, env: scriptEnv(cwd, path), stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let err = '';
  child.stderr!.on('data', (b) => { err += String(b); });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (b) => { if (String(b).includes('held')) resolve(); });
    child.once('exit', (c) => reject(new Error(`the other process ended (${c}) before it held the lock: ${err}`)));
  });
  return child;
}
const ended = (c: ChildProcess) => new Promise<void>((r) => { if (c.exitCode !== null || c.signalCode !== null) r(); else c.once('exit', () => r()); });

describe('one server process per database (HB-1436)', () => {
  it('a second holder in this process is refused, with a message that says what to do; once let go it can be taken', () => {
    const db = dbIn();
    const first = holdInstanceLock(db, 0);
    expect(first.path).toBe(`${join(realpathSync(dirname(db)), basename(db))}.lock`);
    let refused: unknown;
    try { holdInstanceLock(db, 0); } catch (err) { refused = err; }
    expect(refused).toBeInstanceOf(InstanceLockedError);
    expect((refused as Error).message).toBe(
      `Another Hatchabot server is already running on this database (${db}), so this one did not start: ` +
      'two at once undo each other\'s work. Stop the other one first, or give this one a database of its own (HATCHABOT_DB).',
    );
    first.release();
    holdInstanceLock(db, 0).release();
  });

  it('another live process holding it refuses this one; another database is not held', async () => {
    const db = dbIn();
    await otherServer(db);
    expect(() => holdInstanceLock(db, 0)).toThrow(InstanceLockedError);
    holdInstanceLock(dbIn(), 0).release();
  }, 60_000);

  it('a separate connection can write while serving and gets a retryable answer for offline adoption', async () => {
    const path = dbIn(), db = new Database(path), serving = new Store(db), app = Fastify();
    installErrorHandler(app);
    registerAdoptionAdmission(app, serving);
    const other = new Store(new Database(path));
    app.post('/handover', async () => other.adoptLocalOwnerData('user-garden'));
    try {
      other.insertHost({ id: 'local', ownerId: 'dev-owner', kind: 'local', provider: 'mock', name: 'House', settings: {}, createdAt: 'now' });
      const refused = await app.inject({ method: 'POST', url: '/handover' });
      expect(refused.statusCode).toBe(503);
      expect(refused.json()).toEqual({ error: 'Another Hatchabot service is using this database. Use the running service or stop it before trying again.' });
      expect(serving.localHostOwnerId()).toBe('dev-owner');
      await app.close();
      expect(other.adoptLocalOwnerData('user-garden').adopted).toBeGreaterThan(0);
    } finally { await app.close(); other.rawDb().close(); db.close(); }
  });

  it('offline adoption refuses a live service and succeeds after a killed service releases the lock', async () => {
    const path = dbIn(), db = new Database(path);
    const store = new Store(db);
    store.insertHost({ id: 'local', ownerId: 'dev-owner', kind: 'local', provider: 'mock', name: 'House', settings: {}, createdAt: 'now' });
    const running = await otherServer(path);
    try {
      expect(() => store.adoptLocalOwnerData('user-garden')).toThrow(InstanceLockedError);
      expect(store.localHostOwnerId()).toBe('dev-owner');
      running.kill('SIGKILL');
      await ended(running);
      expect(store.adoptLocalOwnerData('user-garden').adopted).toBeGreaterThan(0);
      expect(store.localHostOwnerId()).toBe('user-garden');
    } finally { db.close(); }
  }, 60_000);

  it('a lock left by a process that was killed does not stop the next start', async () => {
    const db = dbIn();
    const other = await otherServer(db);
    other.kill('SIGKILL');
    await ended(other);
    // The file is still there, empty, and nothing beside it reads as a database.
    expect(existsSync(`${db}.lock`)).toBe(true);
    expect(statSync(`${db}.lock`).size).toBe(0);
    expect(readdirSync(join(db, '..')).sort()).toEqual(['hatchabot.sqlite.lock']);
    holdInstanceLock(db, 0).release();
  }, 60_000);

  it('a start waits for a process that is ending (a restart) rather than refusing at once', async () => {
    const db = dbIn();
    await otherServer(db, 1_000);
    const t = Date.now();
    holdInstanceLock(db, 20_000).release();
    expect(Date.now() - t).toBeGreaterThan(100);
  }, 60_000);

  it('a database reached through a link, or through a linked folder, finds the one lock its real place has', async () => {
    const db = dbIn();
    writeFileSync(db, '');
    // The old place left a link to the moved database (scripts/migrate-rename-host.sh).
    const old = join(dbIn(), '..', 'old.sqlite');
    symlinkSync(db, old);
    await otherServer(db);
    expect(() => holdInstanceLock(old, 0)).toThrow(InstanceLockedError);
    // A folder linked to the database's folder, with the database not made yet.
    const moved = join(dbIn(), '..', 'data');
    mkdirSync(moved);
    const linked = join(dbIn(), '..', 'data-link');
    symlinkSync(moved, linked);
    await otherServer(join(moved, 'hatchabot.sqlite'));
    expect(() => holdInstanceLock(join(linked, 'hatchabot.sqlite'), 0)).toThrow(InstanceLockedError);
    // The lock is beside the real database, none beside the link.
    expect(existsSync(`${old}.lock`)).toBe(false);
    expect(existsSync(`${db}.lock`)).toBe(true);
  }, 60_000);

  // SQLite opens a lock file it cannot write read only, without a word, and
  // its exclusive lock then holds nothing: two such servers both started.
  // Root writes any file, so this runs only as another user.
  it.skipIf(process.getuid?.() === 0)('a lock file it cannot write is refused, not held for nothing, and the message says how to mend it', () => {
    const db = dbIn();
    writeFileSync(`${db}.lock`, '');
    chmodSync(`${db}.lock`, 0o444);
    let refused: unknown;
    try { holdInstanceLock(db, 0).release(); } catch (err) { refused = err; }
    expect(refused).toBeInstanceOf(InstanceLockUnwritableError);
    expect((refused as Error).message).toBe(
      `Hatchabot cannot write its lock file (${db}.lock), so this one did not start: without the lock, ` +
      'a second server could run on this database unnoticed. ' +
      `The file is yours but read only. Make it writable (chmod u+w ${db}.lock), or, once no Hatchabot server is running, remove it.`,
    );
    // Made writable again, it is taken as before.
    chmodSync(`${db}.lock`, 0o644);
    holdInstanceLock(db, 0).release();
  });

  it('a lock file of another user\'s (a server once started with sudo) is named as theirs, with the fix', () => {
    expect(new InstanceLockUnwritableError('/data/hatchabot.sqlite.lock', { kind: 'other', name: 'root' }).message).toBe(
      'Hatchabot cannot write its lock file (/data/hatchabot.sqlite.lock), so this one did not start: without the lock, ' +
      'a second server could run on this database unnoticed. ' +
      'The file belongs to root, perhaps left by a server started with sudo. Make it yours (sudo chown $(id -un) /data/hatchabot.sqlite.lock), ' +
      'or, once no Hatchabot server is running, remove it.',
    );
    expect(new InstanceLockUnwritableError('/data/hatchabot.sqlite.lock', { kind: 'disk', code: 'EROFS' }).message).toBe(
      'Hatchabot cannot write its lock file (/data/hatchabot.sqlite.lock), so this one did not start: without the lock, ' +
      'a second server could run on this database unnoticed. ' +
      'It cannot be changed here (EROFS): the disk or folder may be read only. Start the server where its database can be written.',
    );
    const passwd = join(dbIn(), '..', 'passwd');
    writeFileSync(passwd, 'root:x:0:0::/root:/bin/sh\nrivergate:x:1234:1234::/home/rivergate:/bin/sh\n');
    expect(userName(0, passwd)).toBe('root');
    expect(userName(1234, passwd)).toBe('rivergate');
    expect(userName(4321, passwd)).toBe('user id 4321');
    expect(userName(4321, join(passwd, 'none'))).toBe('user id 4321');
  });

  it('a link to a database not made yet finds the lock beside where it leads, as a start by the database\'s own path does once it is made (HB-1443)', () => {
    const moved = join(dbIn(), '..', 'moved');
    mkdirSync(moved);
    const db = join(moved, 'hatchabot.sqlite');
    const old = join(dbIn(), '..', 'old.sqlite');
    symlinkSync(db, old);
    const first = holdInstanceLock(old, 0);
    expect(first.path).toBe(`${join(realpathSync(moved), 'hatchabot.sqlite')}.lock`);
    // SQLite makes the database where the link leads.
    writeFileSync(db, '');
    expect(() => holdInstanceLock(db, 0)).toThrow(InstanceLockedError);
    expect(() => holdInstanceLock(old, 0)).toThrow(InstanceLockedError);
    expect(existsSync(`${old}.lock`)).toBe(false);
    first.release();
  });

  it('a link in a linked folder is read from the folder it leads to, as the system reads it (review of HB-1443)', () => {
    const x = join(dbIn(), '..', 'x');
    mkdirSync(join(x, 'real'), { recursive: true });
    const linkdir = join(x, '..', 'linkdir');
    symlinkSync(join(x, 'real'), linkdir);
    // linkdir/hatchabot.sqlite → ../moved/hatchabot.sqlite: x/moved, not beside linkdir.
    symlinkSync(join('..', 'moved', 'hatchabot.sqlite'), join(linkdir, 'hatchabot.sqlite'));
    const db = join(linkdir, 'hatchabot.sqlite');
    let refused: unknown;
    try { holdInstanceLock(db, 0).release(); } catch (err) { refused = err; }
    // x/moved is not made yet: said plainly, naming the folder the system would use.
    expect(refused).toBeInstanceOf(InstanceLockUnwritableError);
    expect((refused as Error).message).toBe(
      `Hatchabot cannot write its lock file (${join(realpathSync(x), 'moved', 'hatchabot.sqlite')}.lock), so this one did not start: without the lock, ` +
      'a second server could run on this database unnoticed. ' +
      `The folder it goes in (${join(realpathSync(x), 'moved')}) is not there: a link on the way to the database leads to a folder that does not exist. ` +
      'Make that folder, or set HATCHABOT_DB to where the database is.',
    );
    expect(existsSync(join(x, '..', 'moved'))).toBe(false);
    // Made, the lock is beside the database SQLite makes there.
    mkdirSync(join(x, 'moved'));
    const first = holdInstanceLock(db, 0);
    expect(first.path).toBe(`${join(realpathSync(x), 'moved', 'hatchabot.sqlite')}.lock`);
    writeFileSync(join(x, 'moved', 'hatchabot.sqlite'), '');
    expect(() => holdInstanceLock(join(x, 'moved', 'hatchabot.sqlite'), 0)).toThrow(InstanceLockedError);
    first.release();
  });

  it.skipIf(process.getuid?.() === 0)('a folder that is there but that this user may not look in is not said to be missing (review of HB-1443)', () => {
    const locked = join(dbIn(), '..', 'locked');
    mkdirSync(join(locked, 'data'), { recursive: true });
    const db = join(locked, 'data', 'hatchabot.sqlite');
    chmodSync(locked, 0o600);
    let refused: unknown;
    try { holdInstanceLock(db, 0).release(); } catch (err) { refused = err; } finally { chmodSync(locked, 0o755); }
    expect(refused).toBeInstanceOf(InstanceLockUnwritableError);
    expect((refused as Error).message).toBe(
      `Hatchabot cannot write its lock file (${db}.lock), so this one did not start: without the lock, ` +
      'a second server could run on this database unnoticed. ' +
      `Hatchabot cannot look in ${join(locked, 'data')} (EACCES): this user may not open one of the folders on the way to it (its x permission; ls -ld each one). ` +
      'Give this user that access, or set HATCHABOT_DB to where the database is.',
    );
    expect(() => holdInstanceLock(db, 0).release()).not.toThrow();
  });

  it.skipIf(process.getuid?.() === 0)('a handle SQLite opened read only is refused although access() says the file can be written (HB-1443)', () => {
    const db = dbIn();
    writeFileSync(`${db}.lock`, '');
    chmodSync(`${db}.lock`, 0o444);
    access.alwaysWritable = true;
    let refused: unknown;
    try { holdInstanceLock(db, 0).release(); } catch (err) { refused = err; } finally { access.alwaysWritable = false; }
    expect(refused).toBeInstanceOf(InstanceLockUnwritableError);
    expect((refused as Error).message).toMatch(/^Hatchabot cannot write its lock file \(.*\), so this one did not start: .* It cannot be changed here \(SQLITE_READONLY\): the disk or folder may be read only\./);
    // The file stays empty, and taken writable it holds as before.
    expect(statSync(`${db}.lock`).size).toBe(0);
    chmodSync(`${db}.lock`, 0o644);
    const held = holdInstanceLock(db, 0);
    expect(statSync(`${db}.lock`).size).toBe(0);
    expect(() => holdInstanceLock(db, 0)).toThrow(InstanceLockedError);
    held.release();
  });

  it.skipIf(process.getuid?.() === 0)('a folder the lock file cannot be made in is said in plain words, not as SQLite\'s error (HB-1443)', () => {
    const db = dbIn();
    chmodSync(dirname(db), 0o555);
    let refused: unknown;
    try { holdInstanceLock(db, 0).release(); } catch (err) { refused = err; } finally { chmodSync(dirname(db), 0o755); }
    expect(refused).toBeInstanceOf(InstanceLockUnwritableError);
    expect((refused as Error).message).toBe(
      `Hatchabot cannot write its lock file (${join(realpathSync(dirname(db)), basename(db))}.lock), so this one did not start: without the lock, ` +
      'a second server could run on this database unnoticed. ' +
      'It cannot be changed here (SQLITE_CANTOPEN): the disk or folder may be read only. Start the server where its database can be written.',
    );
  });
});

it('serving leases validate the live database, share its barrier and survive the original handle being released', async () => {
  const path = dbIn(), db = new Database(path), wrong = new Database(dbIn());
  const lock = holdInstanceLock(path, 0);
  const { AppShutdown } = await import('../src/util/appShutdown.js');
  try {
    expect(() => new Store(wrong, undefined, { instanceLock: lock })).toThrow(/another database/);
    const store = new Store(db, undefined, { instanceLock: lock });
    const other = new Store(db, undefined, { instanceLock: lock });
    const work = new AppShutdown(() => {});
    work.adoption = store.adoption;
    await work.request(async () => expect(() => other.adoptLocalOwnerData('account-next')).toThrow(/handover is busy/));
    const release = store.holdServingLock();
    try {
      lock.release();
      expect(() => holdInstanceLock(path, 0)).toThrow(InstanceLockedError);
      expect(() => new Store(db, undefined, { instanceLock: lock })).toThrow(/released/);
    } finally { release(); }
    holdInstanceLock(path, 0).release();
  } finally { lock.release(); db.close(); wrong.close(); }
});

it('a host can wrap just exec and open two Stores on its SQLite handle', () => {
  const db = new Database(':memory:');
  const seen: string[] = [];
  const proxy = new Proxy(db, {
    get(target, key, receiver) {
      if (key === 'exec') return (sql: string) => { seen.push(sql); return target.exec(sql); };
      return Reflect.get(target, key, receiver);
    },
  });
  try {
    new Store(proxy);
    const fenced = db.exec;
    new Store(db);
    expect(db.exec).toBe(fenced);
    seen.length = 0;
    // Run once through the fence and the native method: a second run would throw "already exists".
    proxy.exec('CREATE TABLE observed (value INTEGER)');
    expect(seen).toEqual(['CREATE TABLE observed (value INTEGER)']);
    expect(db.prepare(`SELECT count(*) FROM sqlite_master WHERE name = 'observed'`).pluck().get()).toBe(1);
  } finally { db.close(); }
});

it('a timed-out shutdown lets the replacement serve and fences the old reply and database write', async () => {
  const path = dbIn(), db = new Database(path), store = new Store(db);
  const { default: Fastify } = await import('fastify');
  const { installAppShutdown, registerAdoptionAdmission } = await import('../src/api/appShutdown.js');
  const statement = db.prepare('INSERT INTO owner_prefs (owner_id, key, value, updated_at) VALUES (?, ?, ?, 1)');
  const app = Fastify(), shutdown = installAppShutdown(app, 20);
  registerAdoptionAdmission(app, store);
  const latch = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  };
  const entered = latch(), resume = latch(), attempted = latch();
  const sibling = new Store(db);
  let writeError: unknown;
  app.get('/held', {
    onSend: async (_req, _reply, payload) => {
      const rows = db.prepare('SELECT name FROM sqlite_schema').iterate();
      rows.next();
      entered.resolve();
      try { await resume.promise; } finally { rows.return?.(); }
      try { statement.run('fixture', 'late', 'old'); } catch { /* also checked on the replacement */ }
      try { store.setOwnerPref('fixture', 'ownBotsOnly', '0'); } catch (err) { writeError = err; }
      attempted.resolve();
      return payload;
    },
  }, async () => 'old response');
  const response = app.inject('/held').then(r => r.body, (err: Error) => err);
  try {
    await entered.promise;
    expect(() => holdInstanceLock(path, 0)).toThrow(InstanceLockedError);
    await shutdown.stop();
    const nextLock = holdInstanceLock(path, 0);
    const nextDb = new Database(path);
    try {
      const replacement = new Store(nextDb, undefined, { instanceLock: nextLock });
      replacement.setOwnerPref('fixture', 'ownBotsOnly', '1');
      resume.resolve();
      await attempted.promise;
      expect(writeError).toBeInstanceOf(Error);
      expect(nextDb.prepare("SELECT * FROM owner_prefs WHERE key = 'late'").all()).toEqual([]);
      sibling.setOwnerPref('fixture-sibling', 'ownBotsOnly', '1');
      expect(sibling.getOwnerPref('fixture-sibling', 'ownBotsOnly')).toBe('1');
      expect(replacement.getOwnerPref('fixture', 'ownBotsOnly')).toBe('1');
      expect(await response).toMatchObject({ code: 'ABORT_ERR' });
    } finally { nextDb.close(); nextLock.release(); }
  } finally { resume.resolve(); await response; await app.close(); if (db.open) db.close(); }
});

it('standalone work that drains before the deadline keeps its connection and lock through the write', async () => {
  const path = dbIn(), db = new Database(path), store = new Store(db);
  const { default: Fastify } = await import('fastify');
  const { installAppShutdown, registerAdoptionAdmission } = await import('../src/api/appShutdown.js');
  const app = Fastify(), shutdown = installAppShutdown(app);
  registerAdoptionAdmission(app, store);
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const write = store.adoption.exclusive(async () => {
    await held;
    store.setOwnerPref('fixture', 'ownBotsOnly', '1');
  });
  const stop = shutdown.stop();
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(() => holdInstanceLock(path, 0)).toThrow(InstanceLockedError);
    finish();
    await Promise.all([stop, write]);
    holdInstanceLock(path, 0).release();
    expect(store.getOwnerPref('fixture', 'ownBotsOnly')).toBe('1');
  } finally { finish(); await stop; await app.close(); db.close(); }
});

it('closing a listening standalone sign-in releases its database while a response is held', async () => {
  const path = dbIn(), db = new Database(path), app = Fastify();
  const entered = gate(), resume = gate();
  try {
    await registerInstallSignIn(app, { store: new Store(db), mode: 'password', secret: Buffer.alloc(32, 7) });
    app.get('/held', async () => {
      Object.defineProperty(currentShutdown()!, 'deadlineMs', { value: 30 });
      entered.reach(); await resume.held;
      return 'late';
    });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const response = fetch(url + '/held').then(r => r.text(), () => 'disconnected');
    await entered.reached;
    const stopped = app.close();
    await vi.waitFor(() => holdInstanceLock(path, 0).release(), { timeout: 5_000 });
    expect(await response).toBe('disconnected');
    await stopped;
  } finally { resume.open(); await app.close(); db.close(); }
});

it('a standalone handover still waiting at the deadline cannot write after a replacement starts', async () => {
  const db = new Database(dbIn()), store = new Store(db), app = Fastify();
  const { installAppShutdown, registerAdoptionAdmission } = await import('../src/api/appShutdown.js');
  const shutdown = installAppShutdown(app, 20);
  registerAdoptionAdmission(app, store);
  const held = gate();
  const handover = store.adoption.exclusive(async () => {
    await held.held;
    store.setOwnerPref('fixture', 'ownBotsOnly', '0');
  });
  try {
    await shutdown.stop();
    const replacement = new Database(db.name), next = new Store(replacement);
    try {
      const release = next.holdServingLock();
      try {
        next.setOwnerPref('fixture', 'ownBotsOnly', '1');
        held.open();
        await expect(handover).rejects.toMatchObject({ name: 'AbortError' });
        expect(next.getOwnerPref('fixture', 'ownBotsOnly')).toBe('1');
      } finally { release(); }
    } finally { replacement.close(); }
  } finally { held.open(); await Promise.resolve(handover).catch(() => {}); await app.close(); db.close(); }
});

it('a stopped in-memory mount leaves its sibling connection usable', async () => {
  const db = new Database(':memory:'), store = new Store(db);
  const first = Fastify(), other = Fastify(), held = gate();
  const { installAppShutdown, registerAdoptionAdmission } = await import('../src/api/appShutdown.js');
  const shutdown = installAppShutdown(first, 20);
  registerAdoptionAdmission(first, store);
  registerAdoptionAdmission(other, store);
  other.post('/sibling', async () => {
    store.setOwnerPref('fixture', 'ownBotsOnly', '1');
    return store.getOwnerPref('fixture', 'ownBotsOnly');
  });
  const write = store.adoption.reader(async () => {
    await held.held;
    store.setOwnerPref('fixture', 'ownBotsOnly', '0');
  });
  try {
    await shutdown.stop();
    expect((await other.inject({ method: 'POST', url: '/sibling' })).body).toBe('1');
    held.open();
    await expect(write).rejects.toMatchObject({ name: 'AbortError' });
    expect(store.getOwnerPref('fixture', 'ownBotsOnly')).toBe('1');
  } finally { held.open(); await write.catch(() => {}); await first.close(); await other.close(); if (db.open) db.close(); }
});

it.each(['verifier', 'partial routes'])('a failed standalone sign-in releases its lease and disables its routes (%s)', async failure => {
  const path = dbIn(), db = new Database(path), app = Fastify(), replacement = Fastify();
  app.get('/host', async () => 'host');
  if (failure === 'partial routes') app.addHook('onRoute', r => {
    if (r.url === '/v1/login') throw Error('fixture registration failure');
  });
  const opts = { store: new Store(db), secret: Buffer.alloc(32, 3) };
  try {
    await expect(registerInstallSignIn(app, { ...opts, mode: failure === 'verifier' ? 'identity' : 'accounts', env: {} })).rejects.toThrow();
    await registerInstallSignIn(failure === 'verifier' ? app : replacement, { ...opts, mode: failure === 'verifier' ? 'password' : 'accounts' });
    expect((await app.inject('/host')).body).toBe('host');
    if (failure === 'partial routes') {
      const refused = await app.inject({ method: 'POST', url: '/v1/second-factor/challenge' });
      expect(refused.statusCode).toBe(503);
    }
  } finally { await app.close(); await replacement.close(); db.close(); }
});
