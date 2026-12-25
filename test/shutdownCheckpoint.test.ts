import type { ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { beforeEach, expect, it, vi } from 'vitest';
import { registerDatabaseShutdown } from '../src/api/databaseShutdown.js';
import { AppShutdown } from '../src/util/appShutdown.js';
import { pathEntry, scriptEnv } from './helpers/scriptEnv.js';
import { until } from './helpers/until.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'checkpoint-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  const original = process.env;
  process.env = scriptEnv(dir, pathEntry(bin));
  return () => {
    process.env = original;
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  };
});

it('the registered checkpoint helper truncates the WAL before the last connection closes', async () => {
  const path = join(dir, 'fixture.sqlite'), writer = new Database(path);
  let observer: Database.Database | undefined;
  try {
    writer.pragma('journal_mode = WAL');
    writer.exec('CREATE TABLE sample (value INTEGER); INSERT INTO sample VALUES (7)');
    observer = new Database(path, { readonly: true });
    expect(observer.prepare('SELECT value FROM sample').pluck().get()).toBe(7);
    expect(statSync(path + '-wal').size).toBeGreaterThan(0);
    const report = vi.fn(), shutdown = new AppShutdown(report);
    registerDatabaseShutdown(shutdown, writer);
    await shutdown.stop();
    expect(report).not.toHaveBeenCalled();
    expect(writer.open).toBe(false);
    expect(statSync(path + '-wal').size).toBe(0);
    expect(observer.prepare('SELECT value FROM sample').pluck().get()).toBe(7);
  } finally {
    observer?.close();
    if (writer.open) writer.close();
  }
});

it('the production launcher terminates a held checkpoint child at expiry', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const path = join(dir, 'fixture.sqlite'), writer = new Database(path, { timeout: 60_000 });
  const blocker = new Database(path);
  const report = vi.fn(), shutdown = new AppShutdown(report, 60_000);
  // Observe the actual execFile child. A second writer prevents its TRUNCATE
  // checkpoint from completing while we advance the shutdown owner's clock.
  const children = channel('child_process');
  let child: ChildProcess | undefined;
  const observe = (message: unknown) => {
    const launched = (message as { process: ChildProcess }).process;
    launched.once('spawn', () => { if (launched.spawnargs.includes(path)) child = launched; });
  };
  children.subscribe(observe);
  try {
    writer.pragma('journal_mode = WAL');
    writer.exec('CREATE TABLE sample (value INTEGER); INSERT INTO sample VALUES (7)');
    blocker.exec('BEGIN IMMEDIATE');
    registerDatabaseShutdown(shutdown, writer);
    const stop = shutdown.stop();
    const helper = (await until('the checkpoint helper to start', () => child))!;
    await vi.advanceTimersByTimeAsync(59_999);
    expect([helper.exitCode, helper.signalCode, helper.killed]).toEqual([null, null, false]);
    const closed = new Promise<NodeJS.Signals | null>((resolve) => helper.once('close', (_code, signal) => resolve(signal)));
    await vi.advanceTimersByTimeAsync(1);
    await stop;
    expect(helper.killed).toBe(true);
    expect(await closed).toMatch(/^SIG(TERM|KILL)$/);
    expect(writer.open).toBe(false);
    expect(report).toHaveBeenCalledWith('drain', expect.any(Error));
  } finally {
    children.unsubscribe(observe);
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    blocker.close();
    if (writer.open) writer.close();
  }
});
