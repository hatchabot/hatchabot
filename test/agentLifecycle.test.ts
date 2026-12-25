import { rebuildMaxAgeDays, rebuildPolicy } from '../src/domain/rebuildPolicy.js';
import { envMap } from '../src/doctor.js';
import { clearLiveSettings, readSetting } from '../src/config/liveSettings.js';
import { AppShutdown } from '../src/util/appShutdown.js';
import * as setup from '../src/orchestrator/provisioning/setup.js';
import * as rebuild from '../src/orchestrator/provisioning/rebuild.js';
import { gate } from './support/patchWorld.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent } from '../src/domain/types.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import { clearBusy, isBusy, markBusy, whileBusy } from '../src/orchestrator/coordination/busy.js';
import type { HibernateDeps } from '../src/orchestrator/lifecycle/hibernate.js';
import { createAgentLifecycle, type AgentLifecycle, type AgentLifecycleDeps } from '../src/orchestrator/lifecycle/agentLifecycle.js';
import { createPower, type PowerDeps } from '../src/orchestrator/lifecycle/power.js';
import { createAutoRebuilds, type AutoRebuildsDeps } from '../src/orchestrator/lifecycle/autoRebuilds.js';
import { createRebuildQueue, type RebuildQueueDeps } from '../src/orchestrator/lifecycle/rebuildQueue.js';
import * as listModule from '../src/orchestrator/lifecycle/agentList.js';
import * as capacityModule from '../src/orchestrator/lifecycle/capacity.js';
import { createAgentRecords, createRecordActivity, type AgentRecordsDeps } from '../src/orchestrator/lifecycle/agentRecords.js';
import { beginOperation } from '../src/orchestrator/coordination/operations.js';
import { semaphore } from '../src/util/queues.js';
import { createDefaultAliases } from '../src/orchestrator/lifecycle/defaultAliases.js';
import { until } from './helpers/until.js';
import { MemSecrets } from './helpers/memSecrets.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

/**
 * The agent lifecycle service (HB-0808 step 11): the setup and rebuild
 * queue, the machine's own rebuilds and their settings, Start, Stop, sleep and
 * wake, driven with no HTTP server. A real store on an in-memory database, a
 * MockProvider for the machine, and plain functions for what the service asks
 * of its process.
 */
const OWNER = 'user-owner';

interface World {
  store: Store;
  provider: MockProvider;
  life: AgentLifecycle;
  events: Array<{ agentId?: string; event: string; detail: Record<string, unknown> }>;
  calls: string[];
  /** An agent with a container on the machine. */
  agent(id: string, over?: Partial<Agent>): Agent;
}

const built: AgentLifecycle[] = [];
let worldNo = 0;
afterEach(() => {
  for (const l of built.splice(0)) l.stop();
  vi.restoreAllMocks();
  delete process.env.HATCHABOT_REBUILD_CONCURRENCY;
  delete process.env.HATCHABOT_REBUILD_POLICY;
  delete process.env.HATCHABOT_ENV_FILE;
});

type Inputs = Omit<AgentLifecycleDeps, 'queue' | 'rebuilds' | 'power' | 'records' | 'channel'>
  & Omit<AgentRecordsDeps, 'kickProvision' | 'provisionWhenFree' | 'inFlight' | 'callOff'> & RebuildQueueDeps
  & Omit<PowerDeps, 'kickRebuild' | 'isInFlight' | 'rebuildNeedOf' | 'isArchiving'>
  & Pick<AutoRebuildsDeps, 'shutdown' | 'switchPendingFor' | 'activityEvidence' | 'sweepEveryMs'>;

function world(over: Partial<Inputs> = {}): World {
  // Ids unique per world: the busy flag is process-wide.
  const tag = ++worldNo;
  const store = new Store(new Database(':memory:'));
  const provider = new MockProvider();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  const events: World['events'] = [];
  const calls: string[] = [];
  const secrets = new MemSecrets({ map: new Map([['ai/p1', 'made-up-ai-key']]) });
  const providerFor = (hostId: string) => { if (hostId !== 'h1') throw new Error(`no host ${hostId}`); return provider; };
  const trace = (agentId?: string) => (event: string, detail: Record<string, unknown>) => { events.push({ agentId, event, detail }); };
  const hibernateDeps: HibernateDeps = { afterWake: () => {},
    store, secrets, providerFor,
    lastActiveFor: async () => undefined,
    ownCrons: async () => [],
    isBusy: (id) => isBusy(id),
    log: (id) => (event, detail) => trace(id)(event, detail ?? {}),
  };
  const activity = createRecordActivity();
  const inputs: Inputs = {
    deleting: activity.isDeleting,
    store, operations: quietOperations(store), secrets, providerFor, trace, opsDoor: NO_OPS_DOOR,
    channel: { kind: 'telegram', pool: { owns: () => false } } as never,
    embedder: () => undefined,
    runPendingApp: async (id) => { calls.push(`app ${id}`); },
    priorChatIdsOf: () => [],
    browsersNow: async () => undefined,
    logError: () => {},
    peersNotInstalled: () => false,
    inLimitsTurn: (_id, fn) => fn(),
    applyCurrentLimits: async (id) => { calls.push(`limits ${id}`); },
    tellMemoryBudget: async (id) => { calls.push(`budget ${id}`); },
    clearPinsWhenUp: (a) => { calls.push(`up ${a.id}`); },
    disownPauseOnStop: (id) => { calls.push(`disown ${id}`); },
    hibernateDeps: () => hibernateDeps,
    switchPendingFor: () => false,
    activityEvidence: async () => ({ read: true }),
    recoverOperation: async (opId, action) => { calls.push(`recover ${opId} ${action}`); return store.getOperation(opId)!; },
    warn: () => {},
    sweepEveryMs: 0,
    hostGoing: () => undefined,
    connectorFor: () => undefined,
    dmChannelPeople: async () => 0,
    parkArchivedChannels: async () => {},
    forgetSettings: (id) => { calls.push(`forget ${id}`); },
    forgetConversations: (id) => { calls.push(`forget conversations ${id}`); },
    publicAgent: (a, _viewer, extra = {}) => ({ id: a.id, state: a.state, ...extra }),
    noteSelfRestart: () => {},
    swapViewOf: async () => ({}),
    defaultAliasesFor: async () => new Set<string>(),
    conversations: { sessionsFor: async () => undefined, newestActivity: () => undefined, lastActivityFor: async () => undefined, unreadFrom: () => false },
    botDisplayNameFor: async () => undefined,
    warmLocalModels: async () => [],
    peakSinceClear: () => undefined,
    capHitsSince: () => undefined,
    machineBudgetView: () => ({ spent: 0, lastMonth: 0 }),
    ...over,
  };
  const queue = createRebuildQueue(inputs);
  const rebuilds = createAutoRebuilds({ ...inputs, kickRebuild: queue.kickRebuild, isInFlight: queue.isInFlight,
    queueAtOnce: queue.atOnce, queueCounts: queue.counts, setQueueAtOnce: queue.setAtOnce });
  const power = createPower({ ...inputs, kickRebuild: (id, start) => queue.kickRebuild(id, { acceptStart: start.acceptStart, atTurn: start.atTurn }), isInFlight: queue.isInFlight,
    rebuildNeedOf: rebuilds.rebuildNeedOf, isArchiving: activity.isArchiving });
  const records = createAgentRecords({ ...inputs, kickProvision: queue.kickProvision, provisionWhenFree: queue.provisionWhenFree,
    inFlight: queue.inFlight, callOff: queue.callOff }, activity);
  const life = createAgentLifecycle({ ...inputs, queue, rebuilds, power, records });
  built.push(life);
  const agent = (id: string, o: Partial<Agent> = {}): Agent => {
    const full = `${id}-${tag}`;
    const runtimeRef = `docker://${full}`;
    store.insertAgent({
      id: full, ownerId: OWNER, name: id, slug: full, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef,
      persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now', ...o,
    } as never);
    if (o.migratedTo) store.setAgentMigratedTo(full, o.migratedTo);
    // Its container on the mock machine, in the state the record says.
    if (o.runtimeRef !== undefined || !('runtimeRef' in o)) {
      provider.runtimes.set(runtimeRef, {
        instanceRef: `${runtimeRef}#original`,
        spec: { agentId: full, slug: full, workspace: { files: {}, configPatch: { agentId: full, authMode: 'api-key' } }, env: {} },
        phase: (o.state ?? 'RUNNING') === 'RUNNING' ? 'running' : 'stopped',
        purged: false,
      });
    }
    return store.getAgent(full)!;
  };
  return { store, provider, life, events, calls, agent };
}

