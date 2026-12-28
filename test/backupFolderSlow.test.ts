/**
 * The backup folder may be a NAS (HATCHABOT_BACKUP_DIR), and one whose disks
 * are asleep, or that is off, answers after seconds or never. What a page
 * reads of it is read beforehand without holding anybody else
 * (src/orchestrator/backups/backupFolder.ts, HB-2215); it was read with calls
 * that held every page, web chat and timer until the folder answered.
 *
 * No mount can be made here. The newest set's backup-status.json is a named
 * pipe instead: the kernel holds a read of it, as it holds one of a mount,
 * until the other end answers.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { backupFolder, BackupFolderSilentError } from '../src/orchestrator/backups/backupFolder.js';
import { listBackups, ownerMark } from '../src/orchestrator/backups/backupFiles.js';
import { listDrills } from '../src/orchestrator/backups/drills.js';
import { as, makeWorld, seedRunningAgent } from './support/world.js';
import { readerHome } from './helpers/scriptEnv.js';
import { until } from './helpers/until.js';

/** Every folder listed through node:fs/promises, in order; with `held`, each listing waits there until it is let go. */
const folderCalls = vi.hoisted(() => ({ listed: [] as string[], held: undefined as Array<() => void> | undefined }));
const { listed } = folderCalls;
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  const readdir = async (...a: Parameters<typeof fs.readdir>) => {
    listed.push(String(a[0]));
    if (folderCalls.held) await new Promise<void>((letGo) => { folderCalls.held!.push(letGo); });
    return fs.readdir(...a);
  };
  return { ...fs, readdir: readdir as typeof fs.readdir };
});

const undo: Array<() => void> = [];
afterEach(() => { for (const f of undo.splice(0).reverse()) f(); vi.unstubAllEnvs(); vi.useRealTimers(); folderCalls.held = undefined; });
const folder = () => { const base = readerHome('hb-slow-'); undo.push(() => rmSync(base, { recursive: true, force: true })); return base; };

const day = (ago: number) => {
  const d = new Date();
  d.setDate(d.getDate() - ago);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const status = (over: object = {}) => JSON.stringify({ state: 'complete', startedAt: `${day(0)}T03:30:00`, finishedAt: `${day(0)}T03:40:00`, captured: ['a1-vol'], ...over });

/** Today's set, whose record does not answer until something writes to the pipe it returns. */
function silentSet(base: string): string {
  const dir = join(base, day(0)), pipe = join(dir, 'backup-status.json');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'hatchabot.sqlite'), 'db');
  writeFileSync(join(dir, 'a1-vol.tgz'), 'archive');
  expect(spawnSync('mkfifo', [pipe]).status).toBe(0);
  return pipe;
}

/**
 * The pipe's other end. It says when somebody has come to read (`reading`), and
 * answers when told to, or by itself after 12 seconds: code that holds the
 * whole process on the read could not tell it, nor end the test.
 */
function otherEnd(pipe: string, text: string) {
  const child = spawn('bash', ['-c', 'exec 3> "$1"; echo; read -t 12 _; printf %s "$2" >&3', 'bash', pipe, text], { stdio: ['pipe', 'pipe', 'ignore'] });
  undo.push(() => child.kill('SIGKILL'));
  return { reading: once(child.stdout, 'data'), answer: () => { child.stdin.end('\n'); } };
}

