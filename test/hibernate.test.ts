import { afterEach, describe, expect, it, vi } from 'vitest';
import { hibernateAgent, hibernateBlocker, hibernateSweep, NoLongerSleepy, resetHibernateState, telegramHasMail, wakeAgent, wakeSweep, WAKE_GIVE_UP, type HibernateDeps } from '../src/orchestrator/lifecycle/hibernate.js';
import { hibernateAfterMs } from '../src/domain/hibernateAfter.js';
import { CommandNotStartedError, type RuntimeStatus } from '../src/providers/provider.js';
import { reconcileAgents } from '../src/orchestrator/lifecycle/reconcile.js';
import { as, makeWorld, restartWorld, seedRunningAgent, type World } from './support/world.js';
import { worlds, world } from './helpers/trackedWorlds.js';

/**
 * Hibernation: idle agents sleep (stopped, volume kept) and wake when wanted.
 * A gateway holds ~1.2 GiB whether it talks or not, so on a shared host this
 * is the lever on tenants per machine (S7).
 */

const HOUR = 3_600_000;

function depsFor(w: World, over: Partial<HibernateDeps> = {}): HibernateDeps & { events: Array<[string, string]> } {
  const events: Array<[string, string]> = [];
  // One time, as a real conversation's is: read again under the lock, a
  // clock-made one would look like new activity.
  const quiet = new Date(Date.now() - 10 * HOUR).toISOString();
  return { afterWake: () => {},
    store: w.store, secrets: w.secrets, providerFor: () => w.provider,
    lastActiveFor: async () => quiet,
    ownCrons: async () => [],
    isBusy: () => false,
    log: (id) => (event) => { events.push([id, event]); },
    // Telegram with nothing waiting for any bot, unless a test says otherwise: never the real one,
    // which four tests here asked with a made-up token (test/support/noTelegram.ts).
    fetchImpl: (async () => new Response(JSON.stringify({ ok: true, result: [] }))) as typeof fetch,
    events,
    ...over,
  };
}

describe('the idle rule', () => {
  afterEach(() => { delete process.env.HATCHABOT_HIBERNATE_AFTER; });

  it('reads HATCHABOT_HIBERNATE_AFTER as minutes, hours or days; off when unset or 0', () => {
    expect(hibernateAfterMs('90m')).toBe(90 * 60_000);
    expect(hibernateAfterMs('6h')).toBe(6 * HOUR);
    expect(hibernateAfterMs('2d')).toBe(48 * HOUR);
    expect(hibernateAfterMs('3')).toBe(3 * HOUR);
    expect(hibernateAfterMs('0')).toBe(0);
    expect(hibernateAfterMs(undefined)).toBe(0);
    expect(hibernateAfterMs('soon')).toBe(0);
  });

  it('a quiet Telegram agent with no tasks sleeps; busy, recent, Discord, scheduled and opted-out ones stay up', async () => {
    const w = await makeWorld();
    const quiet = await seedRunningAgent(w, { id: 'a1', slug: 'quiet', accountId: 'quietbot' });
    const recent = await seedRunningAgent(w, { id: 'a2', slug: 'recent', accountId: 'recentbot' });
    const busy = await seedRunningAgent(w, { id: 'a3', slug: 'busy', accountId: 'busybot' });
    const discord = await seedRunningAgent(w, { id: 'a4', slug: 'disc', accountId: 'discbot' });
    w.store.insertChannel({ id: 'c-disc', agentId: discord, kind: 'discord', accountId: '1234567890123456789', secretRef: 'chan/disc', deepLink: 'https://discord.example/x', createdAt: 'now' });
    const tasks = await seedRunningAgent(w, { id: 'a5', slug: 'tasks', accountId: 'tasksbot' });
    const awake = await seedRunningAgent(w, { id: 'a6', slug: 'awake', accountId: 'awakebot' });
    w.store.setHibernatePolicy(awake, 'never');
    const base = Date.now();
    const deps = depsFor(w, {
      lastActiveFor: async (a) => new Date(base - (a.id === recent ? 1 : 10) * HOUR).toISOString(),
      isBusy: (id) => id === busy,
      ownCrons: async (a) => (a.id === tasks ? [{ enabled: true }, { enabled: true, system: true }] : [{ enabled: true, system: true }]),
    });
    const now = Date.now();
    expect(await hibernateBlocker(deps, w.store.getAgent(quiet)!, now, 6 * HOUR)).toBeUndefined();
    expect(await hibernateBlocker(deps, w.store.getAgent(recent)!, now, 6 * HOUR)).toBe('active recently');
    expect(await hibernateBlocker(deps, w.store.getAgent(busy)!, now, 6 * HOUR)).toBe('busy');
    expect(await hibernateBlocker(deps, w.store.getAgent(discord)!, now, 6 * HOUR)).toMatch(/Discord or Slack/);
    expect(await hibernateBlocker(deps, w.store.getAgent(tasks)!, now, 6 * HOUR)).toBe('has scheduled tasks');
    expect(await hibernateBlocker(deps, w.store.getAgent(awake)!, now, 6 * HOUR)).toBe('set to stay awake');

    expect(await hibernateSweep(deps, now, 0)).toEqual([]); // off
    expect(await hibernateSweep(deps, now, 6 * HOUR)).toEqual([quiet]);
    const a = w.store.getAgent(quiet)!;
    expect(a.state).toBe('STOPPED');
    expect(a.hibernatedAt).toBeTruthy();
    expect(w.provider.runtimes.get(a.runtimeRef!)?.phase).toBe('stopped');
    expect(deps.events).toContainEqual([quiet, 'agent.hibernated']);
    // Already asleep: the next sweep leaves it (not running) and touches nothing else.
    expect(await hibernateSweep(deps, now, 6 * HOUR)).toEqual([]);
  });

  it('an agent with a required rebuild waiting stays up for it; a check that fails does not hold it (HB-0034)', async () => {
    const w = await makeWorld();
    const due = await seedRunningAgent(w, { id: 'r1', slug: 'due', accountId: 'duebot' });
    const odd = await seedRunningAgent(w, { id: 'r2', slug: 'odd', accountId: 'oddbot' });
    const deps = depsFor(w, { requiredRebuildDue: async (a) => { if (a.id === odd) throw new Error('docker said no'); return a.id === due; } });
    const now = Date.now();
    expect(await hibernateBlocker(deps, w.store.getAgent(due)!, now, 6 * HOUR)).toBe('a required rebuild comes first');
    expect(await hibernateSweep(deps, now, 6 * HOUR)).toEqual([odd]);
    expect(w.store.getAgent(due)!.state).toBe('RUNNING');
  });
});

