import { describe, expect, it, onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { CompositeTelegramProvisioner } from '../src/channels/composite.js';
import { TelegramManualProvisioner } from '../src/channels/telegramManual.js';
import { archiveAgent, resumeArchive } from '../src/orchestrator/lifecycle/archive.js';
import type { OthersElsewhere } from '../src/orchestrator/coordination/dockerHold.js';
import { DOCKER_HOLD } from '../src/orchestrator/coordination/dockerHold.js';
import { SimulatedCrash, newBootForTests, setStepHookForTests } from '../src/orchestrator/coordination/operations.js';
import { clearBusy } from '../src/orchestrator/coordination/busy.js';
import { canTransition } from '../src/domain/stateMachine.js';
import { quietOperations } from './helpers/quietOperations.js';
import { MemSecrets } from './helpers/memSecrets.js';
import { testWorld } from './helpers/testWorld.js';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';

/**
 * Archiving exists for one reason: Telegram caps how many bots an account may
 * own, so a parked agent holding a token is pure waste. These cover what has to
 * be true for that trade to be safe — the bot really is reusable afterwards,
 * the people mid-conversation are told, and nothing else about the agent moves.
 */

async function world(opts: { pasted?: boolean } = {}) {
  const calls: Array<{ method: string; body: any }> = [];
  const fetchImpl = (async (url: any, init: any) => {
    calls.push({ method: String(url).split('/').pop()!, body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response('{"ok":true,"result":{"username":"pastedbot"}}', {
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  const db = new Database(':memory:');
  const store = new Store(db);
  const secrets = new MemSecrets();
  const provider = new MockProvider();
  const pool = new TelegramPoolProvisioner(db, secrets, { fetchImpl });
  const channel = new CompositeTelegramProvisioner(pool, new TelegramManualProvisioner(secrets));

  store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAgent({
    id: 'a1', ownerId: 'o', name: 'Budget Tracker', slug: 'ledger', state: 'PROVISIONING',
    aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now',
  });
  const { runtimeRef } = await provider.provision({
    agentId: 'a1', slug: 'ledger',
    workspace: { files: {}, configPatch: { agentId: 'ledger', authMode: 'api-key' } },
    env: {},
  });
  await provider.start(runtimeRef);
  store.setAgentRuntimeRef('a1', runtimeRef);
  store.setAgentState('a1', 'RUNNING');

  // Its bot: leased from the pool, or a token the owner pasted themselves.
  let accountId: string, secretRef: string;
  if (opts.pasted) {
    accountId = 'pastedbot';
    secretRef = `telegram/bot/${accountId}`;
    await secrets.put(secretRef, 'user-token');
  } else {
    await pool.addToPool('poolbot', 'pool-token');
    const ch = await pool.provision({ agentId: 'a1', agentName: 'Budget Tracker', slug: 'ledger' });
    accountId = ch.accountId;
    secretRef = ch.secretRef;
  }
  store.insertChannel({
    id: 'c1', agentId: 'a1', kind: 'telegram', accountId, secretRef,
    deepLink: `https://t.me/${accountId}`, createdAt: 'now',
  });
  // Someone mid-conversation.
  store.insertMembership({
    id: 'm1', agentId: 'a1', userId: 'telegram:900', role: 'user',
    channelUserId: '900', status: 'active', joinedAt: 'now',
  });
  calls.length = 0;

  const deps = { store, operations: quietOperations(store), secrets, provider, channel, log: () => {} };
  return { store, secrets, provider, pool, channel, calls, deps, runtimeRef };
}

describe('archiving frees the bot and keeps the agent', () => {
  it('stops the runtime, returns the bot to the pool, and drops the channel', async () => {
    const { store, provider, pool, deps, runtimeRef } = await world();
    await archiveAgent(deps as any, 'a1');

    const a = store.getAgent('a1')!;
    expect(a.state).toBe('ARCHIVED');
    expect((await provider.status(runtimeRef)).phase).toBe('stopped'); // container kept, not destroyed
    expect(a.runtimeRef).toBe(runtimeRef); //  ...and still ours on restore
    expect(store.getChannelForAgent('a1')).toBeUndefined();
    expect(pool.availableCount()).toBe(1); // the whole point: leasable again
  });

  it('says where the bot went, as it happened: the pool, or not parked when that failed (HB-0476)', async () => {
    const pooled = await world();
    expect(await archiveAgent(pooled.deps as any, 'a1')).toEqual({ bot: { username: 'poolbot', outcome: 'pool' } });
    expect(await archiveAgent(pooled.deps as any, 'a1')).toEqual({}); // already archived: nothing happened to a bot

    const pasted = await world({ pasted: true });
    expect(await archiveAgent(pasted.deps as any, 'a1')).toEqual({ bot: { username: 'pastedbot', outcome: 'pool' } });
    expect(pasted.pool.availableCount()).toBe(1);

    const failed = await world({ pasted: true });
    const events: string[] = [];
    failed.pool.addToPool = async () => { throw new Error('the pool could not store the token'); };
    const r = await archiveAgent({ ...failed.deps, log: (e: string) => events.push(e) } as any, 'a1');
    expect(r).toEqual({ bot: { username: 'pastedbot', outcome: 'not-parked' } });
    expect(events).toContain('archive.recycle_failed');
    expect(failed.store.getAgent('a1')!.state).toBe('ARCHIVED');

    const copied = await world();
    copied.store.setAgentState('a1', 'STOPPED');
    copied.store.setAgentExportedAt('a1', new Date().toISOString());
    expect(await archiveAgent(copied.deps as any, 'a1')).toEqual({ bot: { username: 'poolbot', outcome: 'left-to-copy' } });
  });

  it('tells the members while the bot still wears the agent\'s name', async () => {
    const { calls, deps } = await world();
    await archiveAgent(deps as any, 'a1');

    const sent = calls.filter((c) => c.method === 'sendMessage');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.chat_id).toBe('900');
    // The archived wording must differ from the deleted one: nothing is lost,
    // and the return will be on a different bot.
    expect(sent[0]!.body.text).toMatch(/archived/i);
    expect(sent[0]!.body.text).toMatch(/new bot|NEW bot/);
    expect(sent[0]!.body.text).not.toMatch(/removed/i);
    // No rename is spent here at all — the idle name is parked for later, so a
    // restore can reuse the bot without burning Telegram's rename quota. That
    // also means the goodbye necessarily goes out under the agent's own name.
    expect(calls.filter((c) => c.method === 'setMyName')).toHaveLength(0);
  });

  it('keeps memory, members and settings — only the chat address goes', async () => {
    const { store, deps } = await world();
    await archiveAgent(deps as any, 'a1');
    const a = store.getAgent('a1')!;
    expect(a.name).toBe('Budget Tracker');
    expect(store.listMemberships('a1')).toHaveLength(1);
    // Telegram user ids are global, not per-bot, so the allowlist survives the
    // bot change and nobody has to pair again on restore.
    expect(store.listAllowedChannelUserIds('a1')).toContain('900');
  });

  it('parks a PASTED token in the pool so it is reusable too', async () => {
    // A hand-minted bot is just as scarce — it burns the same BotFather slot.
    const { pool, deps, calls } = await world({ pasted: true });
    await archiveAgent(deps as any, 'a1');
    expect(pool.owns('pastedbot')).toBe(true);
    expect(pool.availableCount()).toBe(1);
    // And its members still get the goodbye, even though the row it was just
    // added under was never leased — the regression this path used to have.
    expect(calls.filter((c) => c.method === 'sendMessage')).toHaveLength(1);
  });

  it('drops a parked "paste a bot token" step instead of taking it along', async () => {
    // Otherwise the archived card asks for a token for an agent that isn't
    // running, and the fleet's needs-attention count never comes down.
    const { store, deps } = await world();
    store.setAgentPendingAction('a1', { type: 'bot_token', instructions: 'x' } as any);
    await archiveAgent(deps as any, 'a1');
    expect(store.getAgent('a1')!.pendingAction).toBeFalsy();
  });

  it('drops an app still waiting to go in, and the secret value it was given (2026-10-10)', async () => {
    const { store, secrets, deps } = await world();
    await secrets.put('app-pending/a1/app_password', '"made-up-app-password"');
    store.setAppPending('a1', { source: '/tmp/demoapp', ref: 'HEAD', values: { app_password: { $secretRef: 'app-pending/a1/app_password' } } });
    await archiveAgent(deps as any, 'a1');
    expect(store.getAppPending('a1')).toBeUndefined();
    expect(secrets.map.has('app-pending/a1/app_password')).toBe(false);
  });

  it('is idempotent — a second archive is not an error', async () => {
    const { store, deps } = await world();
    await archiveAgent(deps as any, 'a1');
    await archiveAgent(deps as any, 'a1');
    expect(store.getAgent('a1')!.state).toBe('ARCHIVED');
  });

  it('expires outstanding invites, which point at a bot that is gone', async () => {
    const { store, deps } = await world();
    store.insertInvite({
      id: 'i1', agentId: 'a1', code: 'abc', role: 'user', createdBy: 'o',
      createdAt: 'now', expiresAt: new Date(Date.now() + 8.64e7).toISOString(),
    });
    await archiveAgent(deps as any, 'a1');
    // Redeeming it would mint a membership on an agent with no bot to talk to.
    expect(store.getInviteByCode('abc')!.redeemedAt).toBeTruthy();
  });
});

describe("an archive's Discord and Slack bots are parked as its stop judged (HB-1766 review 1 #3)", () => {
  // A restart between the stop and the finish, the hold changed meanwhile:
  // the finish parks them as the stop recorded, as the Telegram bot went.
  it.each([[false, 'held'], ['held', false]] as const)('recorded %s at the stop, a hold %s since: the finish after a restart parks them as recorded', async (atStop, since) => {
    const w = await world();
    if (atStop === 'held') w.store.setAgentHold('a1', DOCKER_HOLD, JSON.stringify({ was: 'RUNNING', at: '2026-12-01T08:00:00.000Z' }));
    const parked: Array<OthersElsewhere | undefined> = [];
    const deps = { ...w.deps, parkOtherChannels: async (_a: unknown, elsewhere?: OthersElsewhere) => { parked.push(elsewhere); }, afterStart: () => {} };
    setStepHookForTests((_op, step) => { if (step === 'bot-released') throw new SimulatedCrash(); });
    try { await expect(archiveAgent(deps as never, 'a1')).rejects.toBeInstanceOf(SimulatedCrash); }
    finally { setStepHookForTests(undefined); }
    const op = w.store.listOperations(['a1']).find((o) => o.kind === 'archive')!;
    expect(op.params).toMatchObject({ othersElsewhere: atStop });
    expect(parked).toEqual([]);
    // The restart: the hold is what it is now.
    clearBusy('a1'); newBootForTests();
    if (since === 'held') w.store.setAgentHold('a1', DOCKER_HOLD, JSON.stringify({ was: 'RUNNING', at: '2026-12-01T08:00:00.000Z' }));
    else w.store.rawDb().prepare('DELETE FROM agent_holds WHERE agent_id = ?').run('a1');
    await resumeArchive(deps as never, op.id);
    expect(w.store.getAgent('a1')?.state).toBe('ARCHIVED');
    expect(parked).toEqual([atStop]);
  });
});

describe('the archived state is a resting state, not a broken one', () => {
  it('can be restored or deleted, but not started or rebuilt', () => {
    expect(canTransition('ARCHIVED', 'PROVISIONING')).toBe(true); // Restore
    expect(canTransition('ARCHIVED', 'DELETING')).toBe(true);
    expect(canTransition('ARCHIVED', 'RUNNING')).toBe(false); // no bot to run with
    expect(canTransition('ARCHIVED', 'REBUILDING')).toBe(false);
  });

  it('can be reached from a FAILED agent — a broken one still holds a token', () => {
    expect(canTransition('FAILED', 'ARCHIVED')).toBe(true);
    expect(canTransition('RUNNING', 'ARCHIVED')).toBe(true);
    expect(canTransition('STOPPED', 'ARCHIVED')).toBe(true);
  });
});

it(' unreachable STOPPED record retains its bot lease',async()=>{
 const {store,provider,pool,deps,runtimeRef}=await world();
 store.setAgentState('a1','STOPPED');
 provider.stop=async()=>{throw new Error('fixture runner unreachable');};
 provider.status=async()=>({phase:'unknown'});
 await expect(archiveAgent(deps,'a1')).rejects.toThrow(/not given up/);
 expect(store.getAgent('a1')!.state).toBe('STOPPED');
 expect(store.getChannelForAgent('a1')).toBeDefined();
 expect(pool.availableCount()).toBe(0);
 expect(provider.runtimes.get(runtimeRef)!.phase).toBe('running');
});

/**
 * HB-1781: an archive leaves its pool bot to a downloaded copy (or to its
 * other Docker), and the retire that should take the bot out of the pool is
 * refused, so the bot stays leased to the agent. Its restore leased the same
 * bot back and answered on it beside the copy. Now the lease is marked left
 * to the copy before the retire, and the restore's lease retires it (or
 * leaves it, refused again) and wears another bot, or comes back web-only and
 * says so. Through the routes, as an owner archives and restores.
 */
describe('a pool bot left to a copy whose retire was refused is never worn again by its restore (HB-1781)', () => {
  const OWNER = 'owner-example';
  const H = { 'x-hatchabot-owner': OWNER };
  /** Larder, on the kitchen pool bot, stopped with a copy downloaded (or held for its other Docker), the routes up, the pool refusing its retire `refusals` times. */
  async function larder(opts: { spare: boolean; refusals: number; why: 'a downloaded copy' | 'its other Docker' | 'no copy' }) {
    const w = testWorld();
    onTestFinished(() => w.f.close());
    w.store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    w.store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    await w.secrets.put('ai/p1', 'sk-example');
    const told: string[] = [];
    const pool = new TelegramPoolProvisioner(w.db, w.secrets, {
      fetchImpl: (async () => new Response('{"ok":true,"result":true}', { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch,
      renameBackoffMs: [], goodbyeWaitMs: 0, log: (event, detail) => { told.push(`${event} ${String(detail.username ?? '')}`); },
    });
    const channel = new CompositeTelegramProvisioner(pool, new TelegramManualProvisioner(w.secrets));
    await pool.addToPool('kitchenpoolbot', 'fixture-pool-bot-value', OWNER);
    if (opts.spare) await pool.addToPool('pantrypoolbot', 'fixture-pool-bot-value-2', OWNER);
    // The agent, running on the kitchen bot, then stopped and its copy downloaded (or held for its other Docker).
    const { runtimeRef } = await w.provider.provision({ agentId: 'a1', slug: 'larder', workspace: { files: {}, configPatch: { agentId: 'larder', authMode: 'api-key' } }, env: {} });
    w.store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Larder', slug: 'larder', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    w.store.setAgentRuntimeRef('a1', runtimeRef);
    const lease = await pool.provision({ agentId: 'a1', agentName: 'Larder', slug: 'larder', ownerId: OWNER, exclude: ['pantrypoolbot'] });
    w.store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: lease.accountId, secretRef: lease.secretRef, deepLink: lease.deepLink, createdAt: 'now' });
    w.store.setAgentState('a1', 'RUNNING');
    w.store.setAgentState('a1', 'STOPPED');
    if (opts.why === 'a downloaded copy') w.store.setAgentExportedAt('a1', '2026-12-01T08:00:00.000Z');
    else if (opts.why === 'its other Docker') w.store.setAgentHold('a1', DOCKER_HOLD, JSON.stringify({ was: 'STOPPED', at: '2026-12-01T08:00:00.000Z' }));
    // The pool refuses its retire, the first `refusals` times.
    const remove = pool.removeFromPool.bind(pool);
    let refusals = opts.refusals;
    pool.removeFromPool = async (username, o) => { if (refusals-- > 0) throw new Error('made-up refusal to retire'); return remove(username, o); };
    await w.register({ channel: channel as never });
    return { ...w, pool, told, runtimeRef, kitchenRef: lease.secretRef };
  }
  /** Larder archived with its retire refused, then (after `meanwhile`, a start of the pool's for one) restored and running again. */
  async function leftToCopy(opts: { spare: boolean; refusals: number; why: 'a downloaded copy' | 'its other Docker'; meanwhile?: (w: Awaited<ReturnType<typeof larder>>) => Promise<void> }) {
    const w = await larder(opts);
    const { pool } = w;
    const archived = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/archive', headers: H, payload: {} });
    expect(archived.statusCode, archived.body).toBe(200);
    expect(archived.json().botReturn).toEqual({ username: 'kitchenpoolbot', outcome: opts.why === 'a downloaded copy' ? 'left-to-copy' : 'left-to-other-docker' });
    expect(w.store.listEvents(['a1'], 50).map((e) => e.event)).toContain('bot.retire_failed');
    // Left leased to the agent: no other agent takes it.
    expect(pool.list().find((e) => e.username === 'kitchenpoolbot')?.leasedTo).toBe('a1');
    if (opts.why === 'its other Docker') w.store.rawDb().prepare('DELETE FROM agent_holds WHERE agent_id = ?').run('a1');
    await opts.meanwhile?.(w);
    const restored = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/restore', headers: H, payload: {} });
    expect(restored.statusCode, restored.body).toBe(202);
    await vi.waitFor(() => expect(w.store.getAgent('a1')!.state).toBe('RUNNING'), { timeout: 15_000, interval: 50 });
    return w;
  }
  const leftBy = (w: { store: { rawDb(): { prepare(sql: string): { pluck(): { get(...a: unknown[]): unknown } } } } }, bot: string) =>
    w.store.rawDb().prepare('SELECT left_to_copy FROM telegram_pool WHERE username = ?').pluck().get(bot);

  it('leaves Restore retryable after a refused startup mark until a later start marks the legacy lease', async () => {
    const w = await larder({ spare: false, refusals: 0, why: 'no copy' });
    w.store.deleteChannelForAgent('a1');
    w.store.setAgentState('a1', 'ARCHIVED');
    w.db.exec("CREATE TRIGGER refuse_mark BEFORE UPDATE OF left_to_copy ON telegram_pool BEGIN SELECT RAISE(ABORT, 'made-up-private-mark'); END");
    await w.pool.settleDeletedLeases();
    const restore = () => w.f.inject({ method: 'POST', url: '/v1/agents/a1/restore', headers: H, payload: {} });
    expect((await restore()).statusCode).toBe(409);
    expect(w.store.getAgent('a1')?.state).toBe('ARCHIVED');
    expect(w.store.getChannelForAgent('a1')).toBeUndefined();
    w.db.exec('DROP TRIGGER refuse_mark');
    await w.pool.settleDeletedLeases();
    expect(leftBy(w, 'kitchenpoolbot')).toBe('a1');
    expect((await restore()).statusCode).toBe(202);
    await vi.waitFor(() => expect(w.store.getAgent('a1')?.state).toBe('RUNNING'), { timeout: 15_000, interval: 50 });
    expect(w.store.getChannelForAgent('a1')).toBeUndefined();
  }, 20_000);

  it.each([false, true])('keeps the current restored bot until Change bot commits (legacy mark %s)', async marked => {
    const w = await larder({ spare: true, refusals: 0, why: 'no copy' });
    w.db.exec("UPDATE telegram_pool SET leased_at = '2025-01-01' WHERE leased_to IS NOT NULL");
    if (!marked) w.store.insertOperation({ id: 'past', agentId: 'a1', kind: 'archive', status: 'succeeded', params: { accountId: 'KitchenPoolBot', leaveToCopy: true },
      step: 'archived', bootId: 'previous', requestedAt: '2025-01-01', updatedAt: '2026-12-01' });
    if (marked) w.db.exec("UPDATE telegram_pool SET left_to_copy = leased_to WHERE leased_to IS NOT NULL");
    await w.pool.settleDeletedLeases();
    if (!marked) expect(leftBy(w, 'kitchenpoolbot')).toBeNull();
    expect(w.pool.markLeftToCopy('KitchenPoolBot', 'a1')).toBe(false);
    await w.provider.start(w.runtimeRef);
    const stop = vi.spyOn(w.provider, 'stop').mockRejectedValue(new Error('stop refused'));
    const swap = () => w.f.inject({ method: 'POST', url: '/v1/agents/a1/channel/swap', headers: H, payload: {} });
    const refused = await swap();
    expect(refused.json().error).toContain('It would not stop');
    expect(await w.secrets.get(w.store.getChannelForAgent('a1')!.secretRef)).toBe('fixture-pool-bot-value');
    stop.mockRestore();
    // The operation still explains the live identity even if Activity would ordinarily prune it.
    for (let i = 0; i < 50; i++) w.store.insertOperation({ id: `rebuild-${i}`, agentId: 'a1', kind: 'rebuild', status: 'succeeded',
      params: {}, bootId: 'later', requestedAt: '2027-04-01', updatedAt: '2027-04-01' });
    w.store.pruneOperations('a1', Date.parse('2027-04-02'));
    const replace = vi.spyOn(w.store, 'replaceChannelRow').mockImplementationOnce(() => { throw new Error('row refused'); });
    expect((await swap()).statusCode).toBe(500);
    expect(await w.secrets.get(w.store.getChannelForAgent('a1')!.secretRef)).toBe('fixture-pool-bot-value');
    expect(w.pool.list().find(b => b.username === 'kitchenpoolbot')?.leasedTo).toBe('a1');
    replace.mockRestore();
    await w.pool.settleDeletedLeases();
    expect((await swap()).statusCode).toBe(200);
    expect(w.store.getChannelForAgent('a1')?.accountId).toBe('pantrypoolbot');
    expect(w.pool.owns('kitchenpoolbot')).toBe(false);
  });

  it.each(['a downloaded copy', 'its other Docker'] as const)('left to %s: its restore retires the left bot and wears another', async (why) => {
    const w = await leftToCopy({ spare: true, refusals: 1, why });
    expect(w.store.getChannelForAgent('a1')?.accountId).toBe('pantrypoolbot');
    // Out of the pool, its token here too, as the archive meant; never in what the restored agent runs on.
    expect(w.pool.list().map((e) => e.username)).toEqual(['pantrypoolbot']);
    expect(w.secrets.map.has(w.kitchenRef)).toBe(false);
    expect(w.provider.lastSpec?.workspace.configPatch.telegram?.botToken).toBe('fixture-pool-bot-value-2');
    expect(w.told).toContain('pool.left_lease_retired kitchenpoolbot');
  }, 20_000);

  it('refused again at its restore, the left bot stays leased and left, and the restore wears another', async () => {
    const w = await leftToCopy({ spare: true, refusals: 2, why: 'a downloaded copy' });
    expect(w.store.getChannelForAgent('a1')?.accountId).toBe('pantrypoolbot');
    expect(w.pool.list().map((e) => [e.username, e.leasedTo])).toEqual([['kitchenpoolbot', 'a1'], ['pantrypoolbot', 'a1']]);
    expect(w.provider.lastSpec?.workspace.configPatch.telegram?.botToken).toBe('fixture-pool-bot-value-2');
    expect(w.told).toContain('pool.left_lease_kept kitchenpoolbot');
    // A Retry of its setup leases nothing new and still never hands the left bot back.
    expect((await w.pool.provision({ agentId: 'a1', agentName: 'Larder', slug: 'larder', ownerId: OWNER })).accountId).toBe('pantrypoolbot');
  }, 20_000);

  it.each([1, 2])('with no other bot free (refused %i times), its restore comes back web-only and says so, the left bot never worn', async (refusals) => {
    const w = await leftToCopy({ spare: false, refusals, why: 'a downloaded copy' });
    const a = w.store.getAgent('a1')!;
    expect(a.webOnly).toBe(true);
    expect(w.store.getChannelForAgent('a1')).toBeUndefined();
    expect(w.provider.lastSpec?.workspace.configPatch.telegram).toBeUndefined();
    const said = w.store.listEvents(['a1'], 50).find((e) => e.event === 'telegram.skipped')!;
    expect(eventLabel(said.event, said.detail)).toMatch(/no Telegram bot was free/);
    expect(w.pool.list().map((e) => [e.username, e.leasedTo])).toEqual(refusals === 1 ? [] : [['kitchenpoolbot', 'a1']]);
  }, 20_000);

  // Review 1 #1: refused at the archive and again at the restore, the left
  // bot stays leased and marked; the restored agent runs, which clears its
  // exported_at, and is deleted. The tombstone says nothing of a copy now,
  // but the mark does: the next start retires the lease, never frees it. It
  // was kept for good, a place in the pool gone and the account's delete
  // refused.
  it('refused at its archive and its restore, then run and deleted: the next start retires the left bot by its mark', async () => {
    const w = await leftToCopy({ spare: true, refusals: 2, why: 'a downloaded copy' });
    expect(w.store.getAgent('a1')!.exportedAt).toBeFalsy();
    const stopped = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/stop', headers: H, payload: {} });
    expect(stopped.statusCode, stopped.body).toBeLessThan(300);
    const deleted = await w.f.inject({ method: 'DELETE', url: '/v1/agents/a1', headers: H });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(w.pool.list().map((e) => [e.username, e.leasedTo ?? null])).toEqual([['kitchenpoolbot', 'a1'], ['pantrypoolbot', null]]);
    expect(await w.pool.settleDeletedLeases()).toEqual({ settled: [{ username: 'kitchenpoolbot', agentId: 'a1', outcome: 'retired' }], kept: { count: 0, some: [] } });
    expect(w.pool.list().map((e) => e.username)).toEqual(['pantrypoolbot']);
    expect(w.secrets.map.has(w.kitchenRef)).toBe(false);
  }, 20_000);

  // Review 1 #2: an older release left the lease with no mark. The start
  // marks every lease on an archived agent, so its restore wears another bot.
  it('a lease an older release left on an archived agent, with no mark, is marked at the next start, and its restore wears another bot', async () => {
    const w = await leftToCopy({
      spare: true, refusals: 1, why: 'a downloaded copy',
      meanwhile: async (w) => {
        w.store.rawDb().prepare('UPDATE telegram_pool SET left_to_copy = NULL').run();
        expect(await w.pool.settleDeletedLeases()).toEqual({ settled: [], kept: { count: 0, some: [] } });
        expect(leftBy(w, 'kitchenpoolbot')).toBe('a1');
      },
    });
    expect(w.told).toContain('pool.archived_leases_marked ');
    expect(w.store.getChannelForAgent('a1')?.accountId).toBe('pantrypoolbot');
    expect(w.pool.list().map((e) => e.username)).toEqual(['pantrypoolbot']);
    expect(w.provider.lastSpec?.workspace.configPatch.telegram?.botToken).toBe('fixture-pool-bot-value-2');
  }, 20_000);

  it("returns the unrecorded lease on an archived agent for any eligible agent to take (HB-1791)", async () => {
    const w = await larder({ spare: true, refusals: 0, why: 'no copy' });
    w.store.rawDb().prepare('UPDATE telegram_pool SET leased_to = ?, leased_at = ? WHERE username = ?').run('a1', '2026-12-01T08:00:00.000Z', 'pantrypoolbot');
    const archived = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/archive', headers: H, payload: {} });
    expect(archived.statusCode, archived.body).toBe(200);
    expect(w.pool.list().map((e) => [e.username, e.leasedTo ?? null])).toEqual([['kitchenpoolbot', null], ['pantrypoolbot', 'a1']]);
    expect(await w.pool.settleDeletedLeases()).toEqual({ settled: [], kept: { count: 0, some: [] } });
    expect(leftBy(w, 'pantrypoolbot')).toBeNull();
    expect(w.told).not.toContain('pool.archived_leases_marked ');
    expect(w.pool.list().map(b => b.leasedTo)).toEqual([undefined, undefined]);
    expect(w.pool.availableCount(OWNER)).toBe(2);
    expect(w.secrets.map.has(w.pool.list().find(b => b.username === 'pantrypoolbot')!.secretRef)).toBe(true);
    // Make the returned lease the only spare and follow its credential through Restore.
    await w.pool.removeFromPool('kitchenpoolbot');
    const restored = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/restore', headers: H, payload: {} });
    expect(restored.statusCode, restored.body).toBe(202);
    await vi.waitFor(() => expect(w.store.getAgent('a1')!.state).toBe('RUNNING'), { timeout: 15_000, interval: 50 });
    expect(w.store.getChannelForAgent('a1')?.accountId).toBe('pantrypoolbot');
    expect(w.provider.lastSpec?.workspace.configPatch.telegram?.botToken).toBe('fixture-pool-bot-value-2');
    expect(w.told).not.toContain('pool.left_lease_retired pantrypoolbot');
  }, 20_000);

  // Review 1 #6: the delete leaves its bot to the copy through leaveBotToCopy too, marked before the retire.
  it("a delete that leaves its pool bot to a copy, its retire refused, marks the lease", async () => {
    const w = await larder({ spare: false, refusals: 1, why: 'a downloaded copy' });
    const deleted = await w.f.inject({ method: 'DELETE', url: '/v1/agents/a1', headers: H });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(w.store.getAgent('a1')!.state).toBe('DELETED');
    expect(w.pool.list().map((e) => [e.username, e.leasedTo])).toEqual([['kitchenpoolbot', 'a1']]);
    expect(leftBy(w, 'kitchenpoolbot')).toBe('a1');
  }, 20_000);
});

// Review 1 #6: an archive a restart cut off after its stop, its bot to be left
// to a copy, leaves it on its resume through leaveBotToCopy: marked before the
// retire, so a refused retire leaves a marked lease.
it("an archive's resume that leaves its pool bot to a copy, its retire refused, marks the lease (HB-1781)", async () => {
  const w = await world();
  // Stopped, then its copy downloaded.
  await w.provider.stop(w.runtimeRef);
  w.store.setAgentState('a1', 'STOPPED');
  w.store.setAgentExportedAt('a1', '2026-12-01T08:00:00.000Z');
  const refuse = vi.spyOn(w.pool, 'removeFromPool').mockRejectedValue(new Error('made-up refusal to retire'));
  const deps = { ...w.deps, afterStart: () => {} };
  setStepHookForTests((_op, step) => { if (step === 'bot-released') throw new SimulatedCrash(); });
  try { await expect(archiveAgent(deps as never, 'a1')).rejects.toBeInstanceOf(SimulatedCrash); }
  finally { setStepHookForTests(undefined); }
  const op = w.store.listOperations(['a1']).find((o) => o.kind === 'archive')!;
  expect(op).toMatchObject({ step: 'stopped', params: expect.objectContaining({ leaveToCopy: true }) });
  // As if the restart cut it off before its retire: no mark yet.
  w.store.rawDb().prepare('UPDATE telegram_pool SET left_to_copy = NULL').run();
  clearBusy('a1'); newBootForTests();
  await resumeArchive(deps as never, op.id);
  expect(w.store.getAgent('a1')?.state).toBe('ARCHIVED');
  expect(refuse).toHaveBeenCalled();
  expect(w.pool.list().map((e) => [e.username, e.leasedTo])).toEqual([['poolbot', 'a1']]);
  expect(w.store.rawDb().prepare('SELECT left_to_copy FROM telegram_pool WHERE username = ?').pluck().get('poolbot')).toBe('a1');
});
