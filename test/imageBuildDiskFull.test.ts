import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { DERIVED_HERE } from '../src/domain/types.js';
import { createRuntimeImages, type RuntimeImages } from '../src/orchestrator/machines/runtimeImages.js';
import { Store } from '../src/store/store.js';
import { withQuietOperations } from './helpers/quietOperations.js';
import { until } from './helpers/until.js';

/**
 * An image build is what fills a disk. One that ends while the database
 * refuses every write ("database or disk is full", SQLite's own words here)
 * was a rejection nobody handled, and Node ends the whole server on one; and
 * its record stayed BUILDING, which refuses its Rebuild and its Delete until
 * a restart (HB-0374).
 */
const BASE = 'hatchabot-runtime:latest', TAG = 'hatchabot-runtime:derived-media', OWNER = 'user-owner';
const FULL = 'database or disk is full';

let db: Database.Database, store: Store, images: RuntimeImages;
let end: ((res: { ok: boolean; error?: string } | Error) => void) | undefined;
let told: string[], logged: string[], unhandled: string[], mute: boolean;
const note = (err: unknown) => { unhandled.push(String((err as Error)?.message ?? err)); };

const start = () => createRuntimeImages({
  ...withQuietOperations(store), providerFor: () => { throw new Error('no machine in this test'); }, defaultBase: BASE, dataDir: ':unused:',
  // Whom to tell is read from the same database.
  notify: (_owner, body) => { if (mute) throw new Error('disk I/O error'); told.push(body); return Promise.resolve(); },
  log: { info: () => {}, error: (detail, msg) => { logged.push(`${msg}: ${(detail.err as Error)?.message}`); } },
  // As a real build ends: a good one says so as its image takes its tag, then again once its log has closed.
  buildImage: (opts) => new Promise((resolve, reject) => { end = (res) => { if (res instanceof Error) return reject(res); if (res.ok) opts.onOutcome?.(res); resolve(res); }; }),
});

/** From here no write of a derived image's record fits (on an install, none at all); the answer makes room again. */
function fillDisk(): () => void {
  // The trigger asks for the room an install's write-ahead log would.
  db.exec('CREATE TABLE room (b); CREATE TRIGGER needs_room AFTER UPDATE ON derived_images BEGIN INSERT INTO room VALUES (zeroblob(65536)); END');
  db.pragma(`max_page_count = ${db.pragma('page_count', { simple: true })}`);
  expect(() => store.setDerivedImageStatus('media', 'FAILED', 'x')).toThrow(FULL);
  return () => { db.pragma('max_page_count = 1000000'); };
}
const refused = () => until('the write to be refused', () => logged.some((l) => l.includes(FULL)) || unhandled.length);
const ended = () => until('the build to be over', () => !images.isBuilding('media'));

beforeEach(() => {
  db = new Database(':memory:'); store = new Store(db);
  end = undefined; told = []; logged = []; unhandled = []; mute = false;
  images = start();
  process.on('unhandledRejection', note);
  // The waits between two tries are the test's to pass.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => { vi.useRealTimers(); process.off('unhandledRejection', note); images.stop(); });

describe('an image build that ends while the disk is full (HB-0374)', () => {
  it.each([
    ['a failed one', { ok: false, error: "E: You don't have enough free space in /var/cache/apt/archives/." }, 'FAILED', "E: You don't have enough free space in /var/cache/apt/archives/."],
    ['one that could not be run', new Error('spawn docker ENOSPC'), 'FAILED', 'spawn docker ENOSPC'],
    ['a good one', { ok: true }, 'READY', undefined],
  ])('%s: the server goes on, and its record says how it ended, and its owner is told, once there is room', async (_which, res, status, error) => {
    images.buildDerived({ name: 'media', tag: TAG, base: BASE, dockerfile: 'RUN true', createdBy: OWNER });
    await until('the build to start', () => end);
    const makeRoom = fillDisk();
    end!(res);
    await refused();
    expect(unhandled, 'nothing may end the server').toEqual([]);
    // Two tries later the disk is still full.
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(store.getDerivedImage('media')!.status).toBe('BUILDING');
    expect(told, 'nobody is told before it is written').toEqual([]);
    expect(logged.filter((l) => l.includes(FULL)), 'said once, not at each try').toHaveLength(1);

    makeRoom();
    await vi.advanceTimersByTimeAsync(4_000);
    await ended();
    expect(store.getDerivedImage('media')).toMatchObject({ status, ...(error ? { error } : {}) });
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(status === 'READY' ? 'finished building' : error);
    expect(unhandled).toEqual([]);
  });

  it("a Rebuild here of a runner's image that succeeds is this machine's once there is room, not said to be before", async () => {
    store.upsertDerivedImage({ name: 'media', tag: TAG, base: BASE, dockerfile: 'RUN true', createdBy: OWNER, machine: 'runner' });
    store.setDerivedImageStatus('media', 'READY', null);
    images.buildDerived({ name: 'media', tag: TAG, base: BASE, dockerfile: 'RUN echo two', createdBy: OWNER });
    await until('the build to start', () => end);
    const makeRoom = fillDisk();
    end!({ ok: true });
    await refused();
    expect(store.getDerivedImage('media')).toMatchObject({ machine: 'runner', dockerfile: 'RUN true' });
    expect(images.pendingBuild('media')).toMatchObject({ status: 'BUILDING' });
    expect(told).toEqual([]);
    makeRoom();
    await vi.advanceTimersByTimeAsync(1_000);
    await ended();
    expect(store.getDerivedImage('media')).toMatchObject({ status: 'READY', machine: DERIVED_HERE, dockerfile: 'RUN echo two' });
    expect(told).toHaveLength(1);
  });

  it('a good one stays ready when its owner cannot be told', async () => {
    images.buildDerived({ name: 'media', tag: TAG, base: BASE, dockerfile: 'RUN true', createdBy: OWNER });
    await until('the build to start', () => end);
    mute = true;
    end!({ ok: true });
    await ended();
    expect(store.getDerivedImage('media')).toMatchObject({ status: 'READY', error: null });
    expect(unhandled, 'nothing may end the server').toEqual([]);
    expect(logged).toEqual(['derived image build: its owner could not be told how it ended: disk I/O error']);
  });

  it('stopped before there is room: it writes nothing more, and the start after marks the build failed', async () => {
    images.buildDerived({ name: 'media', tag: TAG, base: BASE, dockerfile: 'RUN true', createdBy: OWNER });
    await until('the build to start', () => end);
    const makeRoom = fillDisk();
    end!({ ok: true });
    await refused();
    images.stop();
    makeRoom();
    await vi.advanceTimersByTimeAsync(60_000);
    await ended();
    expect(store.getDerivedImage('media')!.status).toBe('BUILDING');
    expect(told).toEqual([]);
    store.failInterruptedImageBuilds();
    expect(store.getDerivedImage('media')!.status).toBe('FAILED');
  });
});