describe('put to sleep as it stops of its own accord (HB-1175)', () => {
  it('stopped between the ask and the sleep: it may not sleep, and says why; the idle sweep has nothing to report', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    // It crashes (or another Stop lands) after the route's look and before the sleep's own.
    const deps = depsFor(w, { settle: async (agentId) => { w.store.setAgentState(agentId, 'STOPPED'); } });
    // Was: a plain Error, which the route answered 500.
    const sleep = hibernateAgent(deps, w.store.getAgent(id)!, 'by hand');
    await expect(sleep).rejects.toBeInstanceOf(NoLongerSleepy);
    await expect(sleep).rejects.toThrow('it is no longer running');
    expect(w.store.getAgent(id)).toMatchObject({ state: 'STOPPED' });
    expect(w.store.getAgent(id)!.hibernatedAt).toBeUndefined();
    // The sweep reached it as it stopped: no failure in its log.
    const other = await seedRunningAgent(w, { id: 'a2', slug: 'garden', accountId: 'gardenbot' });
    const sweepDeps = depsFor(w, { settle: async (agentId) => { if (agentId === other) w.store.setAgentState(agentId, 'STOPPED'); } });
    expect(await hibernateSweep(sweepDeps, Date.now(), 6 * HOUR)).toEqual([]);
    expect(sweepDeps.events.filter(([, e]) => e === 'hibernate.failed')).toEqual([]);
  });

  it('put to sleep meanwhile (the sweep, or another tap): it is asleep, and that is the answer', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const first = depsFor(w);
    // The sweep's sleep finishes while this one waits to look again.
    const deps = depsFor(w, { settle: async (agentId) => { await hibernateAgent(first, w.store.getAgent(agentId)!, 'quiet'); } });
    const slept = await hibernateAgent(deps, w.store.getAgent(id)!, 'by hand');
    expect(slept).toMatchObject({ id, state: 'STOPPED' });
    expect(slept.hibernatedAt).toBeTruthy();
    // One sleep, not two.
    expect([...first.events, ...deps.events].filter(([, e]) => e === 'agent.hibernated')).toHaveLength(1);
  });
});

describe('when the sleep stop reports an error (HB-1943)', () => {
  afterEach(() => vi.useRealTimers());

  it('keeps the original sleep and wakes for mail sent during the status read', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const agent = w.store.getAgent(id)!;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const stop = w.provider.stop.bind(w.provider);
    let original!: { hibernatedAt: string; hibernateSleepId: string };
    vi.spyOn(w.provider, 'stop').mockImplementationOnce(async ref => {
      const row = w.store.getAgent(id)!;
      original = { hibernatedAt: row.hibernatedAt!, hibernateSleepId: row.hibernateSleepId! };
      await stop(ref);
      throw new Error('stop reply lost');
    });
    const status = w.provider.status.bind(w.provider);
    vi.spyOn(w.provider, 'status').mockImplementationOnce(async ref => {
      const result = await status(ref);
      clock.mockReturnValue(1_800_000_010_000);
      return result;
    });
    const deps = depsFor(w, { fetchImpl: async () => Response.json({ ok: true, result: [
      { update_id: 17, message: { date: 1_799_999_999 } },
      { update_id: 18, message: { date: 1_800_000_005 } },
    ] }) });
    await hibernateAgent(deps, agent, 'by hand');
    expect(w.store.getAgent(id)).toMatchObject({ ...original, state: 'STOPPED', hibernateMark: 17 });
    expect(await wakeSweep(deps)).toEqual([id]);
    expect(await w.provider.status(agent.runtimeRef!)).toMatchObject({ phase: 'running' });
  });

  it('restores RUNNING after a definite refusal even if the gateway is unhealthy', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const agent = w.store.getAgent(id)!;
    const status = vi.spyOn(w.provider, 'status').mockResolvedValueOnce({ phase: 'running', healthy: false });
    vi.spyOn(w.provider, 'stop').mockRejectedValueOnce(new CommandNotStartedError('stop refused', 'Stop did not start.'));
    await expect(hibernateAgent(depsFor(w), agent, 'by hand')).rejects.toThrow('stop refused');
    expect(status).toHaveBeenCalledWith(agent.runtimeRef);
    expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING', hibernatedAt: undefined, hibernateSleepId: undefined, hibernateMark: undefined });
  });

  it('keeps a stop in progress until reconcile observes the container exit', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const agent = w.store.getAgent(id)!;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_800_000_000_000);
    const stop = vi.spyOn(w.provider, 'stop').mockImplementationOnce(async () => {
      // The runner took time to dispatch the stop, then lost the reply.
      vi.setSystemTime(1_800_000_020_000);
      throw new Error('stop reply lost');
    });
    const deps = depsFor(w, { fetchImpl: async () => Response.json({ ok: true, result: [
      { update_id: 18, message: { date: 1_800_000_005 } },
    ] }) });
    await expect(hibernateAgent(deps, agent, 'by hand')).rejects.toThrow('stop reply lost');
    await reconcileAgents(w.store, () => w.provider, () => {}, { markedRunning: () => {} });
    expect(w.store.getAgent(id)).toMatchObject({ state: 'STOPPED', hibernatedAt: new Date(1_800_000_000_000).toISOString() });
    expect(await wakeSweep(deps)).toEqual([]);
    // Docker finishes that same stop without a second request.
    w.provider.runtimes.get(agent.runtimeRef!)!.phase = 'stopped';
    await reconcileAgents(w.store, () => w.provider, () => {}, { markedRunning: () => {} });
    expect(await wakeSweep(deps)).toEqual([id]);
    expect(stop).toHaveBeenCalledOnce();
  });

  describe.each(['absent', 'error'] as const)('a container reporting %s', phase => {
    it.each(['stop check', 'reconcile'])('clears the sleep and records the failure at the %s', async when => {
      const w = await world();
      const id = await seedRunningAgent(w);
      const agent = w.store.getAgent(id)!;
      const result: RuntimeStatus = phase === 'absent' ? { phase } : { phase, message: 'container is dead' };
      const status = vi.spyOn(w.provider, 'status').mockResolvedValue(result);
      if (when === 'reconcile') status.mockResolvedValueOnce({ phase: 'unknown' });
      vi.spyOn(w.provider, 'stop').mockRejectedValueOnce(new Error('stop failed'));
      const deps = depsFor(w);
      await expect(hibernateAgent(deps, agent, 'by hand')).rejects.toThrow('stop failed');
      if (when === 'reconcile') await reconcileAgents(w.store, () => w.provider, () => {}, { markedRunning: () => {} });
      expect(w.store.getAgent(id)).toMatchObject({
        state: 'FAILED', stateReason: expect.stringContaining(phase === 'absent' ? 'missing' : 'container is dead'),
        hibernatedAt: undefined, hibernateSleepId: undefined, hibernateMark: undefined,
      });
    });
  });

  it.each(['stopped', 'running'] as const)('keeps the sleep until reconcile can see the %s container', async phase => {
    let w = await world();
    const id = await seedRunningAgent(w);
    const agent = w.store.getAgent(id)!;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_800_000_000_000);
    const stop = w.provider.stop.bind(w.provider);
    let original!: { hibernatedAt: string; hibernateSleepId: string };
    vi.spyOn(w.provider, 'stop').mockImplementationOnce(async ref => {
      const row = w.store.getAgent(id)!;
      original = { hibernatedAt: row.hibernatedAt!, hibernateSleepId: row.hibernateSleepId! };
      if (phase === 'stopped') await stop(ref);
      throw new Error('stop reply lost');
    });
    vi.spyOn(w.provider, 'status').mockImplementationOnce(async () => {
      vi.setSystemTime(1_800_000_020_000);
      if (phase === 'stopped') throw new Error('status reply lost');
      return { phase: 'unknown' };
    });
    const fetchImpl = vi.fn(async () => Response.json({ ok: true, result: [
      { update_id: 18, message: { date: 1_800_000_005 } },
    ] }));
    await expect(hibernateAgent(depsFor(w, { fetchImpl }), agent, 'by hand')).rejects.toThrow('stop reply lost');
    w = await restartWorld(w);
    worlds.push(w);
    resetHibernateState();
    const deps = depsFor(w, { fetchImpl });
    const start = vi.spyOn(w.provider, 'start').mockRejectedValue(new Error('runner offline'));
    for (let poll = 0; poll < WAKE_GIVE_UP; poll++) expect(await wakeSweep(deps)).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(w.store.getAgent(id)).toMatchObject({ ...original, state: 'STOPPED' });
    start.mockRestore();
    vi.setSystemTime(1_800_000_040_000);
    await reconcileAgents(w.store, () => w.provider, () => {}, { markedRunning: () => {} });
    if (phase === 'stopped') {
      expect(w.store.getAgent(id)).toMatchObject({ ...original, hibernateMark: Number.MAX_SAFE_INTEGER });
      expect(await wakeSweep(deps)).toEqual([id]);
    } else {
      expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING', hibernatedAt: undefined, hibernateSleepId: undefined, hibernateMark: undefined });
    }
  });
});

