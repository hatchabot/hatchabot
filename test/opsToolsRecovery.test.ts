import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import type { RuntimeProvider, RuntimeStatus } from '../src/providers/provider.js';
import { reconcileAgents } from '../src/orchestrator/lifecycle/reconcile.js';
import { confirmUnheard, lookForManagersThatAskedWithNoDoor, noteToolsListed, refreshAfterDoorWait, refreshOpsAgentTools, restartIfAskedWithNoDoor, toolsRestartOwed } from '../src/orchestrator/ops/opsToolsRefresh.js';
import { AppShutdown } from '../src/util/appShutdown.js';
import { createPower } from '../src/orchestrator/lifecycle/power.js';
import { createHosts } from '../src/orchestrator/machines/hosts.js';
import { recordApplied } from '../src/orchestrator/provisioning/runtimeSpec.js';
import { settleStartsOwedOn } from '../src/orchestrator/coordination/operations.js';
import { AgentBusyError, busyWaiters, isBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { rollbackMarkPath, takeRollbackMark } from '../src/store/rollbackMark.js';

const clean: Array<() => void> = [];
afterEach(() => { vi.restoreAllMocks(); while (clean.length) clean.pop()!(); });

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'hatchabot-tools-recovery-'));
  let db = new Database(join(dir, 'store.db'));
  let store = new Store(db);
  clean.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  store.insertAgent({ id: 'ops1', ownerId: 'o', name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    runtimeRef: 'mock://ops1', persona: '', sharedMemory: false, webOnly: true, ops: true, createdAt: 'now', updatedAt: 'now' } as never);
  store.setAppliedAppVersion('ops1', 'old-tools');
  let status: RuntimeStatus = { phase: 'running', healthy: true };
  // When Docker says the container last started (RuntimeInfo.startedAt), for HB-1721's rule.
  let startedAt: string | undefined;
  const provider = {
    status: vi.fn(async () => status),
    info: vi.fn(async () => ({ startedAt })),
    stop: vi.fn(async () => { status = { phase: 'stopped' }; }),
    start: vi.fn(async () => { status = { phase: 'running', healthy: true }; }),
  };
  const providerFor = () => provider as unknown as RuntimeProvider;
  return {
    get store() { return store; }, get db() { return db; }, dbPath: join(dir, 'store.db'), provider, providerFor,
    get status() { return status; }, set status(next: RuntimeStatus) { status = next; },
    set startedAt(next: string | undefined) { startedAt = next; },
    refresh: (key = 'new-tools') => refreshOpsAgentTools(store, providerFor, 'ops1', key, { afterStart: () => {} }),
    restart: async () => {
      db.close(); db = new Database(join(dir, 'store.db')); store = new Store(db);
      await reconcileAgents(store, providerFor, () => {}, { markedRunning: () => {} });
    },
  };
}

describe('manager tool refresh survives interruption (HB-1478)', () => {
  it('reopens the stored intent after the stop took effect, reconciles, and starts the manager', async () => {
    const w = world();
    w.provider.stop.mockImplementationOnce(async () => { w.status = { phase: 'stopped' }; throw new Error('simulated process exit'); });
    await expect(w.refresh()).rejects.toThrow('simulated process exit');
    await w.restart();
    expect(w.store.getAgent('ops1')?.state).toBe('STOPPED');
    expect(await w.refresh()).toBe(true);
    expect(w.status.phase).toBe('running');
    expect(w.store.getAgent('ops1')?.state).toBe('RUNNING');
    expect(w.store.appliedAppVersion('ops1')).toBe('new-tools');
  });
});

