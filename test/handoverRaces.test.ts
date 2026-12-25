import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
/**
 * Bot handovers and the changes that run beside them (concurrency review,
 * 2026-10-09). A Telegram swap holds the agent's lifecycle lock from the
 * lease to the row swap, parks a pasted bot only once the agent has stopped,
 * changes nothing when it would not stop, and makes sure a rebuild follows
 * even when one was already queued. A Start waits for that rebuild; removing
 * a member and a model change keep off a volume another operation holds.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentArchiveName } from '../src/orchestrator/backups/backupFiles.js';
import { clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { answerSnapshotRead, as, makeWorld, seedRunningAgent, type World } from './support/world.js';
import { until } from './helpers/until.js';

/** Until `done`, failing with its code if it never comes (test/helpers/until.ts). */
const settle = (done: () => boolean) => until(String(done).replace(/\s+/g, ' '), done);

/** A world with two spare pool bots and a recorded lease/release. */
async function swapWorld(): Promise<{ w: World; id: string; released: string[] }> {
  const w = await makeWorld(undefined, 2);
  const id = await seedRunningAgent(w, { accountId: 'pastedbot' }); // a pasted bot: not in the pool
  const released: string[] = [];
  await w.secrets.put('pool/sparebot', 'spare-bot-token');
  new TelegramPoolProvisioner(w.store.rawDb(), w.secrets);
  w.store.rawDb().prepare("INSERT INTO telegram_pool (username, secret_ref, leased_to) VALUES ('sparebot', 'pool/sparebot', ?)").run(id);
  w.channel.pool.returnUnused = (bot: string) => { released.push(bot); };
  w.channel.provision = async () => ({ poolLease: true, accountId: 'sparebot', secretRef: 'pool/sparebot', deepLink: 'https://t.me/sparebot' });
  w.channel.release = async (acct: string) => { released.push(acct); };
  return { w, id, released };
}

/** Hold the provider's next `method` call for one agent until the test lets it go. */
function hold(provider: MockProvider, method: 'provision' | 'exec', when: (arg: any, argv?: string[]) => boolean) {
  const real = (provider[method] as (...a: unknown[]) => Promise<unknown>).bind(provider);
  let entered!: () => void;
  let release!: () => void;
  const enteredP = new Promise<void>((r) => { entered = r; });
  const gate = new Promise<void>((r) => { release = r; });
  let once = true;
  (provider as any)[method] = async (...args: unknown[]) => {
    if (once && when(args[0], args[1] as string[] | undefined)) {
      once = false;
      entered();
      await gate;
    }
    return real(...args);
  };
  return { entered: enteredP, release };
}