describe('one sweep of each kind at a time (HB-1622)', () => {
  it('an idle sweep or a wake sweep started while one runs does nothing; the next after it runs', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { id: 'a1', slug: 'quiet', accountId: 'quietbot', botToken: 'fake-token-Q' });
    const gate = () => { let open!: () => void; const held = new Promise<void>((r) => { open = r; }); return { held, open }; };
    let active = gate(), mail = gate();
    active.open(); mail.open();
    const deps = depsFor(w, {
      lastActiveFor: async () => { await active.held; return new Date(Date.now() - 10 * HOUR).toISOString(); },
      fetchImpl: (async () => { await mail.held; return new Response(JSON.stringify({ ok: true, result: [] })); }) as typeof fetch,
    });
    const listed = vi.spyOn(w.store, 'listAllActiveAgents');
    active = gate();
    const idle = hibernateSweep(deps, Date.now(), 6 * HOUR);
    await new Promise((r) => setTimeout(r, 10));
    expect(await hibernateSweep(deps, Date.now(), 6 * HOUR)).toEqual([]);
    expect(listed).toHaveBeenCalledTimes(1);
    active.open();
    await idle;
    if (w.store.getAgent(id)!.state !== 'STOPPED') await hibernateAgent(deps, w.store.getAgent(id)!, 'test');
    mail = gate();
    const wake = wakeSweep(deps);
    await new Promise((r) => setTimeout(r, 10));
    expect(await wakeSweep(deps)).toEqual([]);
    expect(listed).toHaveBeenCalledTimes(2);
    mail.open();
    expect(await wake).toEqual([]);
    expect(await wakeSweep(deps)).toEqual([]);
    expect(listed).toHaveBeenCalledTimes(3);
    await hibernateSweep(deps, Date.now(), 6 * HOUR);
    expect(listed).toHaveBeenCalledTimes(4);
  });

  it.each(['older', 'newer'])('keeps the later sleep’s time and mark when the %s read finishes first (HB-1643)', async order => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { botToken: 'fake-token-Q' });
    let finishA!: (answer: Response) => void, finishB!: (answer: Response) => void;
    const firstRead = new Promise<Response>(resolve => { finishA = resolve; });
    const secondRead = new Promise<Response>(resolve => { finishB = resolve; });
    const secondBoundary = 1_800_000_000;
    const answer = (mark: number) => Response.json({ ok: true, result: [
      { update_id: mark, message: { date: secondBoundary - 1 } },
      { update_id: mark + 1, message: { date: secondBoundary } },
    ] });
    const fetchImpl = vi.fn().mockReturnValueOnce(firstRead).mockReturnValueOnce(secondRead);
    const deps = depsFor(w, { fetchImpl });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(secondBoundary * 1000 + 999);
    try {
      const first = hibernateAgent(deps, w.store.getAgent(id)!, 'first');
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
      const asleep = w.store.getAgent(id)!;
      const awake = await wakeAgent(deps, asleep, 'opened console');
      const second = hibernateAgent(deps, awake, 'second');
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
      const secondAt = w.store.getAgent(id)!.hibernatedAt;
      expect(secondAt).toBe(asleep.hibernatedAt);
      if (order === 'older') {
        finishA(answer(17));
        await first;
        expect(w.store.getAgent(id)).toMatchObject({ hibernatedAt: secondAt, hibernateMark: Number.MAX_SAFE_INTEGER });
      }
      finishB(answer(42));
      await second;
      if (order === 'newer') { finishA(answer(17)); await first; }
      expect(w.store.getAgent(id)).toMatchObject({ hibernatedAt: secondAt, hibernateMark: 42 });
      fetchImpl.mockResolvedValueOnce(answer(42));
      expect(await wakeSweep(deps)).toEqual([id]);
    } finally { clock.mockRestore(); finishA(answer(17)); finishB(answer(42)); }
  });

  it.each([17, Number.MAX_SAFE_INTEGER])('a delayed poll for mark %s cannot complete or wake a later sleep (HB-1643)', async mark => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { botToken: 'fixture' });
    const t = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t);
    w.store.setAgentState(id, 'STOPPED');
    w.store.setHibernated(id, new Date(t).toISOString(), mark);
    let finishPoll!: (answer: Response) => void, finishSleep!: (answer: Response) => void;
    const fetchImpl = vi.fn().mockReturnValueOnce(new Promise(resolve => { finishPoll = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { finishSleep = resolve; }));
    const deps = depsFor(w, { fetchImpl });
    const reply = (id: number, date: number) => Response.json({ ok: true, result: [{ update_id: id, message: { date } }] });
    const sec = Math.floor(t / 1000);
    const poll = wakeSweep(deps);
    try {
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
      const awake = await wakeAgent(deps, w.store.getAgent(id)!, 'opened console');
      const sleeping = hibernateAgent(deps, awake, 'second');
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
      finishPoll(reply(35, sec));
      expect(await poll).toEqual([]);
      expect(w.store.getAgent(id)).toMatchObject({ state: 'STOPPED', hibernateMark: Number.MAX_SAFE_INTEGER });
      finishSleep(reply(48, sec - 1));
      expect(await sleeping).toMatchObject({ state: 'STOPPED', hibernateMark: 48 });
    } finally { clock.mockRestore(); finishPoll(reply(35, sec)); finishSleep(reply(48, sec - 1)); }
  });

  it('while its bedtime mark is read, a wake poll finds no mail; once read, it asks Telegram again', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { id: 'a1', slug: 'quiet', accountId: 'quietbot', botToken: 'fake-token-Q' });
    let open!: () => void;
    const held = new Promise<void>((r) => { open = r; });
    let asked = 0;
    const deps = depsFor(w, { fetchImpl: (async () => { asked++; await held; return new Response(JSON.stringify({ ok: true, result: [] })); }) as typeof fetch });
    const sleeping = hibernateAgent(deps, w.store.getAgent(id)!, 'test');
    await vi.waitFor(() => expect(asked).toBe(1));
    expect(await telegramHasMail(deps, w.store.getAgent(id)!)).toBe(false);
    expect(asked).toBe(1);
    open();
    await sleeping;
    await telegramHasMail(deps, w.store.getAgent(id)!);
    expect(asked).toBe(2);
  });
});