/** Hold every container build open until released (then it fails), counting how many run at once and in which order they began. */
function holdBuilds(provider: MockProvider) {
  let running = 0, peak = 0;
  const order: string[] = [];
  const release: Array<() => void> = [];
  vi.spyOn(provider, 'provision').mockImplementation(async (spec) => {
    running++; peak = Math.max(peak, running); order.push(spec.agentId);
    await new Promise<void>((r) => release.push(() => { running--; r(); }));
    // Ended there: what follows a container's build (its health wait) is not the queue's.
    throw new Error('made-up build stop');
  });
  return { peak: () => peak, order, releaseAll: () => release.splice(0).forEach((r) => r()), running: () => running };
}

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

describe('the rebuild queue', () => {
  it('runs as many at once as it is set to, in the order asked, and says which wait', async () => {
    process.env.HATCHABOT_REBUILD_CONCURRENCY = '2';
    const w = world();
    const held = holdBuilds(w.provider);
    const ids = ['a', 'b', 'c', 'd'].map((n) => w.agent(n).id);
    try {
      for (const id of ids) expect(w.life.queue.kickRebuild(id)).toBe(true);
      // Held where they got to: two at the provider, two waiting their turn. A
      // gate of three never has both last ones waiting (HB-1631: was 100 ms of sleep).
      await until('two builds at the provider and the last two waiting', () => held.running() === 2 && ids.slice(2).every((id) => w.life.queue.isQueued(id)));
      expect(held.peak()).toBe(2);
      expect(held.order).toEqual(ids.slice(0, 2));
      expect(ids.filter((id) => w.life.queue.isQueued(id))).toEqual(ids.slice(2));
      expect(w.life.queue.counts()).toEqual({ queued: 2, running: 4 });
      expect(w.life.rebuilds.concurrencyView()).toMatchObject({ atOnce: 2, queued: 2, running: 4, max: 12 });
      // Raised while they wait: the next one goes in at once.
      w.life.queue.setAtOnce(3);
      // …and only it: the fourth still waits once the third is at the provider.
      await until('the third build at the provider', () => held.running() >= 3);
      expect(held.order).toEqual(ids.slice(0, 3));
      expect(w.life.queue.isQueued(ids[3]!)).toBe(true);
    } finally { held.releaseAll(); }
    // Each build let go as it begins: the last one gets its slot too.
    const letGo = setInterval(() => held.releaseAll(), 20);
    try { await Promise.all(ids.map((id) => w.life.queue.inFlight(id))); } finally { clearInterval(letGo); }
    expect(held.order).toEqual(ids);
    expect(ids.every((id) => !w.life.queue.isInFlight(id))).toBe(true);
  });

  it('refuses a second rebuild in flight, a copy moved away, one with no container, and one under a long operation', async () => {
    const w = world();
    const held = holdBuilds(w.provider);
    try {
      const a = w.agent('a');
      expect(w.life.queue.kickRebuild(a.id)).toBe(true);
      expect(w.life.queue.kickRebuild(a.id)).toBe(false);
      expect(w.life.queue.inFlight(a.id)).toBeInstanceOf(Promise);
      expect(w.life.queue.kickRebuild(w.agent('moved', { migratedTo: 'elsewhere' }).id)).toBe(false);
      expect(w.life.queue.kickRebuild(w.agent('bare', { runtimeRef: undefined }).id)).toBe(false);
      const held2 = w.agent('held');
      beginOperation(quietOperations(w.store), 'move-host', held2.id, {});
      expect(w.life.queue.kickRebuild(held2.id)).toBe(false);
    } finally { held.releaseAll(); }
  });

  it('one setup or rebuild in flight per agent: held from the kick, shared with every waiter, let go as it ends (HB-1622)', async () => {
    const w = world();
    const held = holdBuilds(w.provider);
    const a = w.agent('a');
    expect(w.life.queue.kickRebuild(a.id)).toBe(true);
    // Held from the kick, before the build has begun.
    expect(w.life.queue.isInFlight(a.id)).toBe(true);
    const running = w.life.queue.inFlight(a.id);
    expect(w.life.queue.inFlight(a.id)).toBe(running);
    // A setup is not started beside it, and a second rebuild is refused.
    w.life.queue.kickProvision(a.id);
    expect(w.life.queue.inFlight(a.id)).toBe(running);
    expect(w.life.queue.kickRebuild(a.id)).toBe(false);
    // After a handover, another follows the one in flight.
    expect(w.life.queue.rebuildAfterHandover(a.id)).toBe(true);
    await tick();
    expect(held.order).toEqual([a.id]);
    // Its build fails: those waiting on it are let in after it is let go.
    let freeWhenWaitersWake: boolean | undefined;
    const waiter = running!.then(() => { freeWhenWaitersWake = !w.life.queue.isInFlight(a.id) || w.life.queue.inFlight(a.id) !== running; });
    held.releaseAll();
    await waiter;
    expect(freeWhenWaitersWake).toBe(true);
    // The handover's rebuild followed it: a second rebuild of its own.
    await tick();
    expect(w.store.listOperations([a.id], 5).filter((o) => o.kind === 'rebuild')).toHaveLength(2);
    held.releaseAll();
    await w.life.queue.inFlight(a.id);
    await tick();
    expect(w.life.queue.isInFlight(a.id)).toBe(false);
    expect(w.life.queue.counts()).toEqual({ queued: 0, running: 0 });
    // Free again: the next kick is taken at once.
    expect(w.life.queue.kickRebuild(a.id)).toBe(true);
    held.releaseAll();
    const last = w.life.queue.inFlight(a.id);
    const letGo = setInterval(() => held.releaseAll(), 20);
    try { await last; } finally { clearInterval(letGo); }
  });

  it('a rebuild called off while it waits skips itself at its turn', async () => {
    process.env.HATCHABOT_REBUILD_CONCURRENCY = '1';
    const w = world();
    const held = holdBuilds(w.provider);
    const first = w.agent('first'), second = w.agent('second');
    w.life.queue.kickRebuild(first.id);
    w.life.queue.kickRebuild(second.id);
    await tick();
    expect(w.life.queue.isQueued(second.id)).toBe(true);
    w.life.queue.callOff(second.id);
    held.releaseAll();
    await w.life.queue.inFlight(second.id);
    expect(held.order).toEqual([first.id]);
    expect(w.events).toContainEqual({ agentId: second.id, event: 'rebuild.skipped', detail: { why: 'called off by delete or archive' } });
    expect(w.store.listOperations([second.id], 1)[0]).toMatchObject({ kind: 'rebuild', status: 'rolled_back' });
  });

  it('an agent stopped while its rebuild waited is not started: the rebuild is owed to its next start', async () => {
    process.env.HATCHABOT_REBUILD_CONCURRENCY = '1';
    const w = world();
    const held = holdBuilds(w.provider);
    const first = w.agent('first'), second = w.agent('second');
    w.life.queue.kickRebuild(first.id);
    w.life.queue.kickRebuild(second.id);
    await tick();
    w.store.setAgentState(second.id, 'STOPPED');
    held.releaseAll();
    await w.life.queue.inFlight(second.id);
    expect(held.order).toEqual([first.id]);
    expect(w.store.getAgent(second.id)?.rebuildOnStart).toBeTruthy();
    expect(w.store.getAgent(second.id)?.state).toBe('STOPPED');
  });

  it('owes a rebuild with a stamp of its own, and rebuildOrOwe picks now, the next start or nothing', async () => {
    const w = world();
    const held = holdBuilds(w.provider);
    try {
      const stopped = w.agent('s', { state: 'STOPPED' });
      const one = w.life.queue.oweRebuild(stopped.id);
      const two = w.life.queue.oweRebuild(stopped.id);
      expect(Date.parse(two)).toBeGreaterThan(Date.parse(one));
      expect(w.store.getAgent(stopped.id)?.rebuildOnStart).toBe(two);
      expect(w.events.filter((e) => e.event === 'rebuild.owed')).toHaveLength(2);
      expect(w.life.queue.rebuildOrOwe(w.agent('s2', { state: 'STOPPED' }))).toBe('next-start');
      expect(w.life.queue.rebuildOrOwe(w.agent('r'))).toBe('rebuilding');
      expect(w.life.queue.rebuildOrOwe(w.agent('n', { runtimeRef: undefined }))).toBe('not-started');
      const op = w.agent('op', { state: 'STOPPED' });
      beginOperation(quietOperations(w.store), 'move-host', op.id, {});
      expect(w.life.queue.rebuildOrOwe(op)).toBe('not-started');
      expect(w.store.getAgent(op.id)?.rebuildOnStart).toBeFalsy();
    } finally { held.releaseAll(); }
  });

  it('a setup for an answered step waits while another holder has the agent, and stop() ends the wait', async () => {
    const w = world();
    const a = w.agent('p', { state: 'PROVISIONING', pendingAction: { kind: 'telegram_token', received: true } as never });
    const provisions = vi.spyOn(w.provider, 'provision');
    markBusy(a.id);
    const spy = vi.spyOn(global, 'setTimeout');
    w.life.queue.provisionWhenFree(a.id);
    const wait = spy.mock.calls.findIndex((c) => c[1] === 2_000);
    expect(wait).toBeGreaterThanOrEqual(0);
    const clear = vi.spyOn(global, 'clearTimeout');
    w.life.queue.stop();
    // That wait's own timer, not just any (HB-1631: a 50 ms sleep after it checked nothing a 2 s timer could do).
    expect(clear).toHaveBeenCalledWith(spy.mock.results[wait]!.value);
    clearBusy(a.id);
    // Whatever being let go sets off in this step has run.
    await new Promise((r) => setImmediate(r));
    expect(w.life.queue.isInFlight(a.id)).toBe(false);
    expect(provisions).not.toHaveBeenCalled();
  });

  it('semaphore: at most its limit at once, resizable', async () => {
    const gate = semaphore(1);
    await gate.acquire();
    let second = false;
    void gate.acquire().then(() => { second = true; });
    await tick(5);
    expect(second).toBe(false);
    gate.setLimit(2);
    await tick(5);
    expect(second).toBe(true);
    expect(gate.limit).toBe(2);
  });
});