describe('manager tools recovery keeps its ownership through final writes', () => {
  const hold = (w: ReturnType<typeof world>) => w.store.agentHold('ops1', 'ops-tools-restart');
  const owe = (w: ReturnType<typeof world>) => w.store.setAgentHold('ops1', 'ops-tools-restart', JSON.stringify({ hostId: 'h1', runtimeRef: 'mock://ops1' }));

  it('refreshes once and does not restart an already current manager', async () => {
    const w = world();
    expect(await w.refresh()).toBe(true);
    expect(await w.refresh()).toBe(false);
    expect(w.provider.stop).toHaveBeenCalledTimes(1);
    expect(w.provider.start).toHaveBeenCalledTimes(1);
    expect(hold(w)).toBeUndefined();
  });

  it('forced (the boot\'s door opened only once Docker answered, HB-1718): restarts a running manager whose tools are current, through the same hold, and never a stopped one', async () => {
    const w = world();
    expect(await w.refresh()).toBe(true);
    expect(await refreshOpsAgentTools(w.store, w.providerFor, 'ops1', 'new-tools', { afterStart: () => {}, force: true })).toBe(true);
    expect(w.provider.stop).toHaveBeenCalledTimes(2);
    expect(w.provider.start).toHaveBeenCalledTimes(2);
    expect(hold(w)).toBeUndefined();
    // A Stop the owner pressed is still theirs.
    w.status = { phase: 'stopped' };
    w.store.setAgentState('ops1', 'STOPPED');
    expect(await refreshOpsAgentTools(w.store, w.providerFor, 'ops1', 'new-tools', { afterStart: () => {}, force: true })).toBe(false);
    expect(w.provider.start).toHaveBeenCalledTimes(2);
  });

  it.each(['another holder', 'replacement', 'same reference rebuild', 'shutdown'])('a refused forced refresh waits once, and respects %s (HB-1790)', async reason => {
    const w = world(), a = w.store.getAgent('ops1')!;
    const shutdown = new AppShutdown(() => {});
    const release = markBusy(a.id, 'app-install');
    const selected = { ...a, since: new Date().toISOString() };
    const restart = vi.fn(() => refreshOpsAgentTools(w.store, w.providerFor, a.id, 'new-tools', { selected, force: true, afterStart: () => {} }));
    const run = refreshAfterDoorWait(a.id, shutdown, restart);
    await vi.waitFor(() => expect(busyWaiters(a.id)).toBe(1));
    if (reason === 'replacement') w.store.setAgentRuntimeRef(a.id, 'mock://replaced');
    if (reason === 'same reference rebuild') {
      const at = new Date().toISOString();
      w.store.insertOperation({ id: 'fixture-rebuild', agentId: a.id, kind: 'rebuild', requestedAt: at,
        params: {}, status: 'succeeded', bootId: 'fixture-boot', updatedAt: at, finishedAt: at });
      expect(w.store.getAgent(a.id)?.runtimeRef).toBe(a.runtimeRef);
    }
    if (reason === 'shutdown') {
      try {
        await shutdown.stop();
        expect(busyWaiters(a.id)).toBe(0);
        expect(await run).toBe(false);
        expect(isBusy(a.id)).toBe(true);
      } finally { release(); }
    }
    release();
    if (reason === 'another holder') {
      const next = markBusy(a.id, 'stop');
      try { await expect(run).rejects.toBeInstanceOf(AgentBusyError); } finally { next(); }
      expect(restart).toHaveBeenCalledTimes(2);
    } else {
      expect(await run).toBe(false);
      expect(restart).toHaveBeenCalledTimes(reason === 'shutdown' ? 1 : 2);
    }
    expect(busyWaiters(a.id)).toBe(0);
    expect(w.provider.stop.mock.calls).toEqual([]);
    expect(w.provider.start.mock.calls).toEqual([]);
  });

  it('a listing received during the forced status read commits the fingerprint (HB-1790)', async () => {
    const w = world();
    const door = { openedAt: () => '2026-12-01T12:00:00.000Z', listedBefore: null };
    w.provider.status.mockImplementationOnce(async () => {
      noteToolsListed(w.store, 'ops1');
      return w.status;
    });
    expect(await refreshOpsAgentTools(w.store, w.providerFor, 'ops1', 'new-tools', { force: true, door, afterStart: () => {} })).toBe(false);
    expect(w.store.appliedAppVersion('ops1')).toBe('new-tools');
    expect(w.provider.stop).not.toHaveBeenCalled();
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it.each([
    ['ahead', 3600_000, false], ['behind', -3600_000, false], ['equal', 0, false],
    ['ahead', 3600_000, true], ['behind', -3600_000, true], ['equal', 0, true],
  ] as const)('a bind during start uses the listener receipt with Docker %s (offset %i, listed %s, HB-1790)', async (_, offset, listed) => {
    const w = world();
    const bind = new Date('2026-12-01T12:00:00.000Z');
    const oldListing = '2026-11-01T00:00:00.000Z';
    noteToolsListed(w.store, 'ops1', new Date(oldListing));
    let opened: string | undefined;
    const door = { openedAt: () => opened, listedBefore: oldListing };
    const refresh = (force: boolean) => refreshOpsAgentTools(w.store, w.providerFor, 'ops1', 'new-tools', { force, door, afterStart: () => {} });
    w.provider.start.mockImplementationOnce(async () => {
      opened = bind.toISOString();
      w.startedAt = new Date(bind.getTime() + offset).toISOString();
      w.status = { phase: 'running', healthy: true };
      if (listed) noteToolsListed(w.store, 'ops1', bind);
    });
    expect(await refresh(false)).toBe(true);
    expect(w.store.appliedAppVersion('ops1')).toBe(listed ? 'new-tools' : '');
    expect(await refresh(true)).toBe(!listed);
    expect(await refresh(false)).toBe(false);
    expect(w.provider.stop).toHaveBeenCalledTimes(listed ? 1 : 2);
    expect(w.provider.start).toHaveBeenCalledTimes(listed ? 1 : 2);
  });

  it('a door that opened at once (HB-1721): the late look restarts a running manager only when its container started before the door and its gateway has not asked since that start; one from before the record is taken to have its tools', async () => {
    const w = world();
    expect(await w.refresh()).toBe(true);
    const door = '2026-12-11T08:00:00.000Z';
    const look = () => restartIfAskedWithNoDoor(w.store, w.providerFor, 'ops1', 'new-tools', { doorOpenedAt: door, now: () => new Date('2026-12-11T08:05:00.000Z') });
    const listed = () => w.store.agentHold('ops1', 'ops-tools-listed');
    // Docker gives no start time: left.
    expect(await look()).toEqual({ outcome: 'left' });
    // Started before the door, and the door never saw it ask: taken to have its tools, its start written down as its ask.
    w.startedAt = '2026-12-11T07:59:00.000Z';
    expect(await look()).toEqual({ outcome: 'left' });
    expect(listed()).toBe('2026-12-11T07:59:00.000Z');
    // It asked after it started: left.
    noteToolsListed(w.store, 'ops1', new Date('2026-12-11T07:59:05.000Z'));
    expect(await look()).toEqual({ outcome: 'left' });
    // Docker started it again (a reboot) before the door opened, and it has not asked since: restarted once.
    w.startedAt = '2026-12-11T07:59:30.000Z';
    expect(await look()).toMatchObject({ outcome: 'restarted' });
    expect(w.provider.stop).toHaveBeenCalledTimes(2);
    expect(w.provider.start).toHaveBeenCalledTimes(2);
    expect(w.store.appliedAppVersion('ops1')).toBe('new-tools');
    expect(hold(w)).toBeUndefined();
    // Started after the door opened: its ask found the door, whatever was written.
    noteToolsListed(w.store, 'ops1', new Date('2026-12-11T07:58:00.000Z'));
    w.startedAt = '2026-12-11T08:00:01.000Z';
    expect(await look()).toEqual({ outcome: 'left' });
    // A manager stopped by its owner is never started.
    w.startedAt = '2026-12-11T07:59:40.000Z';
    w.status = { phase: 'stopped' };
    w.store.setAgentState('ops1', 'STOPPED');
    expect(await look()).toEqual({ outcome: 'left' });
    expect(w.provider.start).toHaveBeenCalledTimes(2);
  });

  it('the late look leaves a running manager whose applied tools are stale when its container started at or after the door: it asked the door this process serves (HB-1721 review 1 #1)', async () => {
    const w = world();
    // Stopped at the boot (no restart owed), started by its owner after the door opened: the fingerprint is still the old one.
    expect(w.store.appliedAppVersion('ops1')).toBe('old-tools');
    const door = '2026-12-11T10:00:02.000Z';
    const look = () => restartIfAskedWithNoDoor(w.store, w.providerFor, 'ops1', 'new-tools', { doorOpenedAt: door });
    noteToolsListed(w.store, 'ops1', new Date('2026-12-11T10:02:05.000Z'));
    w.startedAt = '2026-12-11T10:02:00.000Z';
    expect(await look()).toEqual({ outcome: 'left' });
    // Started at the very moment the door opened: left too.
    w.startedAt = door;
    expect(await look()).toEqual({ outcome: 'left' });
    // Stale, started before the door, and asked since: left.
    w.startedAt = '2026-12-11T09:59:00.000Z';
    noteToolsListed(w.store, 'ops1', new Date('2026-12-11T09:59:10.000Z'));
    expect(await look()).toEqual({ outcome: 'left' });
    expect(w.provider.stop).not.toHaveBeenCalled();
    expect(w.store.appliedAppVersion('ops1')).toBe('old-tools');
    // Stale, started before the door, never asked since: restarted, and its tools recorded current.
    noteToolsListed(w.store, 'ops1', new Date('2026-12-11T09:00:00.000Z'));
    expect(await look()).toMatchObject({ outcome: 'restarted' });
    expect(w.store.appliedAppVersion('ops1')).toBe('new-tools');
  });

  it('the late look never restarts a manager that is at work: it says so, nothing is read or stopped (HB-1721 review 1 #2)', async () => {
    const w = world();
    w.startedAt = '2026-12-11T07:59:30.000Z';
    noteToolsListed(w.store, 'ops1', new Date('2026-12-11T07:00:00.000Z'));
    const busy = vi.fn(() => true);
    expect(await restartIfAskedWithNoDoor(w.store, w.providerFor, 'ops1', 'new-tools', { doorOpenedAt: '2026-12-11T08:00:00.000Z', busy })).toEqual({ outcome: 'busy' });
    expect(busy).toHaveBeenCalledWith('ops1');
    expect(w.provider.status).not.toHaveBeenCalled();
    expect(w.provider.stop).not.toHaveBeenCalled();
    // Taken by another holder meanwhile (a Stop, a rebuild): at work too, not a failure.
    const release = markBusy('ops1', 'stop');
    try {
      expect(await restartIfAskedWithNoDoor(w.store, w.providerFor, 'ops1', 'new-tools', { doorOpenedAt: '2026-12-11T08:00:00.000Z' })).toEqual({ outcome: 'busy' });
    } finally { release(); }
    expect(w.provider.stop).not.toHaveBeenCalled();
  });

  it('a manager the late look restarted is not restarted by it again once its process confirmed the door has not heard it, until the door hears it ask (HB-1721 review 1 #3, review 2 #1)', async () => {
    const w = world();
    const listed = () => w.store.agentHold('ops1', 'ops-tools-listed');
    const look = (at: string) => restartIfAskedWithNoDoor(w.store, w.providerFor, 'ops1', 'new-tools', { doorOpenedAt: '2026-12-11T08:00:00.000Z', now: () => new Date(at) });
    w.startedAt = '2026-12-11T07:59:30.000Z';
    noteToolsListed(w.store, 'ops1', new Date('2026-12-11T07:00:00.000Z'));
    expect(await look('2026-12-11T08:05:00.000Z')).toEqual({ outcome: 'restarted', mark: 'restarted 2026-12-11T08:05:00.000Z' });
    expect(listed()).toBe('restarted 2026-12-11T08:05:00.000Z');
    // Its key is refused (or its doorman gone): five minutes on, its process still up with its door open, no ask heard.
    expect(confirmUnheard(w.store, 'ops1', 'restarted 2026-12-11T08:05:00.000Z')).toBe(true);
    expect(listed()).toBe('unheard 2026-12-11T08:05:00.000Z');
    // The next start, its container again from before the door: not restarted.
    expect(await look('2026-12-12T08:05:00.000Z')).toEqual({ outcome: 'unheard', restartedAt: '2026-12-11T08:05:00.000Z' });
    expect(w.provider.stop).toHaveBeenCalledTimes(1);
    // Once the door hears it ask, the rule applies again: a later reboot before the door restarts it.
    noteToolsListed(w.store, 'ops1', new Date('2026-12-12T09:00:00.000Z'));
    w.startedAt = '2026-12-13T07:59:30.000Z';
    const again = await restartIfAskedWithNoDoor(w.store, w.providerFor, 'ops1', 'new-tools', { doorOpenedAt: '2026-12-13T08:00:00.000Z' });
    expect(again).toMatchObject({ outcome: 'restarted' });
    expect(w.provider.stop).toHaveBeenCalledTimes(2);
    // Heard before its confirmation: the confirmation changes nothing.
    noteToolsListed(w.store, 'ops1', new Date('2026-12-13T08:01:00.000Z'));
    expect(confirmUnheard(w.store, 'ops1', (again as { mark: string }).mark)).toBe(false);
    expect(listed()).toBe('2026-12-13T08:01:00.000Z');
  });

  it('a late restart whose process stopped before confirming it (Hatchabot restarted before the gateway asked) is restarted once more at the next start (HB-1721 review 2 #1)', async () => {
    const w = world();
    w.startedAt = '2026-12-11T07:59:30.000Z';
    noteToolsListed(w.store, 'ops1', new Date('2026-12-11T07:00:00.000Z'));
    expect(await restartIfAskedWithNoDoor(w.store, w.providerFor, 'ops1', 'new-tools', { doorOpenedAt: '2026-12-11T08:00:00.000Z', now: () => new Date('2026-12-11T08:05:00.000Z') }))
      .toEqual({ outcome: 'restarted', mark: 'restarted 2026-12-11T08:05:00.000Z' });
    // Hatchabot stops at 08:05:01, its confirmation never comes; the container is up at 08:05:04 and its gateway asks at
    // 08:05:30, with no door. The next process opens its door at 08:05:40.
    w.startedAt = '2026-12-11T08:05:04.000Z';
    expect(await restartIfAskedWithNoDoor(w.store, w.providerFor, 'ops1', 'new-tools', { doorOpenedAt: '2026-12-11T08:05:40.000Z', now: () => new Date('2026-12-11T08:10:40.000Z') }))
      .toEqual({ outcome: 'restarted', mark: 'restarted 2026-12-11T08:10:40.000Z' });
    expect(w.provider.stop).toHaveBeenCalledTimes(2);
    // Its container now from after that door: left, as any.
    w.startedAt = '2026-12-11T08:10:44.000Z';
    expect(await restartIfAskedWithNoDoor(w.store, w.providerFor, 'ops1', 'new-tools', { doorOpenedAt: '2026-12-11T08:05:40.000Z' })).toEqual({ outcome: 'left' });
  });

  it('a stop of Hatchabot that comes while the late look reads leaves the manager alone: no restart, nothing written (HB-1721 review 2 #1)', async () => {
    const w = world();
    w.startedAt = '2026-12-11T07:59:30.000Z';
    noteToolsListed(w.store, 'ops1', new Date('2026-12-11T07:00:00.000Z'));
    let stopping = false;
    // The stop comes during the look's last read, after every check passed.
    const activity = vi.fn(async () => { stopping = true; return { read: true }; });
    expect(await restartIfAskedWithNoDoor(w.store, w.providerFor, 'ops1', 'new-tools', { doorOpenedAt: '2026-12-11T08:00:00.000Z', activity, stopping: () => stopping })).toEqual({ outcome: 'left' });
    expect(activity).toHaveBeenCalledTimes(1);
    expect(w.provider.stop).not.toHaveBeenCalled();
    expect(hold(w)).toBeUndefined();
    expect(w.store.agentHold('ops1', 'ops-tools-listed')).toBe('2026-12-11T07:00:00.000Z');
  });

  it('the late look leaves a manager whose conversations were active in the last five minutes, or could not be read: its Telegram and console turns pass through none of busy\'s parts (HB-1721 review 2 #2)', async () => {
    const w = world();
    w.startedAt = '2026-12-11T07:59:30.000Z';
    noteToolsListed(w.store, 'ops1', new Date('2026-12-11T07:00:00.000Z'));
    const lookWith = (activity: (a: { id: string }) => Promise<{ read: boolean; lastActiveAt?: string }>) => restartIfAskedWithNoDoor(w.store, w.providerFor, 'ops1', 'new-tools',
      { doorOpenedAt: '2026-12-11T08:00:00.000Z', busy: () => false, activity, now: () => new Date('2026-12-11T08:05:00.000Z') });
    // A turn on Telegram, or in its console, a minute before the look.
    const aMinuteAgo = vi.fn(async () => ({ read: true, lastActiveAt: '2026-12-11T08:04:00.000Z' }));
    expect(await lookWith(aMinuteAgo)).toEqual({ outcome: 'busy' });
    expect(aMinuteAgo).toHaveBeenCalledWith(expect.objectContaining({ id: 'ops1' }));
    // Its conversations could not be read, or the read threw.
    expect(await lookWith(async () => ({ read: false }))).toEqual({ outcome: 'busy' });
    expect(await lookWith(async () => { throw new Error('the exec failed'); })).toEqual({ outcome: 'busy' });
    expect(w.provider.stop).not.toHaveBeenCalled();
    expect(hold(w)).toBeUndefined();
    // Quiet for ten minutes: restarted.
    expect(await lookWith(async () => ({ read: true, lastActiveAt: '2026-12-11T07:55:00.000Z' }))).toMatchObject({ outcome: 'restarted' });
  });

  it('the late look over every manager asks one at work again later, a bounded number of times, then leaves it to the next start and says so; a restart not heard by its confirmation is warned of, pointing at its doorman and its key, then and at each start (HB-1721 review 1 #2, #3, review 2 #1)', async () => {
    const w = world();
    w.startedAt = '2026-12-11T07:59:30.000Z';
    noteToolsListed(w.store, 'ops1', new Date('2026-12-11T07:00:00.000Z'));
    const logged: Array<[string, string, Record<string, unknown>]> = [];
    const timers: Array<[() => void, number]> = [];
    const later = vi.fn((fn: () => void, ms: number) => { timers.push([fn, ms]); });
    const timer = async () => { await vi.waitFor(() => { if (!timers.length) throw new Error('no timer yet'); }); return timers.shift()!; };
    const outcome = async () => { await vi.waitFor(() => { if (!logged.length) throw new Error('no outcome yet'); }); };
    let atWork = 2;
    const deps = {
      afterStart: () => {},
      store: w.store, providerFor: w.providerFor, toolsKey: 'new-tools',
      busy: vi.fn(() => atWork-- > 0), activity: vi.fn(async () => ({ read: true })),
      shutdown: { run: <T,>(fn: () => Promise<T>) => fn(), later, stopping: false },
      log: (level: 'info' | 'warn' | 'error', detail: Record<string, unknown>, event: string) => { logged.push([level, event, detail]); },
      retryMs: 5, looks: 3, confirmMs: 7,
    };
    lookForManagersThatAskedWithNoDoor(deps, '2026-12-11T08:00:00.000Z');
    // At work twice, looked at again after retryMs each time, then free at the third look: restarted.
    for (const _ of [1, 2]) { const [again, ms] = await timer(); expect(ms).toBe(5); expect(logged).toEqual([]); again(); }
    await outcome();
    expect(logged).toEqual([['info', 'ops.restarted_for_tools', { agentId: 'ops1', tools: 'new-tools', askedBeforeDoor: true }]]);
    const restartedAt = w.store.agentHold('ops1', 'ops-tools-listed')!.slice('restarted '.length);
    // Its confirmation, confirmMs later, the door not having heard it: confirmed and warned of, with words that point at the doorman and the key.
    const [confirm, confirmMs] = await timer();
    expect(confirmMs).toBe(7);
    confirm();
    expect(w.store.agentHold('ops1', 'ops-tools-listed')).toBe(`unheard ${restartedAt}`);
    expect(logged.slice(1).map(([level, event]) => [level, event])).toEqual([['warn', 'ops.tools_unheard']]);
    expect(logged[1]![2]).toMatchObject({ agentId: 'ops1', restartedAt });
    expect(String(logged[1]![2].why)).toMatch(/doorman/);
    expect(String(logged[1]![2].why)).toMatch(/refuses its key/);
    expect(logged[1]![2]).not.toHaveProperty('askedBeforeDoor');
    // At the next start: warned of again, not restarted.
    logged.length = 0;
    deps.busy.mockImplementation(() => false);
    w.startedAt = '2026-12-12T07:59:30.000Z';
    lookForManagersThatAskedWithNoDoor(deps, '2026-12-12T08:00:00.000Z');
    await outcome();
    expect(logged.map(([level, event, detail]) => [level, event, detail.restartedAt])).toEqual([['warn', 'ops.tools_unheard', restartedAt]]);
    expect(w.provider.stop).toHaveBeenCalledTimes(1);
    // Heard since, then at work at every look: left to the next start, said once the looks are spent.
    logged.length = 0;
    noteToolsListed(w.store, 'ops1', new Date('2026-12-12T07:00:00.000Z'));
    deps.busy.mockImplementation(() => true);
    lookForManagersThatAskedWithNoDoor(deps, '2026-12-12T08:00:00.000Z');
    for (const _ of [1, 2]) (await timer())[0]();
    await outcome();
    expect(logged).toEqual([['warn', 'ops.tools_restart_left', { agentId: 'ops1', looks: 3 }]]);
    expect(timers).toEqual([]);
    expect(w.provider.stop).toHaveBeenCalledTimes(1);
    // Restarted, and heard before its confirmation: nothing confirmed, nothing warned.
    logged.length = 0;
    deps.busy.mockImplementation(() => false);
    lookForManagersThatAskedWithNoDoor(deps, '2026-12-12T08:00:00.000Z');
    await outcome();
    expect(w.provider.stop).toHaveBeenCalledTimes(2);
    noteToolsListed(w.store, 'ops1', new Date('2026-12-12T08:06:00.000Z'));
    (await timer())[0]();
    expect(logged.map(([, event]) => event)).toEqual(['ops.restarted_for_tools']);
    expect(w.store.agentHold('ops1', 'ops-tools-listed')).toBe('2026-12-12T08:06:00.000Z');
  });

  it('the confirmation of a late restart ends with a stop of Hatchabot: the mark stays unconfirmed (HB-1721 review 2 #1)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const w = world();
      w.startedAt = '2026-12-11T07:59:30.000Z';
      noteToolsListed(w.store, 'ops1', new Date('2026-12-11T07:00:00.000Z'));
      const shutdown = new AppShutdown(() => {});
      const logged: string[] = [];
      lookForManagersThatAskedWithNoDoor({
        afterStart: () => {},
        store: w.store, providerFor: w.providerFor, toolsKey: 'new-tools', busy: () => false, activity: async () => ({ read: true }),
        shutdown, log: (_level, _detail, event) => { logged.push(event); }, confirmMs: 60_000,
      }, '2026-12-11T08:00:00.000Z');
      await vi.waitFor(() => { if (!logged.length) throw new Error('no outcome yet'); });
      expect(logged).toEqual(['ops.restarted_for_tools']);
      await shutdown.stop();
      vi.advanceTimersByTime(120_000);
      expect(logged).toEqual(['ops.restarted_for_tools']);
      expect(w.store.agentHold('ops1', 'ops-tools-listed')).toMatch(/^restarted /);
    } finally { vi.useRealTimers(); }
  });

  it.each(['RUNNING', 'STOPPED'] as const)('does not start a deliberately stopped container with a %s record and no owed restart', async (state) => {
    const w = world();
    w.status = { phase: 'stopped' };
    w.store.setAgentState('ops1', state);
    expect(await w.refresh()).toBe(false);
    expect(w.provider.stop).not.toHaveBeenCalled();
    expect(w.provider.start).not.toHaveBeenCalled();
    expect(hold(w)).toBeUndefined();
  });

  it('does not stop anything when the durable intent cannot be saved', async () => {
    const w = world();
    vi.spyOn(w.store, 'setAgentHold').mockImplementationOnce(() => { throw new Error('intent write refused'); });
    await expect(w.refresh()).rejects.toThrow('intent write refused');
    expect(w.provider.stop).not.toHaveBeenCalled();
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it('retries an interruption before the stop acted and leaves the reservation free after failure', async () => {
    const w = world();
    w.provider.stop.mockRejectedValueOnce(new Error('exit before stop'));
    await expect(w.refresh()).rejects.toThrow('exit before stop');
    expect(hold(w)).toBeDefined();
    expect(isBusy('ops1')).toBe(false);
    await w.restart();
    expect(await w.refresh()).toBe(true);
    expect(hold(w)).toBeUndefined();
  });

  it('keeps a failed start owed and uses the next boot\'s current tool list', async () => {
    const w = world();
    w.provider.start.mockRejectedValueOnce(new Error('start refused'));
    await expect(w.refresh()).rejects.toThrow('start refused');
    expect(hold(w)).toBeDefined();
    await w.restart();
    expect(await w.refresh('newer-tools')).toBe(true);
    expect(w.store.appliedAppVersion('ops1')).toBe('newer-tools');
    expect(w.provider.stop).toHaveBeenCalledTimes(1);
    expect(hold(w)).toBeUndefined();
  });

  it.each(['setAppliedAppVersion', 'clearAgentHold'] as const)('a final %s failure rolls back the records and leaves recovery possible after reopening the database', async (method) => {
    const w = world();
    vi.spyOn(w.store, method).mockImplementationOnce(() => { throw new Error('final write refused'); });
    await expect(w.refresh()).rejects.toThrow('final write refused');
    expect(w.status.phase).toBe('running');
    expect(w.store.appliedAppVersion('ops1')).toBe('old-tools');
    expect(hold(w)).toBeDefined();
    await w.restart();
    expect(await w.refresh()).toBe(true);
    expect(w.store.appliedAppVersion('ops1')).toBe('new-tools');
    expect(hold(w)).toBeUndefined();
  });

  it('an interrupted owner Stop cancels the owed restart before Docker stops it', async () => {
    const w = world(); owe(w);
    const power = createPower({ store: w.store, providerFor: w.providerFor, disownPauseOnStop: () => {} } as never);
    w.provider.stop.mockImplementationOnce(async () => {
      expect(hold(w)).toBeUndefined();
      w.status = { phase: 'stopped' };
      throw new Error('exit during owner stop');
    });
    await expect(power.stopRunning('ops1', (a) => a)).rejects.toThrow('exit during owner stop');
    await w.restart();
    expect(await w.refresh()).toBe(false);
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it('an interrupted host drain cancels the owed restart before Docker stops it', async () => {
    const w = world(); owe(w);
    const hosts = createHosts({ store: w.store, providerFor: w.providerFor, disownPauseOnStop: () => {}, trace: () => () => {} } as never, {} as never);
    w.provider.stop.mockImplementationOnce(async () => {
      expect(hold(w)).toBeUndefined();
      w.status = { phase: 'stopped' };
      throw new Error('exit during drain');
    });
    const result = await hosts.drain(w.store.getHost('h1')!);
    expect(result.stopped).toBe(0);
    expect(result.skipped).toHaveLength(1);
    await w.restart();
    expect(await w.refresh()).toBe(false);
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it.each(['owner-start', 'owner-stop', 'host-drain', 'budget-pause'] as const)('%s takes over the owed start', async (by) => {
    const w = world(); owe(w);
    w.status = { phase: 'stopped' };
    settleStartsOwedOn(w.store, 'ops1', by);
    await w.restart();
    expect(await w.refresh()).toBe(false);
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it('a rollback discards a start an older release might have superseded', async () => {
    const w = world(); owe(w);
    w.status = { phase: 'stopped' };
    writeFileSync(rollbackMarkPath(w.dbPath), new Date(Date.now() + 1000).toISOString());
    expect(takeRollbackMark(w.store, w.dbPath)?.dropped.map((k) => k.kind)).toContain('ops-tools-restart');
    await w.restart();
    expect(await w.refresh()).toBe(false);
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it('an accepted replacement invalidates the old tools intent before a restart (HB-1790)', async () => {
    const w = world();
    owe(w);
    recordApplied(w.store, 'ops1'); // applying a model to the volume keeps the runtime
    expect(hold(w)).toBeDefined();
    recordApplied(w.store, 'ops1', { workspace: { configPatch: {}, files: {} } } as never);
    await w.restart();
    expect(hold(w)).toBeUndefined();
  });

  it.each(['new-tools', 'old-tools'])('discards the legacy intent and checks the rebuilt manager’s fingerprint (%s, HB-1790)', async tools => {
    const w = world();
    owe(w);
    const at = new Date().toISOString();
    w.store.insertOperation({ id: 'fixture-rebuild', agentId: 'ops1', kind: 'rebuild', requestedAt: at,
      params: {}, status: 'succeeded', bootId: 'fixture-boot', updatedAt: at, finishedAt: at });
    for (let i = 0; i < 50; i++) {
      w.store.insertOperation({ id: 'update-' + i, agentId: 'ops1', kind: 'app-update', requestedAt: at,
        params: {}, status: 'succeeded', bootId: 'fixture-boot', updatedAt: at, finishedAt: at });
    }
    w.store.setAppliedAppVersion('ops1', tools);
    await w.restart();
    const stale = tools !== 'new-tools';
    const owedAtBoot = toolsRestartOwed(w.store, 'ops1', 'new-tools');
    expect(await w.refresh()).toBe(stale);
    expect(owedAtBoot).toBe(stale);
    expect(hold(w)).toBeUndefined();
    expect(w.provider.stop).toHaveBeenCalledTimes(Number(stale));
    expect(w.provider.start).toHaveBeenCalledTimes(Number(stale));
  });

  it('does not apply old restart intent to a replacement container', async () => {
    const w = world(); owe(w);
    w.db.prepare('UPDATE agents SET runtime_ref = ? WHERE id = ?').run('mock://replacement', 'ops1');
    w.store.setAppliedAppVersion('ops1', 'new-tools');
    expect(await w.refresh()).toBe(false);
    expect(hold(w)).toBeUndefined();
    expect(w.provider.stop).not.toHaveBeenCalled();
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it('does not act on a record changed while its status was being read', async () => {
    const w = world(); owe(w);
    w.provider.status.mockImplementationOnce(async () => {
      w.db.prepare('UPDATE agents SET runtime_ref = ? WHERE id = ?').run('mock://replacement', 'ops1');
      return { phase: 'running', healthy: true };
    });
    expect(await w.refresh()).toBe(false);
    expect(w.provider.stop).not.toHaveBeenCalled();
    expect(w.provider.start).not.toHaveBeenCalled();
  });

  it('does not interfere with a lifecycle reservation already held', async () => {
    const w = world();
    const release = markBusy('ops1', 'rebuild');
    try { await expect(w.refresh()).rejects.toThrow('Another operation'); }
    finally { release(); }
    expect(hold(w)).toBeUndefined();
    expect(w.provider.stop).not.toHaveBeenCalled();
  });
});
