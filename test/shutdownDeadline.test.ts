import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { registerDatabaseShutdown } from '../src/api/databaseShutdown.js';
import { AppShutdown } from '../src/util/appShutdown.js';
import { descendants } from '../src/util/processTree.js';

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(), execFileSync: vi.fn(),
}));
afterEach(() => { vi.useRealTimers(); });

it('charges consecutive process scans to the same deadline and skips the last scan at expiry', async () => {
  vi.useFakeTimers();
  const report = vi.fn(), owner = new AppShutdown(report, 7500);
  const budgets: number[] = [];
  vi.mocked(execFileSync).mockImplementation((_cmd, _args, opts) => {
    const budget = opts!.timeout!;
    budgets.push(budget);
    vi.advanceTimersByTime(budget);
    return '';
  });
  for (const build of ['base', 'first derived', 'second derived']) {
    owner.onStop(build, () => { descendants(1); });
  }
  const closed = vi.fn();
  owner.last('database', closed);
  const at = performance.now();
  await owner.stop();
  expect(budgets).toEqual([5000, 2500]);
  expect(performance.now() - at).toBe(7500);
  expect(report).toHaveBeenCalledWith('drain', expect.any(Error));
  expect(closed).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('leaves a drain write above the WAL autocheckpoint threshold for the final helper', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'drain-write-'));
  const path = join(dir, 'fixture.sqlite'), db = new Database(path);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 256');
    db.exec('CREATE TABLE sample (data BLOB)');
    db.pragma('wal_checkpoint(TRUNCATE)');
    const before = statSync(path).size;
    const bytes = 257 * Number(db.pragma('page_size', { simple: true }));
    const owner = new AppShutdown(vi.fn());
    let sizes: { main: number; wal: number } | undefined;
    registerDatabaseShutdown(owner, db, async () => {
      sizes = { main: statSync(path).size, wal: statSync(path + '-wal').size };
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const write = owner.run(async () => {
      await held;
      db.prepare('INSERT INTO sample VALUES (zeroblob(?))').run(bytes);
    });
    const stop = owner.stop();
    release();
    await write;
    await stop;
    expect(sizes?.wal).toBeGreaterThan(bytes);
    expect(sizes?.main).toBe(before);
  } finally { if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it.each(['complete', 'skip', 'abort'])('uses only the remaining deadline for a file checkpoint (%s)', async (outcome) => {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), 'shutdown-deadline-'));
  const path = join(dir, 'fixture.sqlite'), db = new Database(path);
  try {
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE sample (value INTEGER); INSERT INTO sample VALUES (7)');
    let done!: () => void;
    const held = new Promise<void>((resolve) => { done = resolve; });
    const checkpoint = vi.fn(async (_path: string, _budget: number, _signal: AbortSignal) => held);
    const report = vi.fn(), owner = new AppShutdown(report, 100);
    registerDatabaseShutdown(owner, db, checkpoint);
    owner.onStop('service', () => { vi.advanceTimersByTime(30); });
    owner.onDispose('runner', () => { vi.advanceTimersByTime(outcome === 'skip' ? 70 : 20); });
    const stop = owner.stop();
    await vi.advanceTimersByTimeAsync(0);
    if (outcome === 'skip') {
      expect(checkpoint).not.toHaveBeenCalled();
    } else {
      expect(checkpoint).toHaveBeenCalledOnce();
      const [file, budget, signal] = checkpoint.mock.calls[0]!;
      expect([file, budget]).toEqual([path, 50]);
      expect(db.open).toBe(true);
      await vi.advanceTimersByTimeAsync(49);
      expect(db.open).toBe(true);
      if (outcome === 'complete') done();
      else await vi.advanceTimersByTimeAsync(1);
      await stop;
      expect(signal.aborted).toBe(outcome === 'abort');
    }
    await stop;
    expect(db.open).toBe(false);
    expect(report).toHaveBeenCalledTimes(outcome === 'complete' ? 0 : 1);
    expect(vi.getTimerCount()).toBe(0);
    // Closing the application's last writer must not silently checkpoint the
    // WAL on the event loop after the optional checkpoint was skipped/aborted.
    expect(statSync(path + '-wal').size).toBeGreaterThan(0);
    const recovered = new Database(path);
    try { expect(recovered.prepare('SELECT value FROM sample').pluck().get()).toBe(7); }
    finally { recovered.close(); }
    done();
  } finally { if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }); }
});
