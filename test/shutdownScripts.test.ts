import { afterEach, expect, it, vi } from 'vitest';
import { spawn, ChildProcess } from 'node:child_process';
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
  await vi.advanceTimersByTimeAsync(99);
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