describe('the machine\'s own rebuilds', () => {
  it('under the manual policy the sweep rebuilds nothing', async () => {
    process.env.HATCHABOT_REBUILD_POLICY = 'manual';
    const w = world();
    w.agent('a');
    expect(await w.life.rebuilds.rebuildSweep()).toEqual([]);
  });

  it('refuses a rebuild policy edit inside a multiline value and keeps the previous policy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-policy-'));
    const file = join(dir, 'settings');
    const original = 'OTHER="first line\nHATCHABOT_REBUILD_POLICY=manual\nlast line"\n';
    writeFileSync(file, original);
    vi.stubEnv('HATCHABOT_ENV_FILE', file);
    vi.stubEnv('HATCHABOT_REBUILD_POLICY', 'manual');
    try {
      expect(await world().life.rebuilds.setPolicy('auto')).toMatchObject({ ok: false });
      expect(readFileSync(file, 'utf8')).toBe(original);
      expect(readSetting('HATCHABOT_REBUILD_POLICY')).toBe('manual');
    } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('writes the policy and how many at once to .env, and the queue follows at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-life-'));
    try {
      process.env.HATCHABOT_ENV_FILE = join(dir, '.env');
      writeFileSync(join(dir, '.env'), '# made up\n');
      vi.stubEnv('HATCHABOT_REBUILD_CONCURRENCY', '2');
      vi.stubEnv('HATCHABOT_REBUILD_MAX_AGE_DAYS', '22');
      vi.stubEnv('HATCHABOT_REBUILD_POLICY', 'auto');
      const w = world();
      expect(await w.life.rebuilds.setAtOnce(4)).toEqual({ ok: true });
      expect(w.life.queue.atOnce()).toBe(4);
      expect(world().life.queue.atOnce()).toBe(4);
      expect(await w.life.rebuilds.setPolicy('manual')).toEqual({ ok: true });
      expect(readFileSync(join(dir, '.env'), 'utf8')).toMatch(/HATCHABOT_REBUILD_CONCURRENCY=4[\s\S]*HATCHABOT_REBUILD_POLICY=manual/);
      expect(await w.life.rebuilds.setMaxAgeDays(11)).toEqual({ ok: true });
      expect([rebuildPolicy(), rebuildMaxAgeDays()]).toEqual(['manual', 11]);
      expect(w.events.map((e) => e.event)).toEqual(['rebuild.concurrency_set', 'rebuild.policy_set', 'rebuild.max_age_set']);
      clearLiveSettings();
      const saved = envMap(join(dir, '.env'));
      for (const key of ['HATCHABOT_REBUILD_POLICY', 'HATCHABOT_REBUILD_MAX_AGE_DAYS', 'HATCHABOT_REBUILD_CONCURRENCY']) vi.stubEnv(key, saved[key]);
      expect([rebuildPolicy(), rebuildMaxAgeDays(), world().life.queue.atOnce()]).toEqual(['manual', 11, 4]);
    } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('the sweep\'s interval starts only when asked, and stop() ends it', () => {
    const set = vi.spyOn(global, 'setInterval');
    const clear = vi.spyOn(global, 'clearInterval');
    world();
    expect(set.mock.calls.some((c) => c[1] === 123_000)).toBe(false);
    const w = world({ sweepEveryMs: 123_000 });
    const timer = set.mock.results[set.mock.calls.findIndex((c) => c[1] === 123_000)]?.value;
    expect(timer).toBeTruthy();
    w.life.stop();
    expect(clear).toHaveBeenCalledWith(timer);
  });
});