describe('changing the Telegram bot (2026-10-09)', () => {
  it('an agent that will not stop keeps its bot: nothing parked, nothing released, the row unchanged', async () => {
    const { w, id, released } = await swapWorld();
    w.provider.stop = async () => { throw new Error('docker stop timed out'); };
    const res = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/channel/swap`, headers: as(), payload: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/would not stop/);
    // The pasted bot was not put where another agent could lease it.
    expect(w.channel.pool.entries.map((e: { username: string }) => e.username)).not.toContain('pastedbot');
    expect(released).not.toContain('pastedbot');
    expect(released).toContain('sparebot'); // the new lease went back
    expect(w.store.getChannelForAgent(id, 'telegram')!.accountId).toBe('pastedbot');
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
  });

  it('a pasted bot is parked only after the agent stopped', async () => {
    const { w, id } = await swapWorld();
    const order: string[] = [];
    const stop = w.provider.stop.bind(w.provider);
    w.provider.stop = async (ref: string) => { order.push('stop'); return stop(ref); };
    const add = w.channel.pool.addToPool;
    w.channel.pool.addToPool = async (...a: [string, string, string | null]) => { order.push(`park ${a[0]}`); return add(...a); };
    const res = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/channel/swap`, headers: as(), payload: {} });
    expect(res.statusCode).toBe(200);
    expect(order.slice(0, 2)).toEqual(['stop', 'park pastedbot']);
    expect(w.store.getChannelForAgent(id, 'telegram')!.accountId).toBe('sparebot');
  });

  it('holds the lifecycle lock through the farewell: an Archive meanwhile is refused', async () => {
    const { w, id, released } = await swapWorld();
    const farewell = hold(w.provider, 'exec', (_ref, argv) => argv?.[0] === 'message');
    const pending = w.f.inject({ method: 'POST', url: `/v1/agents/${id}/channel/swap`, headers: as(), payload: {} });
    await farewell.entered;
    const archive = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/archive`, headers: as(), payload: {} });
    expect(archive.statusCode).toBe(409);
    farewell.release();
    expect((await pending).statusCode).toBe(200);
    expect(released).toEqual(['pastedbot']);
    expect(w.store.getChannelForAgent(id, 'telegram')!.accountId).toBe('sparebot');
  });
});

describe('a rebuild already queued when the bot changes (2026-10-09)', () => {
  const prev = process.env.HATCHABOT_REBUILD_CONCURRENCY;
  afterEach(() => { if (prev === undefined) delete process.env.HATCHABOT_REBUILD_CONCURRENCY; else process.env.HATCHABOT_REBUILD_CONCURRENCY = prev; });

  /** a1 with a rebuild waiting its turn behind b1's, which is held mid-build. */
  async function queued() {
    process.env.HATCHABOT_REBUILD_CONCURRENCY = '1';
    const { w, id, released } = await swapWorld();
    await seedRunningAgent(w, { id: 'b1', slug: 'other', accountId: 'otherbot' });
    const busyB = hold(w.provider, 'provision', (spec) => spec?.agentId === 'b1');
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/b1/rebuild', headers: as(), payload: {} })).statusCode).toBe(202);
    await busyB.entered;
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: as(), payload: {} })).statusCode).toBe(202);
    return { w, id, released, letB: busyB.release };
  }

  it('a move does not begin under it: the change it carries reaches the agent, and the move works after', async () => {
    const { w, id, letB } = await queued();
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Spare Box', settings: {}, createdAt: 'now' });
    const target = new MockProvider();
    w.providers.set('mock2', target);
    w.provider.daemonId = async () => 'daemon-source';
    target.daemonId = async () => 'daemon-target';
    const move = () => w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host?wait=1`, headers: as(), payload: { hostId: 'h2' } });
    const refused = await move();
    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.json().error).toMatch(/rebuild of this agent is not over yet/);
    expect(w.store.listOperations([id], 5).filter((o) => o.kind === 'move-host')).toEqual([]);
    expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING', hostId: 'h1' });
    letB();
    await settle(() => w.store.listOperations([id], 5).find((o) => o.kind === 'rebuild')?.status === 'succeeded' && w.store.getAgent(id)!.state === 'RUNNING');
    expect(w.store.listOperations([id], 5).find((o) => o.kind === 'rebuild')).toMatchObject({ status: 'succeeded' });
    const moved = await move();
    expect(moved.statusCode, moved.body).toBe(200);
    expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING', hostId: 'h2' });
  });

  it('a rebuild still follows the swap; the agent comes back up on the new bot', async () => {
    const { w, id, letB } = await queued();
    const res = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/channel/swap`, headers: as(), payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json().rebuilding).toBe(true);
    expect(w.store.getAgent(id)!.state).toBe('STOPPED');
    letB();
    // The queued one skips itself (it was kicked while the agent ran); the next one rebuilds it.
    await settle(() => w.store.getAgent(id)!.state === 'RUNNING');
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
    expect(w.store.getChannelForAgent(id, 'telegram')!.accountId).toBe('sparebot');
  });

  it('a Start while that rebuild waits is refused: the container still holds the old bot', async () => {
    const { w, id, letB } = await queued();
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/channel/swap`, headers: as(), payload: {} })).statusCode).toBe(200);
    const start = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/start`, headers: as() });
    expect(start.statusCode).toBe(409);
    expect(start.json().error).toMatch(/being rebuilt/);
    expect((await w.provider.status(w.store.getAgent(id)!.runtimeRef!)).phase).toBe('stopped');
    letB();
    await settle(() => w.store.getAgent(id)!.state === 'RUNNING');
  });
});

/**
 * A change that stops the agent or rewrites its volume (a restore from a
 * backup set, a snapshot restore, a move to another Hatchabot) and a rebuild
 * of it (HB-0489). Begun under a rebuild waiting its turn, it made the
 * rebuild call itself off at its turn: a restore's reapply then cleared what
 * was owed and its undo lost the change, a move's undo started the old
 * container with the change still owed, and a snapshot restore of a running
 * agent owed nothing at all. None begins while a rebuild is pending; and once
 * one has begun, no rebuild is queued until it is over.
 */
describe('a change that stops the agent and a pending rebuild (HB-0489)', () => {
  const prev = process.env.HATCHABOT_REBUILD_CONCURRENCY;
  afterEach(() => { if (prev === undefined) delete process.env.HATCHABOT_REBUILD_CONCURRENCY; else process.env.HATCHABOT_REBUILD_CONCURRENCY = prev; });
  /** What the rebuild carries: a model the container is not made with yet. */
  const CHANGED = 'claude-sonnet-5';
  const DATE = '2026-08-20';
  const REBUILD_PENDING = /^A rebuild of this agent is not over yet\./;

  /** a1 with a backup set, a snapshot and another server to move to; b1 beside it; every call to that server noted, none answered. */
  async function household() {
    process.env.HATCHABOT_REBUILD_CONCURRENCY = '1';
    const peerFetch = vi.fn(async () => { throw new Error('the other server is made up'); });
    const w = await makeWorld(undefined, 0, { peerFetch: peerFetch as never });
    const id = await seedRunningAgent(w);
    await seedRunningAgent(w, { id: 'b1', slug: 'other', accountId: 'otherbot' });
    w.store.insertPeer({ id: 'peer', ownerId: w.owner, name: 'Other', url: 'https://example.invalid', secretRef: 'peer/other', createdAt: 'now' });
    await w.secrets.put('peer/other', 'made-up-peer-key');
    // The model the change is to: one its source offers.
    w.store.setAIProfileModels('p1', [CHANGED]);
    const dir = mkdtempSync(join(tmpdir(), 'hatchabot-restore-queued-'));
    vi.stubEnv('HATCHABOT_BACKUP_DIR', dir);
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
    mkdirSync(join(dir, DATE));
    writeFileSync(join(dir, DATE, 'hatchabot.sqlite'), 'db');
    writeFileSync(join(dir, DATE, 'secret-key.env'), 'k');
    writeFileSync(join(dir, DATE, agentArchiveName(w.store.getAgent(id)!.runtimeRef!)), 'that night');
    answerSnapshotRead(w.provider);
    const taken = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/snapshots`, headers: as(), payload: { label: 'before the change' } });
    expect(taken.statusCode, taken.body).toBe(201);
    const queue = w.routes!.services.lifecycle.queue;
    const routes = {
      restore: () => w.f.inject({ method: 'POST', url: '/v1/backups/restore?wait=1', headers: as(), payload: { agentId: id, date: DATE } }),
      snapshot: () => w.f.inject({ method: 'POST', url: `/v1/agents/${id}/snapshots/${taken.json().id}/restore?wait=1`, headers: as() }),
      move: () => w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rehost?wait=1`, headers: as(), payload: { peerId: 'peer' } }),
    };
    const rebuild = () => w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: as(), payload: {} });
    const rebuildOps = () => w.store.listOperations([id], 20).filter((o) => o.kind === 'rebuild');
    const changeApplied = () => settle(() => rebuildOps().some((o) => o.status === 'succeeded') && w.store.getAgent(id)!.state === 'RUNNING'
      && w.store.getAgent(id)!.appliedModel === CHANGED && !queue.isInFlight(id));
    return { w, id, peerFetch, queue, routes, rebuild, rebuildOps, changeApplied };
  }
  /** The model changed and a1's rebuild queued behind b1's, held mid-build until `letB`. */
  async function changeQueued(h: Awaited<ReturnType<typeof household>>) {
    const busyB = hold(h.w.provider, 'provision', (spec) => spec?.agentId === 'b1');
    expect((await h.w.f.inject({ method: 'POST', url: '/v1/agents/b1/rebuild', headers: as(), payload: {} })).statusCode).toBe(202);
    await busyB.entered;
    h.w.store.setAgentModel(h.id, CHANGED);
    expect((await h.rebuild()).statusCode).toBe(202);
    expect(h.queue.isQueued(h.id)).toBe(true);
    return busyB.release;
  }
  const kinds = (h: Awaited<ReturnType<typeof household>>) => h.w.store.listOperations([h.id], 20).map((o) => o.kind);

  it('under a rebuild waiting its turn none begins: nothing stopped or sent, the change applies, and each works after', async () => {
    const h = await household();
    const letB = await changeQueued(h);
    const stops = vi.spyOn(h.w.provider, 'stop');
    const restore = await h.routes.restore();
    expect(restore.statusCode, restore.body).toBe(400);
    expect(restore.json()).toMatchObject({ code: 'rebuild_waiting', error: 'A rebuild of this agent is not over yet. Restore it once that is done.' });
    const snapshot = await h.routes.snapshot();
    expect(snapshot.statusCode, snapshot.body).toBe(409);
    expect(snapshot.json().error).toBe('A rebuild of this agent is not over yet. Restore the snapshot once that is done.');
    const move = await h.routes.move();
    expect(move.statusCode, move.body).toBe(400);
    expect(move.json().error).toBe('A rebuild of this agent is not over yet. Move it once that is done.');
    expect(h.peerFetch).not.toHaveBeenCalled();
    expect(stops).not.toHaveBeenCalled();
    expect(kinds(h).filter((k) => k !== 'rebuild')).toEqual([]);
    expect(h.w.store.getAgent(h.id)).toMatchObject({ state: 'RUNNING' });
    letB();
    await h.changeApplied();
    expect(h.w.store.getAgent(h.id)!.rebuildOnStart).toBeFalsy();
    // Each refusal let go of what it held: once the rebuild is over, each begins.
    const restored = await h.routes.restore();
    expect(restored.statusCode, restored.body).toBe(200);
    expect(h.w.provider.stateStore.get(h.w.store.getAgent(h.id)!.runtimeRef!)!.toString()).toBe('that night');
    expect((await h.routes.snapshot()).statusCode).toBe(200);
    const moved = await h.routes.move();
    expect(moved.json().error).not.toMatch(REBUILD_PENDING);
    expect(h.peerFetch).toHaveBeenCalled();
    expect(h.w.store.getAgent(h.id)).toMatchObject({ state: 'RUNNING', appliedModel: CHANGED });
  });

  it('under a rebuild that is running none begins, and the change applies', async () => {
    const h = await household();
    h.w.store.setAgentModel(h.id, CHANGED);
    const building = hold(h.w.provider, 'provision', (spec) => spec?.agentId === h.id);
    expect((await h.rebuild()).statusCode).toBe(202);
    await building.entered;
    const stops = vi.spyOn(h.w.provider, 'stop');
    // The rebuild holds the agent: each is refused by that hold, before its own check.
    for (const [what, ask] of Object.entries(h.routes)) {
      const r = await ask();
      expect(r.statusCode, `${what}: ${r.body}`).toBe(409);
      expect(r.json().error, what).toBe('Another operation is already running on this agent.');
    }
    expect(h.peerFetch).not.toHaveBeenCalled();
    expect(stops).not.toHaveBeenCalled();
    expect(kinds(h).filter((k) => k !== 'rebuild')).toEqual([]);
    building.release();
    await h.changeApplied();
  });

  // The other order: once a restore or a move has begun, a rebuild asked for
  // is refused, not queued to call itself off at its turn.
  it.each(['restore', 'move'] as const)('once a %s has begun, a rebuild is refused and nothing is queued; asked again after, it applies the change', async (first) => {
    const h = await household();
    h.w.store.setAgentModel(h.id, CHANGED);
    let letGo!: () => void;
    const gate = new Promise<void>((r) => { letGo = r; });
    const entered = vi.fn();
    if (first === 'restore') {
      const real = h.w.provider.importStateFromFile.bind(h.w.provider);
      vi.spyOn(h.w.provider, 'importStateFromFile').mockImplementation(async (...a) => { entered(); await gate; return real(...a); });
    } else {
      h.peerFetch.mockImplementation(async () => { entered(); await gate; throw new Error('the other server is made up'); });
    }
    const begun = h.routes[first]();
    try {
      await until(`the ${first} to be under way`, () => entered.mock.calls.length);
      const refused = await h.rebuild();
      expect(refused.statusCode, refused.body).toBe(409);
      expect(h.rebuildOps()).toEqual([]);
      expect(h.queue.isInFlight(h.id)).toBe(false);
    } finally { letGo(); }
    await begun;
    expect(h.w.store.getAgent(h.id)!.state).toBe('RUNNING');
    expect((await h.rebuild()).statusCode).toBe(202);
    await h.changeApplied();
  });
});

describe('removing a member keeps off a volume another operation holds (2026-10-09)', () => {
  it('is refused while the agent is busy, and they stay a member until it is done', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { members: [{ userId: 'user-guest', displayName: 'Guest', channelUserId: '555' }] });
    markBusy(id);
    const res = await w.f.inject({ method: 'DELETE', url: `/v1/agents/${id}/members/user-guest`, headers: as() });
    expect(res.statusCode).toBe(409);
    expect(w.store.getMembership(id, 'user-guest')!.status).toBe('active');
    clearBusy(id);
    expect((await w.f.inject({ method: 'DELETE', url: `/v1/agents/${id}/members/user-guest`, headers: as() })).statusCode).toBe(200);
    expect(w.store.getMembership(id, 'user-guest')!.status).toBe('revoked');
  });
});

describe('a model change respects the agent’s lifecycle reservation (2026-10-09, HB-1410)', () => {
  it('touches neither the runtime nor the applied record while busy, then applies automatically once free', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const sets: string[][] = [];
    const exec = w.provider.exec.bind(w.provider);
    w.provider.exec = (async (ref: string, argv: string[], opts?: { timeoutMs?: number }) => {
      if (argv[0] === 'models') sets.push(argv);
      return exec(ref, argv, opts);
    }) as typeof w.provider.exec;
    const appliedBefore = 'claude-haiku-4-5';
    w.store.setAIProfileModels('p1', [appliedBefore]);
    w.store.setAgentModel(id, appliedBefore);
    w.store.setAgentApplied(id, 'p1', appliedBefore);
    const free = markBusy(id);
    const res = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/model`, headers: as(), payload: { model: null } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ live: false, staged: false });
    expect(sets).toEqual([]);
    expect(w.store.getAgent(id)!.model ?? null).toBeNull();
    expect(w.store.getAgent(id)!.appliedModel).toBe(appliedBefore);
    expect(w.store.agentHold(id, 'model-apply')).toBeTruthy();
    free();
    // HB-1410: no second request or restart is needed to serve the saved choice.
    await settle(() => w.store.agentHold(id, 'model-apply') === undefined
      && w.store.getAgent(id)?.appliedModel === 'claude-opus-4-8' && sets.length === 1);
    expect(sets).toEqual([['models', 'set', 'anthropic/claude-opus-4-8']]);
    expect(w.store.getAgent(id)).toMatchObject({ appliedProfileId: 'p1', appliedModel: 'claude-opus-4-8' });
    expect(w.store.agentHold(id, 'model-apply')).toBeUndefined();
  });

  it('an explicit change on a free agent still applies once and reports live', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const res = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/model`, headers: as(), payload: { model: null } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ live: true, staged: false });
    expect(w.provider.execLog.filter((argv) => argv[0] === 'models')).toEqual([['models', 'set', 'anthropic/claude-opus-4-8']]);
    expect(w.store.getAgent(id)).toMatchObject({ appliedProfileId: 'p1', appliedModel: 'claude-opus-4-8' });
    expect(w.store.agentHold(id, 'model-apply')).toBeUndefined();
  });
});