describe('waking', () => {
  it('a Telegram update waiting for a sleeper wakes it; getUpdates is asked with no offset so nothing is confirmed', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { botToken: 'fake-token-Z' });
    const urls: string[] = [];
    let mail = false;
    const deps = depsFor(w, {
      fetchImpl: (async (u: string | URL | Request) => { urls.push(String(u)); return new Response(JSON.stringify({ ok: true, result: mail ? [{ update_id: 7 }] : [] })); }) as typeof fetch,
    });
    await hibernateSweep(deps, Date.now(), 6 * HOUR);
    expect(w.store.getAgent(id)!.state).toBe('STOPPED');
    expect(await wakeSweep(deps)).toEqual([]);
    expect(urls[0]).toBe('https://api.telegram.org/botfake-token-Z/getUpdates?limit=100&timeout=0');
    mail = true;
    expect(await wakeSweep(deps)).toEqual([id]);
    // Woken: the idle clock restarts at the wake (kept in the store, so a restart cannot forget it).
    expect(w.store.getAgent(id)!.wokenAt).toBeTruthy();
    expect(await hibernateSweep(deps, Date.now(), 6 * HOUR)).toEqual([]);
    expect(await hibernateBlocker(deps, w.store.getAgent(id)!, Date.now(), 6 * HOUR)).toBe('active recently');
    expect(await hibernateBlocker(deps, w.store.getAgent(id)!, Date.now() + 7 * HOUR, 6 * HOUR)).toBeUndefined();
    const a = w.store.getAgent(id)!;
    expect(a.state).toBe('RUNNING');
    expect(a.hibernatedAt).toBeUndefined();
    expect(w.provider.runtimes.get(a.runtimeRef!)?.phase).toBe('running');
    expect(deps.events).toContainEqual([id, 'agent.woken']);
    // The update the gateway had handled but not yet confirmed when the container
    // stopped is still "waiting": it is not mail. Only a newer one is.
    const later = await seedRunningAgent(w, { id: 'b1', slug: 'later', accountId: 'laterbot', botToken: 'fake-token-Y' });
    let waiting = 41;
    deps.fetchImpl = (async (u: string | URL | Request) => new Response(JSON.stringify({ ok: true, result: String(u).includes('fake-token-Y') ? [{ update_id: waiting }] : [] }))) as typeof fetch;
    await hibernateAgent(deps, w.store.getAgent(later)!, 'test');
    expect(w.store.getAgent(later)!.hibernateMark).toBe(41); // the bedtime mark, in the store
    expect(await wakeSweep(deps)).toEqual([]); // update 41 was already there when it slept
    // Telegram answers earliest first: the marked update stays in the page and
    // a newer one behind it is the mail (limit=1 never saw it; 30th audit).
    deps.fetchImpl = (async (u: string | URL | Request) => new Response(JSON.stringify({ ok: true, result: String(u).includes('fake-token-Y') ? [{ update_id: 41 }, { update_id: 42 }] : [] }))) as typeof fetch;
    expect(await wakeSweep(deps)).toEqual([later]);
    // A stopped agent the owner stopped is not a sleeper: nothing wakes it.
    w.store.setAgentState(id, 'STOPPED');
    expect(await wakeSweep(deps)).toEqual([]);
    expect(await wakeAgent(deps, w.store.getAgent(id)!, 'x')).toMatchObject({ state: 'STOPPED' });
  });

  it('a sleeper whose Telegram is slow to answer does not hold up the mail check of the ones after it, and only so many are asked at once (HB-1124)', async () => {
    const w = await makeWorld();
    const slow = await seedRunningAgent(w, { id: 's1', slug: 'slow', accountId: 'slowbot', botToken: 'fake-token-slow' });
    const mail = await seedRunningAgent(w, { id: 'm1', slug: 'mail', accountId: 'mailbot', botToken: 'fake-token-mail' });
    const more = [];
    for (let i = 0; i < 9; i++) more.push(await seedRunningAgent(w, { id: `q${i}`, slug: `quiet${i}`, accountId: `quiet${i}bot`, botToken: `fake-token-q${i}` }));
    let answering = true;
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let inFlight = 0;
    let most = 0;
    const asked: string[] = [];
    const deps = depsFor(w, {
      fetchImpl: (async (u: string | URL | Request) => {
        const url = String(u);
        if (answering) return new Response(JSON.stringify({ ok: true, result: [] }));
        asked.push(url);
        inFlight++; most = Math.max(most, inFlight);
        try {
          // The slow one and the quiet ones wait; the one with mail answers at once.
          if (!url.includes('fake-token-mail')) await held;
          return new Response(JSON.stringify({ ok: true, result: url.includes('fake-token-mail') ? [{ update_id: 7 }] : [] }));
        } finally { inFlight--; }
      }) as typeof fetch,
    });
    for (const id of [slow, mail, ...more]) await hibernateAgent(deps, w.store.getAgent(id)!, 'test');
    answering = false;
    const sweep = wakeSweep(deps);
    try {
      // While the slow one (asked first) still waits, the one with mail is asked and woken.
      await vi.waitFor(() => { if (w.store.getAgent(mail)!.state !== 'RUNNING') throw new Error('not woken yet'); });
      expect(asked[0]).toContain('fake-token-slow');
      expect(w.store.getAgent(slow)!.state).toBe('STOPPED');
    } finally {
      // Never leave a sweep hanging: it holds the one-sweep-at-a-time flag.
      release();
    }
    expect(await sweep).toEqual([mail]);
    expect(asked).toHaveLength(11);
    expect(most).toBe(8);
  });

  // After a week with no updates Telegram starts update_id again at random:
  // the first message of a quiet week can sit BELOW the bedtime mark (2026-09-30).
  it('an update with a lower id than the bedtime mark is mail; the unconfirmed batch just below it is not', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { botToken: 'fake-token-W' });
    let result = [{ update_id: 50000 }];
    const deps = depsFor(w, { fetchImpl: (async () => new Response(JSON.stringify({ ok: true, result }))) as typeof fetch });
    await hibernateAgent(deps, w.store.getAgent(id)!, 'test');
    expect(w.store.getAgent(id)!.hibernateMark).toBe(50000);
    expect(await wakeSweep(deps)).toEqual([]);
    // Two the gateway handled in its last poll, still unconfirmed at bedtime: not mail.
    result = [{ update_id: 49999 }, { update_id: 50000 }];
    expect(await wakeSweep(deps)).toEqual([]);
    // A quiet week later, the marked update expired and a new one arrived far below it.
    result = [{ update_id: 17 }];
    expect(await wakeSweep(deps)).toEqual([id]);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
  });

  it('over the API: asking a sleeper wakes it first; hibernate/wake by hand; start clears the mark; the app sees hibernatedAt', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    // Its tasks cannot be read: not "none", so it stays up (#122).
    w.provider.execResponses.set('cron list', { code: 1, stdout: '', stderr: 'gateway not answering' });
    const unread = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/hibernate`, headers: as() });
    expect(unread.statusCode).toBe(409);
    expect(unread.json().error).toMatch(/Couldn't read its scheduled tasks/);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
    w.provider.execResponses.set('cron list', { code: 0, stdout: '{"jobs":[]}', stderr: '' });
    const asleep = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/hibernate`, headers: as() });
    expect(asleep.statusCode, asleep.body).toBe(200);
    expect(asleep.json()).toMatchObject({ state: 'STOPPED' });
    expect(asleep.json().hibernatedAt).toBeTruthy();
    expect((await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/hibernate`, headers: as() })).json()).toMatchObject({ asleep: true });
    // Ask: the agent is woken and answers (the mock answers whatever it is asked).
    const ask = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/ask`, headers: as(), payload: { text: 'hello?' } });
    expect(ask.statusCode, ask.body).not.toBe(409);
    expect(w.store.getAgent(id)!).toMatchObject({ state: 'RUNNING', hibernatedAt: undefined });
    // By hand again, then start (not wake) also clears the mark.
    await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/hibernate`, headers: as() });
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/wake`, headers: as(OWNER_OTHER) })).statusCode).toBe(404);
    const started = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/start`, headers: as() });
    expect(started.statusCode, started.body).toBe(200);
    expect(w.store.getAgent(id)!.hibernatedAt).toBeUndefined();
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/wake`, headers: as() })).statusCode).toBe(409);
    // Opt out: PATCH hibernate=never, and back.
    expect((await w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: as(), payload: { hibernate: 'never' } })).statusCode).toBe(200);
    expect(w.store.getAgent(id)!.hibernate).toBe('never');
    expect((await w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: as(), payload: { hibernate: null } })).statusCode).toBe(200);
    expect(w.store.getAgent(id)!.hibernate).toBeUndefined();
    // Discord agents may not be put to sleep even by hand.
    w.store.insertChannel({ id: 'c-d', agentId: id, kind: 'discord', accountId: '1234567890123456789', secretRef: 'chan/d', deepLink: 'https://discord.example/y', createdAt: 'now' });
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/hibernate`, headers: as() })).statusCode).toBe(409);
  });
});
const OWNER_OTHER = 'user-other';

describe('the 30th audit: sleepers and the rest of the machine', () => {
  afterEach(() => resetHibernateState());
  it('a moved-away or busy sleeper is not woken by the poll, the button or a consult; a rebuild that ends RUNNING ends the sleep', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { botToken: 'fake-token-M' });
    let busy = false;
    const deps = depsFor(w, {
      isBusy: () => busy,
      fetchImpl: (async () => new Response(JSON.stringify({ ok: true, result: [{ update_id: 9 }] }))) as typeof fetch,
    });
    await hibernateAgent(deps, w.store.getAgent(id)!, 'test');
    // Busy (a move or rebuild holds it): left asleep, no start.
    busy = true;
    expect(await wakeSweep(deps)).toEqual([]);
    expect((await wakeAgent(deps, w.store.getAgent(id)!, 'x')).state).toBe('STOPPED');
    busy = false;
    // Moved to another machine: its copy there polls the bot.
    w.store.setAgentMigratedTo(id, 'moved to the laptop');
    expect(await wakeSweep(deps)).toEqual([]);
    expect(w.provider.runtimes.get(w.store.getAgent(id)!.runtimeRef!)?.phase).toBe('stopped');
    w.store.setAgentMigratedTo(id, null);
    // Any path that makes it RUNNING (here: as a rebuild does) clears the mark, so the next sweep leaves it alone.
    w.store.setAgentState(id, 'RUNNING');
    const a = w.store.getAgent(id)!;
    expect(a.hibernatedAt).toBeUndefined();
    expect(a.wokenAt).toBeTruthy();
    expect(await hibernateBlocker(deps, a, Date.now(), 6 * HOUR)).toBe('active recently');
  });

  it('the management agent never sleeps; a start that keeps failing gives up after a few tries and says so', async () => {
    const w = await makeWorld();
    const ops = await seedRunningAgent(w, { id: 'ops1', slug: 'manager', accountId: 'mgrbot' });
    w.store.setAgentOps(ops, true);
    const deps = depsFor(w);
    const a = { ...w.store.getAgent(ops)!, ops: true };
    expect(await hibernateBlocker(deps, a, Date.now(), 6 * HOUR)).toBe('the management agent');
    const id = await seedRunningAgent(w, { id: 'f1', slug: 'flaky', accountId: 'flakybot', botToken: 'fake-token-F' });
    let waiting = 5;
    const d2 = depsFor(w, { fetchImpl: (async () => new Response(JSON.stringify({ ok: true, result: [{ update_id: waiting }] }))) as typeof fetch });
    await hibernateAgent(d2, w.store.getAgent(id)!, 'test');
    waiting = 6; // mail
    (w.provider as unknown as { opts: { failOn?: 'provision' | 'start' } }).opts.failOn = 'start';
    for (let i = 0; i < WAKE_GIVE_UP; i++) expect(await wakeSweep(d2)).toEqual([]);
    const after = w.store.getAgent(id)!;
    expect(after.state).toBe('STOPPED');
    expect(after.hibernatedAt).toBeUndefined(); // an ordinary stopped agent now: the poll leaves it
    expect(d2.events.filter(([, e]) => e === 'hibernate.wake_failed')).toHaveLength(WAKE_GIVE_UP);
    expect(d2.events).toContainEqual([id, 'hibernate.wake_abandoned']);
    (w.provider as unknown as { opts: { failOn?: 'provision' | 'start' } }).opts.failOn = undefined;
    expect(await wakeSweep(d2)).toEqual([]);
  });

  it('a bot token Telegram refuses is said once and not polled again', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { botToken: 'fake-token-R' });
    let calls = 0;
    const deps = depsFor(w, { fetchImpl: (async () => { calls++; return new Response(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' })); }) as typeof fetch });
    await hibernateAgent(deps, w.store.getAgent(id)!, 'test'); // the bedtime poll is the one refusal
    expect(calls).toBe(1);
    await wakeSweep(deps); await wakeSweep(deps);
    expect(calls).toBe(1);
    expect(deps.events.filter(([, e]) => e === 'hibernate.token_refused')).toHaveLength(1);
  });
});

describe('one wake at a time per agent (HB-1622)', () => {
  afterEach(() => resetHibernateState());
  const gate = () => { let open!: () => void; const held = new Promise<void>((r) => { open = r; }); return { held, open }; };

  it('a wake asked for while one runs shares its start, its result and its failure; one asked after it starts again', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { botToken: 'fake-token-W' });
    const deps = depsFor(w);
    await hibernateAgent(deps, w.store.getAgent(id)!, 'test');
    const start = w.provider.start.bind(w.provider);
    let starts = 0;
    let g = gate();
    w.provider.start = async (ref: string) => { starts++; await g.held; return start(ref); };
    const asleep = w.store.getAgent(id)!;
    const first = wakeAgent(deps, asleep, 'a message');
    const second = wakeAgent(deps, asleep, 'the console');
    await vi.waitFor(() => expect(starts).toBe(1));
    g.open();
    const [a, b] = await Promise.all([first, second]);
    expect(starts).toBe(1);
    expect(a.state).toBe('RUNNING');
    expect(b).toBe(a);
    expect(deps.events.filter(([, e]) => e === 'agent.woken')).toHaveLength(1);

    // A start that fails fails for both, and is not kept: the next wake starts again.
    await hibernateAgent(deps, w.store.getAgent(id)!, 'test');
    g = gate();
    w.provider.start = async () => { starts++; await g.held; throw new Error('its port is taken'); };
    const asleepAgain = w.store.getAgent(id)!;
    const third = wakeAgent(deps, asleepAgain, 'a message');
    const fourth = wakeAgent(deps, asleepAgain, 'the console');
    await vi.waitFor(() => expect(starts).toBe(2));
    g.open();
    await expect(third).rejects.toThrow('its port is taken');
    await expect(fourth).rejects.toThrow('its port is taken');
    expect(starts).toBe(2);
    w.provider.start = start;
    expect((await wakeAgent(deps, w.store.getAgent(id)!, 'a message')).state).toBe('RUNNING');
  });
});

describe('the 2026-10-10 workflow audit', () => {
  afterEach(() => resetHibernateState());
  const tg = (result: unknown[]) => (async () => new Response(JSON.stringify({ ok: true, result }))) as typeof fetch;

  it('activity that cannot be read keeps the agent up; none at all is the record\'s own time (#99)', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const now = Date.now();
    const failing = depsFor(w, { lastActiveFor: async () => { throw new Error('gateway down'); } });
    expect(await hibernateBlocker(failing, w.store.getAgent(id)!, now + 30 * 24 * HOUR, 6 * HOUR)).toBe('its activity could not be read');
    expect(await hibernateSweep(failing, now + 30 * 24 * HOUR, 6 * HOUR)).toEqual([]);
    const none = depsFor(w, { lastActiveFor: async () => undefined });
    expect(await hibernateBlocker(none, w.store.getAgent(id)!, now + 30 * 24 * HOUR, 6 * HOUR)).toBeUndefined();
  });

  it('a message sent after bedtime is mail even when the bedtime read already finds it waiting (#98)', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { botToken: 'fake-token-B' });
    const sec = Math.floor(Date.now() / 1000);
    // The gateway's last message (sent a minute ago, handled, unconfirmed) and one sent after the stop.
    let result: unknown[] = [
      { update_id: 300, message: { message_id: 1, date: sec - 60, text: 'earlier' } },
      { update_id: 301, message: { message_id: 2, date: sec + 5, text: 'are you there?' } },
    ];
    const deps = depsFor(w, { fetchImpl: (async () => new Response(JSON.stringify({ ok: true, result }))) as typeof fetch });
    await hibernateAgent(deps, w.store.getAgent(id)!, 'test');
    expect(w.store.getAgent(id)!.hibernateMark).toBe(300);
    expect(await wakeSweep(deps)).toEqual([id]);
    // Only messages from before bedtime, or a button press with no date: the mark, nothing to wake for.
    const id2 = await seedRunningAgent(w, { id: 'b2', slug: 'second', accountId: 'secondbot', botToken: 'fake-token-C' });
    result = [{ update_id: 500, message: { message_id: 3, date: sec - 30 } }, { update_id: 501, callback_query: { id: 'q1', data: 'yes' } }];
    await hibernateAgent(deps, w.store.getAgent(id2)!, 'test');
    expect(w.store.getAgent(id2)!.hibernateMark).toBe(501);
    expect(await wakeSweep(deps)).toEqual([]);
  });

  it('keeps the mark pending through bedtime and recovery timeouts, then ignores old mail (HB-1944)', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(new DOMException('read timed out', 'TimeoutError'))
      .mockRejectedValueOnce(new DOMException('read timed out', 'TimeoutError'));
    const deps = depsFor(w, { fetchImpl });
    const sleeper = await hibernateAgent(deps, w.store.getAgent(id)!, 'by hand');
    expect(sleeper.hibernateMark).toBe(Number.MAX_SAFE_INTEGER);
    const date = Math.floor(Date.parse(sleeper.hibernatedAt!) / 1000);
    expect(await wakeSweep(deps)).toEqual([]);
    expect(w.store.getAgent(id)!.hibernateMark).toBe(Number.MAX_SAFE_INTEGER);
    deps.fetchImpl = tg([{ update_id: 40, message: { date: date - 1 } }]);
    expect(await wakeSweep(deps)).toEqual([]);
    expect(w.store.getAgent(id)).toMatchObject({ state: 'STOPPED', hibernateMark: 40 });
    expect(await wakeSweep(deps)).toEqual([]);
    deps.fetchImpl = tg([{ update_id: 41, message: { date: date + 1 } }]);
    expect(await wakeSweep(deps)).toEqual([id]);
  });

  it('a button press after a new message cannot carry the bedtime mark past that message (HB-1944)', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const deps = depsFor(w, { fetchImpl: async () => {
      const bedtime = Math.floor(Date.parse(w.store.getAgent(id)!.hibernatedAt!) / 1000);
      return Response.json({ ok: true, result: [
        { update_id: 40, message: { date: bedtime - 1 } },
        { update_id: 41, message: { date: bedtime + 1 } },
        { update_id: 42, callback_query: { data: 'yes' } },
      ] });
    } });
    await hibernateAgent(deps, w.store.getAgent(id)!, 'by hand');
    const asleep = w.store.getAgent(id)!;
    expect(asleep.hibernateMark).toBe(40);
    const date = Math.floor(Date.parse(asleep.hibernatedAt!) / 1000) + 1;
    deps.fetchImpl = tg([{ update_id: 41, message: { date } }]);
    expect(await wakeSweep(deps)).toEqual([id]);
  });

  it('stores mark 40 before a recovery wake so message 41 alone retries a failed start (HB-1944)', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const bedtime = 1_800_000_000;
    w.store.setAgentState(id, 'STOPPED');
    await w.provider.stop(w.store.getAgent(id)!.runtimeRef!);
    w.store.setHibernated(id, new Date(bedtime * 1000).toISOString(), Number.MAX_SAFE_INTEGER);
    const newMessage = { update_id: 41, message: { date: bedtime + 1 } };
    const deps = depsFor(w, { fetchImpl: tg([
      { update_id: 40, message: { date: bedtime - 1 } },
      newMessage,
      { update_id: 42, callback_query: { data: 'yes' } },
    ]) });
    let markAtStart: number | undefined;
    vi.spyOn(w.provider, 'start').mockImplementationOnce(async () => {
      markAtStart = w.store.getAgent(id)!.hibernateMark;
      throw new Error('first start failed');
    });
    expect(await wakeSweep(deps)).toEqual([]);
    expect(markAtStart).toBe(40);
    expect(w.store.getAgent(id)).toMatchObject({ state: 'STOPPED', hibernateMark: 40 });
    deps.fetchImpl = tg([newMessage]);
    expect(await wakeSweep(deps)).toEqual([id]);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
  });

  it('a full page of waiting updates wakes the agent: newer mail may be behind it (#63)', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { botToken: 'fake-token-P' });
    const page = Array.from({ length: 100 }, (_, i) => ({ update_id: 1000 + i }));
    const deps = depsFor(w, { fetchImpl: tg(page) });
    await hibernateAgent(deps, w.store.getAgent(id)!, 'test');
    expect(w.store.getAgent(id)!.hibernateMark).toBe(1099);
    expect(await wakeSweep(deps)).toEqual([id]);
    // Less than a page, all from bedtime: asleep it stays.
    const id2 = await seedRunningAgent(w, { id: 'p2', slug: 'second', accountId: 'secondbot', botToken: 'fake-token-Q' });
    deps.fetchImpl = tg(page.slice(0, 99));
    await hibernateAgent(deps, w.store.getAgent(id2)!, 'test');
    expect(await wakeSweep(deps)).toEqual([]);
  });

  it('a new token saved where Telegram refused the old one is polled again (#100)', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { botToken: 'fake-token-OLD' });
    const asked: string[] = [];
    const deps = depsFor(w, { fetchImpl: (async (u: string | URL | Request) => {
      asked.push(String(u));
      if (String(u).includes('fake-token-OLD')) return new Response(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }));
      return new Response(JSON.stringify({ ok: true, result: [{ update_id: 9 }] }));
    }) as typeof fetch });
    await hibernateAgent(deps, w.store.getAgent(id)!, 'test');
    await wakeSweep(deps);
    expect(asked).toHaveLength(1); // refused once, then left alone
    const ch = w.store.listChannelsForAgent(id).find((c) => c.kind === 'telegram')!;
    await w.secrets.put(ch.secretRef, 'fake-token-NEW');
    expect(await wakeSweep(deps)).toEqual([id]);
    expect(asked.at(-1)).toContain('fake-token-NEW');
  });
});

describe('the 2026-10-11 workflow audit', () => {
  afterEach(() => resetHibernateState());

  it('a restart in the placeholder window: a message sent after bedtime wakes it, the batch from before does not (#218)', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { botToken: 'fake-token-R' });
    const id2 = await seedRunningAgent(w, { id: 'r2', slug: 'second', accountId: 'secondbot', botToken: 'fake-token-S' });
    const sleptAt = Date.now() - 60_000;
    const sec = Math.floor(sleptAt / 1000);
    // Stopped and marked asleep, then the process died before the real mark was written.
    for (const x of [id, id2]) {
      w.store.setAgentState(x, 'STOPPED');
      w.store.setHibernated(x, new Date(sleptAt).toISOString(), Number.MAX_SAFE_INTEGER);
    }
    // A placeholder made by a release before the sleep ID column still recovers by its recorded time.
    w.store.rawDb().prepare('UPDATE agents SET hibernate_sleep_id = NULL WHERE id = ?').run(id);
    const byToken: Record<string, unknown[]> = {
      // The gateway's last, unconfirmed message and the first one sent after bedtime.
      'fake-token-R': [
        { update_id: 700, message: { message_id: 1, date: sec - 30, text: 'thanks' } },
        { update_id: 701, message: { message_id: 2, date: sec + 20, text: 'one more thing' } },
      ],
      // Only the unconfirmed batch (a message and a button press): nothing to wake for.
      'fake-token-S': [{ update_id: 800, message: { message_id: 3, date: sec - 10 } }, { update_id: 801, callback_query: { id: 'q1', data: 'ok' } }],
    };
    const deps = depsFor(w, { fetchImpl: (async (u: string | URL | Request) =>
      new Response(JSON.stringify({ ok: true, result: byToken[/bot([^/]+)\//.exec(String(u))![1]!] ?? [] }))) as typeof fetch });
    expect(await wakeSweep(deps)).toEqual([id]);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
    expect(w.store.getAgent(id2)!.hibernateMark).toBe(801);
    expect(await wakeSweep(deps)).toEqual([]);
    // A newer message for the second one is mail by the mark recovered.
    byToken['fake-token-S']!.push({ update_id: 802, message: { message_id: 4, date: sec + 90 } });
    expect(await wakeSweep(deps)).toEqual([id2]);
  });

  it('"Never sleep" chosen while the idle sweep reads activity keeps the agent up (#219)', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const deps = depsFor(w, { lastActiveFor: async () => {
      w.store.setHibernatePolicy(id, 'never');
      return new Date(Date.now() - 10 * HOUR).toISOString();
    } });
    expect(await hibernateSweep(deps, Date.now(), 6 * HOUR)).toEqual([]);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
    expect(w.store.getAgent(id)!.hibernatedAt).toBeFalsy();
    expect(deps.events).not.toContainEqual([id, 'hibernate.failed']);
    // Hibernate by hand is the owner's own ask: it still works.
    await hibernateAgent(deps, w.store.getAgent(id)!, 'by hand');
    expect(w.store.getAgent(id)!.state).toBe('STOPPED');
  });

  it('a turn that finishes while the sweep reads its tasks keeps the agent up (review, 2026-10-22)', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    let active = new Date(Date.now() - 10 * HOUR).toISOString();
    const deps = depsFor(w, {
      lastActiveFor: async () => active,
      // The slow task read: a conversation turn completes meanwhile, its busy flag clear again.
      ownCrons: async () => { active = new Date().toISOString(); return []; },
    });
    expect(await hibernateSweep(deps, Date.now(), 6 * HOUR)).toEqual([]);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
    expect(deps.events).not.toContainEqual([id, 'hibernate.failed']);
    // Its activity unreadable at the stop: it stays up too.
    const unread = depsFor(w, { lastActiveFor: (() => { let n = 0; return async () => { if (++n > 1) throw new Error('gateway down'); return active; }; })() });
    expect(await hibernateSweep(unread, Date.now() + 30 * 24 * HOUR, 6 * HOUR)).toEqual([]);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
    // Quiet throughout: it sleeps.
    expect(await hibernateSweep(depsFor(w, { lastActiveFor: async () => active }), Date.now() + 30 * 24 * HOUR, 6 * HOUR)).toEqual([id]);
  });
});

describe('the 30th audit: by hand', () => {
  it('the management agent cannot be put to sleep, by hand either', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { id: 'ops9', slug: 'mgr', accountId: 'mgr9bot' });
    w.store.setAgentOps(id, true);
    const res = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/hibernate`, headers: as() });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/management agent/);
  });

  it('while an ask is answering, a sleep by hand is refused with its reason, not a 500 (HB-0887)', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { id: 'ask1', slug: 'asked', accountId: 'askedbot' });
    let answer!: () => void;
    const exec = w.provider.exec.bind(w.provider);
    w.provider.exec = async (ref, argv, opts) => argv[0] === 'agent'
      ? new Promise((r) => { answer = () => r({ code: 0, stdout: 'done', stderr: '' }); })
      : exec(ref, argv, opts);
    const ask = w.f.inject({ method: 'POST', url: `/v1/agents/${id}/ask`, headers: as(), payload: { text: 'hello?' } });
    await vi.waitFor(() => expect(answer).toBeDefined());
    const res = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/hibernate`, headers: as() });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error).toMatch(/^It is busy just now/);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
    answer();
    expect((await ask).statusCode).not.toBe(500);
  });
});

afterEach(async () => { vi.restoreAllMocks(); for (const w of worlds.splice(0)) await w.f.close(); });

describe('sleep and a new scheduled task are judged under the same lock (audit #055)', () => {
  afterEach(() => resetHibernateState());

  it('by hand: a task added while the tasks are read is refused, not put to sleep with the agent', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const original = w.provider.exec.bind(w.provider);
    let began!: () => void, finish!: () => void;
    const reading = new Promise<void>((r) => { began = r; });
    const hold = new Promise<void>((r) => { finish = r; });
    const jobs: Array<{ id: string; enabled: boolean }> = [];
    let first = true;
    w.provider.exec = async (runtime, argv, opts) => {
      if (argv[0] === 'cron' && argv[1] === 'list' && first) {
        first = false;
        const seen = [...jobs]; began(); await hold;
        return { code: 0, stdout: JSON.stringify({ jobs: seen }), stderr: '' };
      }
      if (argv[0] === 'cron' && argv[1] === 'list') return { code: 0, stdout: JSON.stringify({ jobs }), stderr: '' };
      if (argv[0] === 'cron' && argv[1] === 'add') { jobs.push({ id: 'fixture-task', enabled: true }); return { code: 0, stdout: '{"id":"fixture-task"}', stderr: '' }; }
      return original(runtime, argv, opts);
    };
    const sleeping = w.f.inject({ method: 'POST', url: `/v1/agents/${id}/hibernate`, headers: as() });
    await reading;
    const task = { name: 'Fixture reminder', message: 'Read the fixtures', everyMinutes: 15, announce: false };
    const refused = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/crons`, headers: as(), payload: task });
    expect(refused.statusCode).toBe(409);
    finish();
    expect((await sleeping).statusCode).toBe(200);
    expect(jobs).toEqual([]);
    expect(w.store.getAgent(id)!.state).toBe('STOPPED');
    // Awake again with a task: by hand is refused, saying why.
    w.store.setHibernated(id, null);
    w.store.setAgentState(id, 'RUNNING');
    await w.provider.start(w.store.getAgent(id)!.runtimeRef!);
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/crons`, headers: as(), payload: task })).statusCode).toBe(201);
    const again = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/hibernate`, headers: as() });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatch(/scheduled tasks of its own/);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
  });

  it('the idle sweep reads the tasks again under the lock: one added after its first read keeps the agent up', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    let reads = 0;
    const quiet = new Date(Date.now() - 10 * 3_600_000).toISOString();
    const deps: HibernateDeps = { afterWake: () => {},
      store: w.store, secrets: w.secrets, providerFor: () => w.provider,
      lastActiveFor: async () => quiet,
      // The first read (the sweep's) finds none; a task is added before the stop.
      ownCrons: async () => (++reads === 1 ? [] : [{ enabled: true }]),
      isBusy: () => false, log: () => () => {},
    };
    expect(await hibernateSweep(deps, Date.now(), 3_600_000)).toEqual([]);
    expect(reads).toBe(2);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
    expect(w.store.getAgent(id)!.hibernatedAt).toBeFalsy();
  });
});