describe('the default image of a machine, read once for every agent on it (HB-1622)', () => {
  it('one look per machine for ten seconds from its start, shared while it runs; a failed one is not kept', async () => {
    const w = world();
    const a = w.agent('a'), b = w.agent('b');
    let now = 5_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const looks = vi.spyOn(w.provider, 'currentImageInfo');
      await Promise.all([w.life.rebuilds.rebuildNeedOf(a), w.life.rebuilds.rebuildNeedOf(b)]);
      expect(looks).toHaveBeenCalledTimes(1);
      now += 9_999;
      await w.life.rebuilds.rebuildNeedOf(a);
      expect(looks).toHaveBeenCalledTimes(1);
      now += 2;
      looks.mockRejectedValueOnce(new Error('made-up registry trouble'));
      await expect(w.life.rebuilds.rebuildNeedOf(a)).rejects.toThrow('made-up registry trouble');
      expect(looks).toHaveBeenCalledTimes(2);
      await w.life.rebuilds.rebuildNeedOf(b);
      expect(looks).toHaveBeenCalledTimes(3);
    } finally { clock.mockRestore(); }
  });

  it("the fleet default's other tags: one look per machine for ten seconds, and a machine that cannot list its tags has none", async () => {
    const provider = new MockProvider();
    provider.tags = [{ tag: 'runtime:latest', imageId: 'sha256:one' }, { tag: 'runtime:2026.9', imageId: 'sha256:one' }, { tag: 'runtime:old', imageId: 'sha256:two' }] as never;
    const lists = vi.spyOn(provider, 'listImageTags');
    const aliases = createDefaultAliases({ providerFor: () => provider, defaultBase: 'runtime:latest' });
    let now = 5_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const [one, two] = await Promise.all([aliases('h1'), aliases('h1')]);
      expect([...one].sort()).toEqual(['runtime:2026.9', 'runtime:latest']);
      expect(two).toBe(one);
      expect(lists).toHaveBeenCalledTimes(1);
      now += 10_001;
      lists.mockRejectedValueOnce(new Error('made-up docker trouble'));
      expect([...await aliases('h1')]).toEqual([]);
      expect(lists).toHaveBeenCalledTimes(2);
      // The empty answer is an answer: kept for its ten seconds like any other.
      expect([...await aliases('h1')]).toEqual([]);
      expect(lists).toHaveBeenCalledTimes(2);
      expect(() => createDefaultAliases({ providerFor: () => { throw new Error('no such machine'); }, defaultBase: 'runtime:latest' })('gone')).toThrow('no such machine');
    } finally { clock.mockRestore(); }
  });
});

