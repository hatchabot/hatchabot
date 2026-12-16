import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
/**
 * Bot handovers and the changes that run beside them (concurrency review,
 * 2026-10-09). A Telegram swap holds the agent's lifecycle lock from the
 * lease to the row swap, parks a pasted bot only once the agent has stopped,
 * changes nothing when it would not stop, and makes sure a rebuild follows
 * even when one was already queued. A Start waits for that rebuild; removing
 * a member and a model change keep off a volume another operation holds.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { as, makeWorld, seedRunningAgent, type World } from './support/world.js';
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