describe('a backup folder that is slow to answer', () => {
  it.each([
    ['the home screen\'s look at the newest backup', '/v1/backups?latest=1'],
    ['Settings → Backups', '/v1/backups'],
    ['what could be restored', '/v1/backups/readiness'],
  ])('%s waits for it, and nobody else does', async (_what, url) => {
    const base = folder();
    vi.stubEnv('HATCHABOT_BACKUP_DIR', base);
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1', name: 'Test Agent', slug: 'test-agent' });
    const set = otherEnd(silentSet(base), status());
    let answered = false;
    const asked = w.f.inject({ method: 'GET', url, headers: as() }).then((r) => { answered = true; return r; });
    await set.reading;
    const other = await w.f.inject({ method: 'GET', url: '/v1/agents', headers: as() });
    expect({ status: other.statusCode, 'the folder had answered first': answered }).toEqual({ status: 200, 'the folder had answered first': false });
    set.answer();
    const r = await asked;
    expect(r.statusCode).toBe(200);
    // And what the pipe said is in the answer.
    if (url.includes('readiness')) expect(r.json().agents[0]).toMatchObject({ agentId: 'a1', ownLatest: { date: day(0), complete: true } });
    else expect(r.json().backups).toMatchObject([{ date: day(0), complete: true, captured: ['a1-vol'] }]);
  }, 40_000);

  it.each([
    ['and then starts the drill that is due', false],
    ['and starts none once the service has stopped', true],
  ])('the drill schedule\'s look waits for it, and nobody else does; %s', async (_what, stops) => {
    const base = folder();
    vi.stubEnv('HATCHABOT_BACKUP_DIR', base);
    vi.stubEnv('HATCHABOT_DRILL_EVERY', 'daily');
    const w = await makeWorld();
    const { drills, stop } = w.routes!.services.backups;
    const set = otherEnd(silentSet(base), status());
    let looked = false;
    const five = new Date(); five.setHours(5, 30, 0, 0);
    const sweep = drills.drillSweep(five).then((started) => { looked = true; return started; });
    await set.reading;
    const other = await w.f.inject({ method: 'GET', url: '/v1/agents', headers: as() });
    expect({ status: other.statusCode, 'the folder had answered first': looked }).toEqual({ status: 200, 'the folder had answered first': false });
    if (stops) stop();
    set.answer();
    expect(await sweep).toBe(!stops);
  }, 40_000);

  it('one that never answers is said so, and asked again only when that read has ended: one read at a time, however many wait', async () => {
    const base = folder(), pipe = silentSet(base);
    const looks = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => backupFolder({ base, newestOnly: i % 2 === 0, waitMs: 40 })));
    for (const l of looks) {
      expect(l).toMatchObject({ status: 'rejected' });
      expect((l as PromiseRejectedResult).reason).toBeInstanceOf(BackupFolderSilentError);
      expect((l as PromiseRejectedResult).reason).toMatchObject({ statusCode: 503, userMessage: expect.stringContaining('The backup folder is not answering') });
    }
    const reads = () => listed.filter((dir) => dir === base).length;
    expect(reads()).toBe(1);
    // Asked while that read still hangs, and answered by one begun after it: it has what changed since.
    const after = backupFolder({ base, waitMs: 20_000 });
    const held = join(base, 'held');
    renameSync(pipe, held);
    writeFileSync(pipe, status({ state: 'incomplete' }));
    mkdirSync(join(base, day(1)));
    writeFileSync(join(base, day(1), 'hatchabot.sqlite'), 'db');
    await writeFile(held, status()); // the folder answers at last
    expect(listBackups(base, { io: await after })).toMatchObject([{ date: day(0), complete: false }, { date: day(1) }]);
    expect(reads()).toBe(2); // the one that hung, and one for everybody who asked meanwhile
    // And the next look is a read of its own.
    writeFileSync(pipe, status());
    expect(listBackups(base, { io: await backupFolder({ base }) })[0]).toMatchObject({ date: day(0), complete: true });
    expect(reads()).toBe(3);
  }, 30_000);
});

describe('a folder that is slow but does answer', () => {
  it('is waited for however long the whole of it takes: ten seconds for each listing, a minute and more in all', async () => {
    const base = folder(), nights = 6;
    for (let n = 0; n < nights; n++) { mkdirSync(join(base, day(n))); writeFileSync(join(base, day(n), 'hatchabot.sqlite'), 'db'); }
    const waiting: Array<() => void> = folderCalls.held = [];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let over = false;
    const asked = backupFolder({ base }).finally(() => { over = true; });
    // The folder, each night's, and the drills (there are none): ten seconds pass, then each answers.
    for (let n = 0; n < nights + 2; n++) {
      await until('a folder being listed, or the end', () => waiting.length || over);
      vi.advanceTimersByTime(10_000);
      waiting.shift()?.();
    }
    expect(listBackups(base, { io: await asked }).map((s) => s.date)).toEqual(Array.from({ length: nights }, (_, n) => day(n)));
    // One that has said nothing for fifteen seconds is not.
    const silent = backupFolder({ base }).catch((e: unknown) => e);
    await until('the folder being listed', () => waiting.length);
    vi.advanceTimersByTime(30_000);
    expect(await silent).toBeInstanceOf(BackupFolderSilentError);
    folderCalls.held = undefined;
    waiting.shift()!();
  });
});