describe('start, stop, sleep and wake', () => {
  it('starts a stopped agent: its limits first, then what runs once it is up', async () => {
    const w = world();
    const a = w.agent('a', { state: 'STOPPED', hibernatedAt: 'then' } as never);
    const r = await w.life.power.startStopped(a, { ownerAsked: true });
    expect(r).toMatchObject({ ok: true, agent: { state: 'RUNNING' } });
    expect(r.rebuilding).toBeUndefined();
    expect(w.store.getAgent(a.id)?.hibernatedAt).toBeFalsy();
    expect(w.calls).toEqual([`limits ${a.id}`, `up ${a.id}`, `budget ${a.id}`]);
  });

  it('a start owed a rebuild is that rebuild', async () => {
    process.env.HATCHABOT_REBUILD_CONCURRENCY = '1';
    const w = world();
    const held = holdBuilds(w.provider);
    try {
      // Another rebuild holds the one slot, so this one waits its turn.
      w.life.queue.kickRebuild(w.agent('first').id);
      await until('the first rebuild holds the slot', () => held.running() === 1);
      const a = w.agent('a', { state: 'STOPPED' });
      w.life.queue.oweRebuild(a.id);
      const r = await w.life.power.startStopped(w.store.getAgent(a.id)!, { ownerAsked: true });
      expect(r).toMatchObject({ ok: true, rebuilding: true });
      expect(w.events.find((e) => e.event === 'rebuild.on_start')?.detail).toEqual({ reasons: ['a change made while it was down'] });
      expect(w.life.queue.isQueued(a.id)).toBe(true);
      // While that rebuild waits its turn, Start is refused in its own words.
      expect(w.life.power.startRefusal(w.store.getAgent(a.id))).toBe('It is being rebuilt; it starts by itself when that is done.');
    } finally { held.releaseAll(); }
  });

  it('refuses a start under a long operation, while busy or archiving, and when not stopped', async () => {
    const w = world();
    const a = w.agent('a', { state: 'STOPPED' });
    expect(w.life.power.startRefusal(undefined)).toBe('Not found');
    expect(w.life.power.startRefusal(w.agent('m', { state: 'STOPPED', migratedTo: 'there' }))).toBe('It moved to there.');
    expect(w.life.power.startRefusal(w.agent('r'))).toBe('Cannot start while RUNNING');
    // The archive's marker is set before its first wait, and Start is refused meanwhile.
    const z = w.agent('z', { state: 'STOPPED' });
    const archived = w.life.records.archive(z, { checkpoint: false, requestedBy: OWNER }, () => 'done');
    expect(w.life.records.isArchiving(z.id)).toBe(true);
    expect(w.life.power.startRefusal(w.store.getAgent(z.id))).toBeTruthy();
    await archived;
    expect(w.life.records.isArchiving(z.id)).toBe(false);
    await whileBusy(a.id, 'start', async reservation => {
      expect(w.life.power.startRefusal(a)).toBe('Another operation is already running on this agent.');
      expect(w.life.power.startRefusal(a, reservation)).toBeUndefined();
    });
    beginOperation(quietOperations(w.store), 'move-host', a.id, {});
    expect(w.life.power.startRefusal(a)).toMatch(/./);
    expect(w.life.power.startRefusal(a)).not.toBe('Another operation is already running on this agent.');
  });

  it('stops a running agent under its lock, the answer made while the lock is held', async () => {
    const w = world();
    const a = w.agent('a');
    let busyInAnswer = false;
    const r = await w.life.power.stopRunning(a.id, (stopped) => { busyInAnswer = isBusy(a.id); return stopped.state; });
    expect(r).toEqual({ ok: true, value: 'STOPPED' });
    expect(busyInAnswer).toBe(true);
    expect(isBusy(a.id)).toBe(false);
    expect(w.calls).toEqual([`disown ${a.id}`]);
    expect(await w.life.power.stopRunning(a.id, () => 'x')).toEqual({ ok: false, error: 'Cannot stop while STOPPED' });
  });

  it('puts an agent to sleep and wakes it', async () => {
    const w = world();
    const a = w.agent('a');
    const slept = await w.life.power.hibernate(a, 'by hand');
    expect(slept).toMatchObject({ state: 'STOPPED' });
    expect(slept.hibernatedAt).toBeTruthy();
    const woken = await w.life.power.wake(slept, 'by hand');
    expect(woken.state).toBe('RUNNING');
    expect(woken.hibernatedAt).toBeFalsy();
  });

  it('says why it does not sleep when hibernation is off', async () => {
    const before = process.env.HATCHABOT_HIBERNATE_AFTER;
    delete process.env.HATCHABOT_HIBERNATE_AFTER;
    try {
      const w = world();
      expect(await w.life.power.sleepView(w.agent('a'))).toEqual({ afterMs: 0, asleep: false, policy: null, blocker: 'hibernation is off on this machine (HATCHABOT_HIBERNATE_AFTER)' });
    } finally { if (before !== undefined) process.env.HATCHABOT_HIBERNATE_AFTER = before; }
  });
});

describe('a held operation', () => {
  it('the owner\'s choice goes to the boot\'s recovery', async () => {
    const w = world();
    const a = w.agent('a');
    const op = beginOperation(quietOperations(w.store), 'move-host', a.id, {});
    const after = await w.life.operations.recover(op.id, 'undo');
    expect(after.id).toBe(op.id);
    expect(w.calls).toEqual([`recover ${op.id} undo`]);
  });
});

