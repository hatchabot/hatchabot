import { afterEach, expect, it, vi } from 'vitest';
import { spawn, ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { AppShutdown } from '../src/util/appShutdown.js';
import { startBackup } from '../src/orchestrator/backups/backupFiles.js';
import { startDrill } from '../src/orchestrator/backups/drills.js';

vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawn: vi.fn() }));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); });

it.each(['backup', 'drill'])('stops the %s process group during grace and drains the child close callback', async (kind) => {
  vi.useFakeTimers();
  const owner = new AppShutdown(vi.fn(), 100);
  const child = new ChildProcess();
  Object.defineProperty(child, 'pid', { value: 12345 });
  vi.mocked(spawn).mockReturnValue(child);
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
  const recorded = vi.fn(), closed = vi.fn();
  vi.stubEnv('HATCHABOT_BACKUP_SCRIPT', 'fixture.sh');
  vi.stubEnv('HATCHABOT_DRILL_SCRIPT', 'fixture.sh');
  const run = owner.during(() => kind === 'backup'
    ? startBackup(Date.now(), recorded, { killAfterMs: 10, graceMs: 500 })
    : startDrill(Date.now(), 'app', recorded, 10, 500));
  expect(run.status).toBe('running');
  await vi.advanceTimersByTimeAsync(10);
  expect(kill.mock.calls).toEqual([[-12345, 'SIGTERM']]);
  owner.last('store', closed);
  const stop = owner.stop();
  // Killed at half the stop's deadline; its close comes before the run would be settled without it.
  await vi.advanceTimersByTimeAsync(60);
  expect(kill.mock.calls).toEqual([[-12345, 'SIGTERM'], [-12345, 'SIGKILL']]);
  expect(closed).not.toHaveBeenCalled();
  expect(recorded).not.toHaveBeenCalled();
  child.emit('close', null, 'SIGKILL');
  await stop;
  expect(recorded).toHaveBeenCalledOnce();
  expect(recorded).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
  expect(closed).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

// HB-1698 (10): a run its hard time limit settled kept its stop and its place in
// the drain until its output closed. A step in a session of its own holding the
// output open made a later stop, with nothing else running, wait its whole deadline.
it.each(['backup', 'drill'])('a %s settled at its hard time limit lets go of the stop and the drain, whatever holds its output open', async (kind) => {
  vi.useFakeTimers();
  const report = vi.fn();
  const owner = new AppShutdown(report, 100);
  const child = new ChildProcess();
  Object.defineProperty(child, 'pid', { value: 23456 });
  vi.mocked(spawn).mockReturnValue(child);
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
  const recorded = vi.fn();
  // Its stop, as the run registers it: let go of, or kept for the stop to call.
  const unregistered = vi.fn();
  const onStop = owner.onStop.bind(owner);
  vi.spyOn(owner, 'onStop').mockImplementation((name, fn) => { const off = onStop(name, fn); return () => { unregistered(name); off(); }; });
  vi.stubEnv('HATCHABOT_BACKUP_SCRIPT', 'fixture.sh');
  vi.stubEnv('HATCHABOT_DRILL_SCRIPT', 'fixture.sh');
  const run = owner.during(() => kind === 'backup'
    ? startBackup(Date.now(), recorded, { killAfterMs: 10, graceMs: 20 })
    : startDrill(Date.now(), 'app', recorded, 10, 20));
  expect(run.status).toBe('running');
  await vi.advanceTimersByTimeAsync(30);
  // Its TERM, then its KILL: settled, though no close ever comes.
  expect(kill.mock.calls).toEqual([[-23456, 'SIGTERM'], [-23456, 'SIGKILL']]);
  expect(recorded).toHaveBeenCalledOnce();
  expect(recorded).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
  expect(unregistered.mock.calls).toEqual([['backup or drill script']]);
  const closed = vi.fn();
  owner.last('store', closed);
  let stopped = false;
  const stop = owner.stop().then(() => { stopped = true; });
  // No time passes: the stop has nothing to wait for.
  await vi.advanceTimersByTimeAsync(0);
  expect(stopped).toBe(true);
  await stop;
  expect(closed).toHaveBeenCalledOnce();
  expect(report).not.toHaveBeenCalled();
  // Nor is the run signalled again by the stop.
  expect(kill.mock.calls).toHaveLength(2);
});

// HB-1698 review: a stop that began in the run's TERM grace killed it and left
// its outcome to its close, which a descendant holding the output open kept
// from coming: the store closed at the deadline with the run still running,
// and a late close wrote its outcome to the closed store.
it.each(['backup', 'drill'])('a %s the stop killed, whose output never closes, is settled once before the store closes, and a late close changes nothing', async (kind) => {
  vi.useFakeTimers();
  const report = vi.fn();
  const owner = new AppShutdown(report, 100);
  const child = new ChildProcess();
  Object.defineProperty(child, 'pid', { value: 34567 });
  const output = new PassThrough();
  Object.defineProperty(child, 'stdout', { value: output });
  vi.mocked(spawn).mockReturnValue(child);
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
  const order: string[] = [];
  const recorded = vi.fn((state: { status: string }) => { order.push(`recorded ${state.status}`); });
  vi.stubEnv('HATCHABOT_BACKUP_SCRIPT', 'fixture.sh');
  vi.stubEnv('HATCHABOT_DRILL_SCRIPT', 'fixture.sh');
  owner.during(() => kind === 'backup'
    ? startBackup(Date.now(), recorded, { killAfterMs: 10, graceMs: 500 })
    : startDrill(Date.now(), 'app', recorded, 10, 500));
  await vi.advanceTimersByTimeAsync(10);
  expect(kill.mock.calls).toEqual([[-34567, 'SIGTERM']]);
  owner.last('store', () => { order.push('store closed'); });
  const stop = owner.stop();
  // Killed at half the deadline, settled at half of what was left then: no close came.
  await vi.advanceTimersByTimeAsync(100);
  await stop;
  expect(kill.mock.calls).toEqual([[-34567, 'SIGTERM'], [-34567, 'SIGKILL']]);
  expect(order).toEqual(['recorded error', 'store closed']);
  expect(report).not.toHaveBeenCalled();
  // What it said, and its close, after the store closed: nothing more is written.
  output.write('a line after the stop\n');
  child.emit('close', 0, null);
  await vi.advanceTimersByTimeAsync(0);
  expect(recorded).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