describe('the copy a page reads says what the folder says', () => {
  /** A folder two installs share, with sets of every kind the readers tell apart. */
  function shared(mine: string, theirs: string): string {
    const base = folder();
    const set = (date: string, files: Record<string, string>) => {
      mkdirSync(join(base, date), { recursive: true });
      for (const [f, text] of Object.entries(files)) writeFileSync(join(base, date, f), text);
    };
    set(day(0), { 'hatchabot.sqlite': 'db', 'hatchabot-a1-vol.tgz': 'archive', '.backup-owner': `${theirs}\n`, 'backup-status.json': status() });
    set(day(1), { 'hatchabot.sqlite': 'database', 'agentclaw-a1-vol.tgz': 'old name', 'a2-vol.tgz': 'x', '.backup-owner': mine, 'secret-key.env': 'HATCHABOT_SECRET_KEY=another passphrase\n', 'backup-status.json': status({ state: 'incomplete', failedVolumes: ['a2-vol'], missing: ['a3-vol'], skipped: ['a4-vol'], replacing: ['a2-vol'], orphans: ['b-vol'] }) });
    set(day(2), { 'hatchabot.sqlite': 'db', 'secret-key.env': 'HATCHABOT_SECRET_KEY=another passphrase\n' }); // from before the owner file, another key's
    set(day(3), { 'hatchabot.sqlite': 'db', 'secret-key.env': 'HATCHABOT_SECRET_KEY=made up for this test\n', 'backup-status.json': '{ torn' });
    set(day(4), { 'backup-status.json': status({ state: 'running', startedAt: new Date().toISOString() }) });
    set(day(5), { 'notes.txt': 'no set' });
    set(day(6), { 'agentclaw.sqlite': 'db', '.backup-owner': '' });
    set('drills', { '2026-11-02T05-10-00Z.json': JSON.stringify({ set: day(1), owner: mine, result: 'passed', volumes: [{ volume: 'a1-vol', result: 'passed' }] }), '2026-11-03T05-10-00Z.json': JSON.stringify({ set: day(0), owner: theirs, result: 'failed' }), '2026-11-04T05-10-00Z.json': 'torn', 'readme.txt': 'x' });
    writeFileSync(join(base, day(7)), 'a file with a date for a name');
    symlinkSync(join(base, day(1)), join(base, day(8)));
    symlinkSync(day(-1), join(base, day(-1))); // a link to itself: cannot be opened, whoever runs the test
    return base;
  }

  it('the sets, the unreadable folders, the newest of its own, and the drills', async () => {
    vi.stubEnv('HATCHABOT_SECRET_KEY', 'made up for this test');
    const base = shared(ownerMark()!, ownerMark('another passphrase')!);
    const read = (io?: Awaited<ReturnType<typeof backupFolder>>, o: { others?: boolean; limit?: number } = {}) => {
      const unreadable: string[] = [];
      return { sets: listBackups(base, { ...o, unreadable, ...(io ? { io } : {}) }), unreadable };
    };
    const whole = await backupFolder({ base });
    for (const o of [{ others: true }, {}, { limit: 1 }, { others: true, limit: 3 }]) expect(read(whole, o), JSON.stringify(o)).toEqual(read(undefined, o));
    expect(listDrills(base, undefined, whole)).toEqual(listDrills(base));
    // Each kind is in it: another install's set, its own, one under an earlier key, a running one, a link, one that cannot be opened.
    const all = read(whole, { others: true });
    expect(all.sets.map((s) => [s.date, !!s.foreign])).toEqual([[day(0), true], [day(1), false], [day(2), true], [day(3), false], [day(4), false], [day(6), false], [day(8), false]]);
    expect(all.unreadable).toEqual([day(-1)]);
    expect(all.sets.find((s) => s.date === day(4))).toMatchObject({ running: true });
    expect(listDrills(base, undefined, whole).map((d) => d.id)).toEqual(['2026-11-02T05-10-00Z']);
    // The home screen's look goes no further than the newest own set.
    const newest = await backupFolder({ base, newestOnly: true });
    expect(read(newest, { limit: 1 })).toEqual(read(undefined, { limit: 1 }));
    expect(read(newest, { limit: 1 }).sets.map((s) => s.date)).toEqual([day(1)]);
    expect(newest.exists(join(base, day(1), 'hatchabot.sqlite'))).toBe(true);
    expect(newest.exists(join(base, day(2), 'hatchabot.sqlite'))).toBe(false);
  });

  it('no folder at all is no backups, as it was', async () => {
    const base = join(folder(), 'not-made-yet');
    const io = await backupFolder({ base });
    expect([listBackups(base, { io }), listDrills(base, undefined, io)]).toEqual([[], []]);
  });
});