describe('an agent\'s record: create, archive, unarchive, delete', () => {
  it('a delete is marked from its start to its end, failed or not, so a second is turned away meanwhile (HB-1622)', async () => {
    const w = world();
    const a = w.agent('d');
    let open!: () => void;
    const held = new Promise<void>((r) => { open = r; });
    expect(w.life.records.isDeleting(a.id)).toBe(false);
    const first = w.life.records.whileDeleting(a.id, async () => { await held; return 'gone'; });
    expect(w.life.records.isDeleting(a.id)).toBe(true);
    expect(w.life.records.isDeleting(w.agent('e').id)).toBe(false);
    open();
    expect(await first).toBe('gone');
    expect(w.life.records.isDeleting(a.id)).toBe(false);
    await expect(w.life.records.whileDeleting(a.id, async () => { throw new Error('made-up teardown failure'); })).rejects.toThrow('made-up teardown failure');
    expect(w.life.records.isDeleting(a.id)).toBe(false);
  });

  const newAgent = (o: Record<string, unknown> = {}) => ({ name: 'Helper', aiProfileId: 'p1', hostId: 'h1', ...o });
  const open = { capProblem: () => undefined, holdName: () => true };

  it('refuses in order: the source, the machine, a machine going, the cap, the name, a rename under way', () => {
    let going: string | undefined;
    const w = world({ hostGoing: () => going });
    const asked: string[] = [];
    const guards = { capProblem: () => { asked.push('cap'); return undefined; }, holdName: (k: string) => { asked.push(k); return true; } };
    expect(w.life.records.create(OWNER, newAgent({ aiProfileId: 'nope' }), guards)).toEqual({ ok: false, status: 400, error: 'Unknown AI profile' });
    expect(w.life.records.create(OWNER, newAgent({ hostId: 'nope' }), guards)).toEqual({ ok: false, status: 400, error: 'Unknown host' });
    going = 'That host is being removed.';
    expect(w.life.records.create(OWNER, newAgent(), guards)).toEqual({ ok: false, status: 409, error: going });
    going = undefined;
    // Nothing above asked for the cap's place or held the name.
    expect(asked).toEqual([]);
    expect(w.life.records.create(OWNER, newAgent(), { ...guards, capProblem: () => 'made-up cap words' })).toEqual({ ok: false, status: 429, error: 'made-up cap words' });
    w.agent('helper');
    w.store.setAgentName(w.store.listAgents(OWNER)[0]!.id, 'Helper');
    expect(w.life.records.create(OWNER, newAgent({ name: `helper-${worldNo}` }), guards)).toMatchObject({ ok: false, status: 409 });
    expect(w.life.records.create(OWNER, newAgent({ name: 'Other' }), { ...guards, holdName: () => false }))
      .toEqual({ ok: false, status: 409, error: 'An agent of yours is being renamed "Other" right now. Pick another name, or try again in a moment.' });
    expect(w.store.listAgents(OWNER)).toHaveLength(1);
  });

  it('makes the record with what its first setup must know, seeds its members once, and starts setup', async () => {
    const w = world();
    const made = w.life.records.create(OWNER, newAgent({ telegram: false, skipPool: true, seedMembers: ['101', '101', '202'] }), open);
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    const a = w.store.getAgent(made.agent.id)!;
    expect(made.agent).toEqual(a);
    expect(a.webOnly).toBe(true);
    expect(w.store.agentHold(a.id, 'skip-pool')).toBe('1');
    expect(w.store.listMemberships(a.id).filter((m) => m.channelUserId).map((m) => m.channelUserId).sort()).toEqual(['101', '202']);
    // Setup is under way (the queue's).
    expect(w.life.queue.isInFlight(a.id)).toBe(true);
    await w.life.queue.inFlight(a.id);
  });

  it('shows the archive\'s step from the click, makes its answer while it shows, and clears it after', async () => {
    const w = world();
    const a = w.agent('a', { state: 'STOPPED' });
    let seenInAnswer: boolean | undefined;
    const p = w.life.records.archive(a, { checkpoint: false, requestedBy: OWNER }, () => { seenInAnswer = w.life.records.isArchiving(a.id); return 'answer'; });
    expect(w.life.records.archivingNow(a.id)?.step).toBe('archiving — stopping it and handing its bot back');
    expect(w.life.records.progressOf(a)).toEqual(w.life.records.archivingNow(a.id));
    const r = await p;
    expect(w.life.records.isArchiving(a.id)).toBe(false);
    if (r.ok) { expect(r.value).toBe('answer'); expect(seenInAnswer).toBe(true); expect(w.store.getAgent(a.id)?.state).toBe('ARCHIVED'); }
    else expect(r.status).toBeGreaterThanOrEqual(409);
    expect(w.events.some((e) => e.event === 'agent.archiving')).toBe(true);
  });

  it('an archive drops what was cached of its conversations once it is archived; one refused keeps them (HB-1362)', async () => {
    const w = world();
    const a = w.agent('a', { state: 'STOPPED' });
    const r = await w.life.records.archive(a, { checkpoint: false, requestedBy: OWNER }, () => 'answer');
    expect(r).toEqual({ ok: true, value: 'answer' });
    expect(w.calls).toContain(`forget conversations ${a.id}`);
    const busy = w.agent('busy', { state: 'STOPPED' });
    markBusy(busy.id);
    expect((await w.life.records.archive(busy, { checkpoint: false, requestedBy: OWNER }, () => 'answer')).ok).toBe(false);
    clearBusy(busy.id);
    expect(w.calls).not.toContain(`forget conversations ${busy.id}`);
  });

  it('brings an archived agent back: setup kicked before its answer is made, its lock let go', async () => {
    const w = world();
    const a = w.agent('a', { state: 'ARCHIVED', runtimeRef: undefined });
    let setupInAnswer: boolean | undefined;
    await w.life.records.restore(a, () => { setupInAnswer = w.life.queue.isInFlight(a.id); return 'ok'; });
    expect(setupInAnswer).toBe(true);
    expect(w.store.getAgent(a.id)?.state).toBe('PROVISIONING');
    await w.life.queue.inFlight(a.id);
  });

  it('marks a delete under way, and lets an answered setup go on after it', async () => {
    const w = world();
    const a = w.agent('a', { state: 'PROVISIONING' });
    w.store.setAgentPendingAction(a.id, { type: 'bot_token', instructions: 'made up', received: true } as never);
    let during: boolean | undefined;
    await w.life.records.whileDeleting(a.id, async () => { during = w.life.records.isDeleting(a.id); });
    expect(during).toBe(true);
    expect(w.life.records.isDeleting(a.id)).toBe(false);
    expect(w.life.queue.isInFlight(a.id)).toBe(true);
    await w.life.queue.inFlight(a.id);
  });

  it('deletes: refused when busy after the wait, parked FAILED when the runtime will not go, else a tombstone', async () => {
    const w = world();
    const busy = w.agent('busy');
    markBusy(busy.id);
    expect(await w.life.records.remove(busy, {}, () => 'x')).toEqual({ ok: false, status: 409, error: 'Another operation is already running on this agent.' });
    expect(w.store.getAgent(busy.id)?.state).toBe('RUNNING');

    const stuck = w.agent('stuck');
    vi.spyOn(w.provider, 'destroy').mockRejectedValueOnce(new Error('made-up docker refusal'));
    expect(await w.life.records.remove(stuck, {}, () => 'x')).toEqual({ ok: false, status: 502, error: "Couldn't remove the agent's runtime — try Delete again in a moment." });
    expect(w.store.getAgent(stuck.id)?.state).toBe('FAILED');

    const a = w.agent('a');
    const r = await w.life.records.remove(a, {}, (tomb) => tomb.state);
    expect(r).toEqual({ ok: true, value: 'DELETED' });
    expect(w.calls).toContain(`forget ${a.id}`);
    expect(w.calls).toContain(`forget conversations ${a.id}`); // HB-0914
    expect(w.calls).not.toContain(`forget conversations ${stuck.id}`); // parked FAILED: still an agent
  });
});

describe('the agent caps', () => {
  afterEach(() => { delete process.env.HATCHABOT_MAX_AGENTS_PER_ACCOUNT; delete process.env.HATCHABOT_MAX_AGENTS_PER_MEMBER; delete process.env.HATCHABOT_MAX_AGENTS_TOTAL; });

  it("the machine's total counts every account's places; a place let go twice, or one never taken, frees nothing more (HB-1622)", () => {
    process.env.HATCHABOT_MAX_AGENTS_TOTAL = '3';
    const w = world();
    w.agent('a');
    const owner = () => true;
    expect(w.life.capacity.claim('r1', OWNER, owner)).toBeUndefined();
    expect(w.life.capacity.claim('r2', 'other-owner', owner)).toBeUndefined();
    expect(w.life.capacity.claim('r3', 'third-owner', owner)).toBe('This server is at its capacity of 3 agents. Ask the host owner to free one up.');
    w.life.capacity.release('r2');
    w.life.capacity.release('r2');
    w.life.capacity.release('never-claimed');
    expect(w.life.capacity.claim('r3', 'third-owner', owner)).toBeUndefined();
    expect(w.life.capacity.claim('r4', 'other-owner', owner)).toBe('This server is at its capacity of 3 agents. Ask the host owner to free one up.');
    w.life.capacity.release('r1'); w.life.capacity.release('r3');
    expect(w.life.capacity.claim('r4', 'other-owner', owner)).toBeUndefined();
    expect(w.life.capacity.claim('r5', 'other-owner', owner)).toBeUndefined();
    expect(w.life.capacity.claim('r6', OWNER, owner)).toBe('This server is at its capacity of 3 agents. Ask the host owner to free one up.');
  });

  it('holds a place per request until it is let go, and asks whether the caller owns the machine only for a member\'s ceiling', () => {
    process.env.HATCHABOT_MAX_AGENTS_PER_ACCOUNT = '3';
    const w = world();
    w.agent('a');
    const member = vi.fn(() => false);
    expect(w.life.capacity.claim('r1', OWNER, member)).toBeUndefined();
    // The same request again takes no second place: one more still fits.
    expect(w.life.capacity.claim('r1', OWNER, member)).toBeUndefined();
    expect(w.life.capacity.claim('r2', OWNER, member)).toBeUndefined();
    expect(member).not.toHaveBeenCalled();
    expect(w.life.capacity.claim('r3', OWNER, member)).toBe("You've reached the limit of 3 agents on this server. Delete one first.");
    w.life.capacity.release('r1');
    expect(w.life.capacity.claim('r3', OWNER, member)).toBeUndefined();
    w.life.capacity.release('r2'); w.life.capacity.release('r3');
    process.env.HATCHABOT_MAX_AGENTS_PER_MEMBER = '1';
    expect(w.life.capacity.claim('r4', OWNER, () => false)).toBe('Members may run up to 1 agents on this server. Delete one first, or ask the host owner.');
    expect(w.life.capacity.claim('r5', OWNER, () => true)).toBeUndefined();
  });
});

describe('the agent list', () => {
  it('omits a replaced Telegram bot’s observed name while a sibling machine waits', async () => {
    const pause = gate();
    const readName = vi.fn(async () => 'Garden helper');
    const w = world({ botDisplayNameFor: readName, swapViewOf: async a => {
      if (a.name === 'slow') { pause.reach(); await pause.held; }
      return {};
    } });
    const garden = w.agent('garden');
    const bind = (accountId: string) => w.store.insertChannel({ id: accountId, accountId, agentId: garden.id, kind: 'telegram',
      secretRef: 'fixture/' + accountId, deepLink: 'https://example.invalid/' + accountId, createdAt: 'now' });
    bind('first');
    const list = () => w.life.list.view(OWNER, { all: false, machineOwner: () => true });
    expect((await list())?.[0]?.botDisplayName).toBe('Garden helper');
    readName.mockClear();
    w.agent('slow');
    const pending = list();
    await pause.reached;
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(readName).toHaveBeenCalledWith(garden.id, 'fixture/first');
      w.store.deleteChannelForAgent(garden.id);
      bind('second');
    } finally { pause.open(); }
    const tile = (await pending)?.find(r => r.id === garden.id);
    expect(tile).toMatchObject({ botUsername: 'second', deepLink: 'https://example.invalid/second' });
    expect(tile?.botDisplayName).toBeUndefined();
  });

  it('lists the viewer\'s agents with their progress and queue mark, and skips a machine that does not answer', async () => {
    const w = world();
    const a = w.agent('a', { state: 'STOPPED' });
    w.life.queue.oweRebuild(a.id);
    const tiles = await w.life.list.view(OWNER, { all: false, machineOwner: () => true });
    expect(tiles?.map((t) => t.id)).toEqual([a.id]);
    expect(tiles?.[0]).toMatchObject({ state: 'STOPPED', role: 'owner' });
    expect(w.life.list.hostKnownAway('h1')).toBe(false);
    (w.provider as unknown as { awake: boolean }).awake = false;
    await w.life.list.view(OWNER, { all: false, machineOwner: () => true });
    expect(w.life.list.hostKnownAway('h1')).toBe(true);
  });
});

it('a rebuild that ends with the agent running asks for the app install waiting for it, leaving a failed one for Try again; one that ends stopped does not (HB-1737)', async () => {
  const asked: Array<[string, unknown]> = [];
  const w = world({ runPendingApp: async (id, opts) => { asked.push([id, opts]); } });
  const up = w.agent('rebuilt-up'), down = w.agent('rebuilt-down');
  vi.spyOn(rebuild, 'rebuildAgent').mockImplementation(async (_deps, id) => {
    if (id === down.id) w.store.setAgentState(id, 'STOPPED');
    return w.store.getAgent(id)!;
  });
  for (const a of [up, down]) {
    expect(w.life.queue.kickRebuild(a.id)).toBe(true);
    await w.life.queue.inFlight(a.id);
  }
  await until('the waiting install asked for after the rebuild', () => asked.length > 0);
  await tick();
  expect(asked).toEqual([[up.id, { failedToo: false }]]);
});

it('keeps the owner watch when setup completes during stop and drains its detached app install', async () => {
  const shutdown = new AppShutdown(vi.fn());
  const install = gate(), provision = gate();
  const w = world({ runPendingApp: async () => { install.reach(); await install.held; } });
  const a = w.agent('new');
  w.store.insertChannel({ id: 'channel', agentId: a.id, kind: 'telegram', accountId: 'kitchenbot', secretRef: 'made-up', deepLink: 'https://example.invalid/bot', createdAt: 'now' });
  vi.spyOn(setup, 'runProvisionSteps').mockImplementation(async () => { provision.reach(); await provision.held; return { agent: a }; });
  const poll = vi.spyOn(w.provider, 'execShellOnVolume');
  shutdown.during(() => w.life.queue.kickProvision(a.id));
  await provision.reached;
  const closed = vi.fn();
  shutdown.last('database', closed);
  const stop = shutdown.stop();
  provision.open();
  await w.life.queue.inFlight(a.id);
  await new Promise<void>((resolve) => setImmediate(resolve));
  try {
    expect(w.store.pairingWindows(a.id)).toHaveLength(1);
    expect(w.store.agentHold(a.id, 'first-contact')).toContain('kitchenbot');
    expect(poll).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
  } finally { install.open(); await stop; }
  await install.reached;
  expect(closed).toHaveBeenCalledOnce();
});

// HB-1698 (5): what follows a Start (its accounts, pins and browser; its
// memory budget's words) and a rebuilt agent's browser sweep were dropped
// promises: a stop closed the database and disposed of the providers under them.
it.each(['clearPinsWhenUp', 'tellMemoryBudget'] as const)("keeps what follows a Start in the stop's drain until it ends: %s (HB-1698)", async (held) => {
  const shutdown = new AppShutdown(vi.fn());
  const after = gate();
  const hold = async () => { after.reach(); await after.held; };
  const w = world({ [held]: hold });
  const a = w.agent('started', { state: 'STOPPED' });
  // As its request runs it: the request has answered once this resolves.
  expect(await shutdown.run(() => w.life.power.startStopped(a, { ownerAsked: true }))).toMatchObject({ ok: true });
  await after.reached;
  const closed = vi.fn();
  shutdown.last('database', closed);
  const stop = shutdown.stop();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).not.toHaveBeenCalled();
  } finally { after.open(); await stop; }
  expect(closed).toHaveBeenCalledOnce();
});

it("keeps a rebuilt agent's browser sweep in the stop's drain until it ends (HB-1698)", async () => {
  const shutdown = new AppShutdown(vi.fn());
  const sweep = gate();
  const w = world({ browsersNow: async () => { sweep.reach(); await sweep.held; } });
  const a = w.agent('browsing');
  w.store.setAgentBrowser(a.id, true);
  vi.spyOn(rebuild, 'rebuildAgent').mockImplementation(async (_deps, id) => w.store.getAgent(id)!);
  shutdown.during(() => w.life.queue.kickRebuild(a.id));
  await sweep.reached;
  // The rebuild is over; its sweep is not.
  await w.life.queue.inFlight(a.id);
  const closed = vi.fn();
  shutdown.last('database', closed);
  const stop = shutdown.stop();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).not.toHaveBeenCalled();
  } finally { sweep.open(); await stop; }
  expect(closed).toHaveBeenCalledOnce();
});

it('hands list and capacity only their declared inputs', () => {
  const list = vi.spyOn(listModule, 'createAgentList');
  const capacity = vi.spyOn(capacityModule, 'createCapacity');
  const w = world({ channel: { kind: 'telegram', get pool(): never { throw Error('pool is still starting'); } } as never });
  const listInputs = list.mock.calls[0]![0];
  expect(Object.keys(listInputs).sort()).toEqual([
    'store', 'providerFor', 'channel', 'publicAgent', 'rebuildNeedOf', 'isQueued', 'progressOf', 'noteSelfRestart',
    'swapViewOf', 'defaultAliasesFor', 'conversations', 'botDisplayNameFor',
    'warmLocalModels', 'peakSinceClear', 'capHitsSince', 'machineBudgetView',
  ].sort());
  expect(Object.keys(listInputs.channel)).toEqual(['pool']);
  expect(() => listInputs.channel.pool).toThrow('pool is still starting');
  expect(capacity.mock.calls[0]).toEqual([{ store: w.store }]);
});
