import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { TelegramManualProvisioner } from '../src/channels/telegramManual.js';
import { CompositeTelegramProvisioner } from '../src/channels/composite.js';
import { ChannelSetupRequired } from '../src/channels/channel.js';
import { runProvisionSteps } from '../src/orchestrator/provisioning/setup.js';
import { reconcileAgents } from '../src/orchestrator/lifecycle/reconcile.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { testWorld } from './helpers/testWorld.js';
import './support/world.js'; // Keep the fixture's fast runtime-readiness polling.
import { LocalSecretStore } from '../src/secrets/localSecretStore.js';
import { Store } from '../src/store/store.js';
import { isBusy } from '../src/orchestrator/coordination/busy.js';

/**
 * A setup that failed and can be retried: nothing is over for the people on the
 * agent (HB-0412), and what the owner already gave it is still there for the
 * Retry, with the agent left waiting on them rather than failed (HB-0414, HB-0415).
 */

const OWNER = 'owner-a';

function world(providerOpts: ConstructorParameters<typeof MockProvider>[0] = {}, database?: Database.Database) {
  const { db, store, secrets, provider, f, register } = testWorld({ provider: new MockProvider(providerOpts), db: database });
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' } as never);
  void secrets.put('ai/p1', 'not-a-real-key');
  store.insertAgent({
    id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1',
    persona: 'helps cook', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
  } as never);
  store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active', channelUserId: '4242' } as never);
  store.insertMembership({ id: 'm2', agentId: 'a1', userId: 'someone', role: 'user', status: 'active', channelUserId: '4343' } as never);
  const sent: string[] = [];
  const fetchImpl = (async (url: unknown, init?: { body?: unknown }) => {
    if (String(url).includes('/sendMessage')) sent.push(String(init?.body ?? ''));
    return new Response('{"ok":true,"result":{"username":"pastedbot"}}');
  }) as unknown as typeof fetch;
  const pool = new TelegramPoolProvisioner(db, secrets, { fetchImpl });
  const manual = new TelegramManualProvisioner(secrets);
  const channel = new CompositeTelegramProvisioner(pool, manual);
  const deps = { store, secrets, provider, channel, sleep: async () => {} };
  return { store, secrets, pool, manual, channel, provider, deps, sent, f, register };
}

afterEach(() => vi.restoreAllMocks());

describe('a failed setup says nothing to the people on the agent (HB-0412)', () => {
  it('no "this agent has been removed", though the bot goes back to the pool', async () => {
    const w = world({ failOn: 'start' });
    await w.pool.addToPool('sparebot', 'not-a-real-token');
    const r = await runProvisionSteps(w.deps as never, 'a1');
    expect(r.agent.state).toBe('FAILED');
    expect(w.sent.filter((b) => /removed|end of this agent/.test(b))).toEqual([]);
    expect(w.pool.availableCount()).toBe(1);
    expect(w.store.getChannelForAgent('a1')).toBeUndefined();
  });

  it('a direct park during manual setup preserves the manual credential and wins the channel claim', async () => {
    let setupChecking = false;
    const poolReads: boolean[] = [];
    const db = new Database(':memory:', { verbose(sql) {
      if (setupChecking && /SELECT leased_to, secret_ref, left_to_copy FROM telegram_pool/i.test(String(sql))) poolReads.push(db.inTransaction);
    } });
    onTestFinished(() => { db.close(); });
    const w = world({}, db);
    await w.manual.submitToken('a1', 'manual credential', 'GardenBot');
    const provision = w.manual.provision.bind(w.manual);
    let manualAfterPark: string | undefined;
    vi.spyOn(w.manual, 'provision').mockImplementation(async req => {
      const found = await provision(req);
      await w.pool.addToPool('GardenBot', 'parked credential', OWNER);
      manualAfterPark = w.secrets.map.get(found.secretRef);
      setupChecking = true;
      return found;
    });
    const release = vi.spyOn(w.channel, 'release');
    const result = await runProvisionSteps(w.deps as never, 'a1');
    setupChecking = false;
    expect(manualAfterPark).toBe('manual credential');
    expect(await w.manual.heldBot('a1', 'manual credential')).toBe('GardenBot');
    expect([...w.secrets.map.values()]).not.toContain('manual credential');
    expect(poolReads).toEqual([true]);
    expect(result.agent.state).toBe('FAILED');
    expect(result.agent.stateReason).toMatch(/pool/i);
    expect(w.store.getChannelForAgent('a1')).toBeUndefined();
    expect(release).not.toHaveBeenCalled();
    expect(w.pool.availableCount(OWNER)).toBe(1);
    expect(await w.secrets.get(w.pool.list()[0]!.secretRef)).toBe('parked credential');
  });

  it('a refused lower-case manual setup keeps the SQLite pool key and the original paste for Retry', async () => {
    const w = world();
    const db = w.store.rawDb();
    const secrets = new LocalSecretStore(db, Buffer.alloc(32, 5));
    const pool = new TelegramPoolProvisioner(db, secrets);
    const manual = new TelegramManualProvisioner(secrets);
    const channel = new CompositeTelegramProvisioner(pool, manual);
    await manual.submitToken('a1', 'setup credential', 'gardenbot');
    const provision = manual.provision.bind(manual);
    vi.spyOn(manual, 'provision').mockImplementation(async req => {
      const made = await provision(req);
      await pool.addToPool('gardenbot', 'pool credential');
      // This is the restart boundary before setup can run any rollback.
      const next = new TelegramManualProvisioner(secrets);
      next.loadHeld(['a1']);
      expect(await next.heldBot('a1', 'setup credential')).toBe('gardenbot');
      return made;
    });
    const result = await runProvisionSteps({ ...w.deps, secrets, channel } as never, 'a1');
    expect(result.agent.stateReason).toMatch(/pool/i);
    expect(pool.list()[0]!.secretRef).toBe('telegram/bot/gardenbot');
    expect(await secrets.get(pool.list()[0]!.secretRef)).toBe('pool credential');
    const next = new TelegramManualProvisioner(secrets);
    next.loadHeld(['a1']);
    expect(await next.heldBot('a1', 'setup credential')).toBe('gardenbot');
    expect(w.store.listSecretRefs('telegram/bot/%')).toEqual(['telegram/bot/gardenbot']);
  });

  it.each(['stage', 'retry'])('keeps backend values out of events and logs on a refused %s write', async failure => {
    const w = world({ failOn: 'start' });
    const paste = 'fixture private paste';
    await w.manual.submitToken('a1', paste, 'gardenbot');
    let refused = false;
    w.secrets.before = call => {
      if (call.op === 'put' && call.ref.startsWith(failure === 'stage' ? 'telegram/bot/' : 'telegram/pending/')) {
        refused = true;
        throw new Error('rejected value ' + call.value);
      }
    };
    const log = vi.fn((event, detail) => w.store.recordEvent('a1', event, detail));
    const result = await runProvisionSteps({ ...w.deps, log } as never, 'a1');
    expect(refused).toBe(true);
    expect(result.agent.state).toBe('FAILED');
    const events = w.store.listEvents(['a1']);
    expect(events.some(e => e.event === (failure === 'stage' ? 'provision.failed' : 'rollback.failed'))).toBe(true);
    const recorded = JSON.stringify([events, log.mock.calls, result.agent.stateReason]);
    expect(recorded).toContain(failure === 'stage' ? 'CHAT_WRITE_FAILED' : 'PENDING_WRITE_FAILED');
    expect(recorded).not.toContain(paste);
  });

  it.each(['read', 'decode'])('records a fixed code for a credential %s failure during setup', async failure => {
    const w = world();
    const marker = 'private-material';
    await w.manual.submitToken('a1', marker, 'gardenbot');
    if (failure === 'read') {
      w.secrets.before = call => { if (call.op === 'get' && call.ref.startsWith('telegram/bot/')) throw new Error(marker); };
    } else {
      vi.spyOn(w.provider, 'currentImageInfo').mockResolvedValue({ channels: ['slack'] } as never);
      await w.secrets.put('channel/a1/slack', marker);
      w.store.insertChannel({ id: 'slack', agentId: 'a1', kind: 'slack', accountId: 'garden', secretRef: 'channel/a1/slack', createdAt: 'now', deepLink: 'x' });
    }
    const log = vi.fn((event, detail) => w.store.recordEvent('a1', event, detail));
    const result = await runProvisionSteps({ ...w.deps, log } as never, 'a1');
    expect(result.agent.state).toBe('FAILED');
    const output = JSON.stringify([w.store.listEvents(['a1']), log.mock.calls, result.agent.stateReason]);
    expect(output).toContain(failure === 'read' ? 'CHAT_READ_FAILED' : 'CHAT_DECODE_FAILED');
    expect(output).not.toContain(marker);
  });

  it('consumes only the submission setup claimed when a later paste arrives before commit', async () => {
    const w = world();
    const db = w.store.rawDb();
    const secrets = new LocalSecretStore(db, Buffer.alloc(32, 5));
    await secrets.put('ai/p1', 'fictional key');
    const manual = new TelegramManualProvisioner(secrets);
    const channel = new CompositeTelegramProvisioner(new TelegramPoolProvisioner(db, secrets), manual);
    await manual.submitToken('a1', 'first paste', 'gardenbot');
    let snapshot: Buffer | undefined;
    const consume = manual.consumeSubmission.bind(manual);
    vi.spyOn(manual, 'consumeSubmission').mockImplementationOnce(async (...args) => {
      await manual.submitToken('a1', 'new paste', 'pantrybot');
      snapshot = db.serialize(); // committed channel, newer paste, original setup still running
      return consume(...args);
    });
    expect((await runProvisionSteps({ ...w.deps, secrets, channel } as never, 'a1')).agent.state).toBe('RUNNING');
    const reopened = new Database(snapshot!);
    try {
      const store = new Store(reopened);
      const local = new LocalSecretStore(reopened, Buffer.alloc(32, 5));
      const next = new TelegramManualProvisioner(local);
      next.loadHeld(['a1']);
      const resumed = await runProvisionSteps({ ...w.deps, store, secrets: local,
        channel: new CompositeTelegramProvisioner(new TelegramPoolProvisioner(reopened, local), next),
      } as never, 'a1');
      expect(resumed.agent.state).toBe('RUNNING');
      expect(await local.get(store.getChannelForAgent('a1')!.secretRef)).toBe('first paste');
      expect(await next.heldBot('a1', 'new paste')).toBe('pantrybot');
      expect(JSON.parse(await local.get(TelegramManualProvisioner.pendingRef('a1'))).token).toBe('new paste');
    } finally { reopened.close(); }
  });

  it('clears only the accepted value on disk when another submission is already durable', async () => {
    const w = world();
    const newer = new TelegramManualProvisioner(w.secrets);
    await w.manual.submitToken('a1', 'first', 'gardenbot');
    const clear = w.secrets.deleteIfValue.bind(w.secrets);
    vi.spyOn(w.secrets, 'deleteIfValue').mockImplementationOnce(async (ref, expected) => {
      await newer.submitToken('a1', 'second', 'pantrybot');
      return clear(ref, expected);
    });
    expect((await runProvisionSteps(w.deps as never, 'a1')).agent.state).toBe('RUNNING');
    const next = new TelegramManualProvisioner(w.secrets);
    next.loadHeld(['a1']);
    expect(await next.heldBot('a1', 'second')).toBe('pantrybot');
  });

  it('an ordinary delete still says goodbye', async () => {
    const w = world();
    await w.pool.addToPool('sparebot', 'not-a-real-token');
    const leased = await w.pool.provision({ agentId: 'a1', agentName: 'Kitchen', slug: 'kitchen' });
    w.sent.length = 0;
    await w.pool.release(leased.accountId, { agentId: 'a1', reason: 'deleted' });
    expect(w.sent.some((b) => b.includes('removed'))).toBe(true);
  });
});

describe('waiting for a bot token after a failed setup (HB-0414)', () => {
  it('the sweep leaves it waiting, and does not call it FAILED', async () => {
    const w = world();
    // Parked on the token prompt with no container, its record still naming the old one.
    w.store.setAgentRuntimeRef('a1', 'mock://a1');
    w.store.setAgentPendingAction('a1', { type: 'bot_token', instructions: 'Make a bot' });
    await reconcileAgents(w.store, new Map([['mock', w.provider]]) as never, () => false, { markedRunning: () => {} });
    const a = w.store.getAgent('a1')!;
    expect(a.state).toBe('PROVISIONING');
    expect(a.pendingAction?.type).toBe('bot_token');
  });

  it('with nothing it is waiting for, a missing runtime is still FAILED', async () => {
    const w = world();
    w.store.setAgentRuntimeRef('a1', 'mock://a1');
    await reconcileAgents(w.store, new Map([['mock', w.provider]]) as never, () => false, { markedRunning: () => {} });
    expect(w.store.getAgent('a1')!.state).toBe('FAILED');
  });

  it('a pasted token survives the rollback, and the Retry uses it without asking again', async () => {
    const w = world({ failOn: 'start' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { username: 'pastedbot' } })));
    await w.manual.submitToken('a1', '123456:not-a-real-token');
    const failed = await runProvisionSteps(w.deps as never, 'a1');
    expect(failed.agent.state).toBe('FAILED');
    expect(w.store.getChannelForAgent('a1')).toBeUndefined();
    expect(await w.manual.waitingFor('a1')).toBe(true);
    const healthy = new MockProvider();
    const retried = await runProvisionSteps({ ...w.deps, provider: healthy } as never, 'a1');
    expect(retried.setupRequired).toBeUndefined();
    expect(retried.agent.state).toBe('RUNNING');
    expect(w.store.getChannelForAgent('a1')?.accountId).toBe('pastedbot');
    expect(await w.secrets.get(w.store.getChannelForAgent('a1')!.secretRef)).toBe('123456:not-a-real-token');
  });

  it('any other release of a pasted bot still drops our copy of its token', async () => {
    const w = world();
    await w.secrets.put('telegram/bot/pastedbot', '123456:not-a-real-token');
    await w.manual.release('pastedbot', { reason: 'deleted', agentId: 'a1' });
    await expect(w.secrets.get('telegram/bot/pastedbot')).rejects.toThrow();
    expect(await w.manual.waitingFor('a1')).toBe(false);
  });
});

describe('Retry keeps the "comes back web-only" promise (HB-0415)', () => {
  async function routed(deps: { noBot: boolean }) {
    const { store, secrets, f, register } = testWorld();
    await secrets.put('ai/p1', 'not-a-real-key');
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' } as never);
    const channel = {
      kind: 'telegram', pool: { owns: () => false, availableCount: () => 0 },
      provision: async () => { if (deps.noBot) throw new ChannelSetupRequired('Make a bot', 'x'); return { accountId: 'bot', secretRef: 'pool/bot', deepLink: 'https://t.me/bot' }; },
      release: async () => {},
    };
    await register({ channel: channel as never });
    return { store, f };
  }
  const H = { 'x-hatchabot-owner': OWNER };
  const seed = (store: Store, id: string, promise: boolean) => {
    store.insertAgent({ id, ownerId: OWNER, name: 'Kitchen', slug: id, state: 'FAILED', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    if (promise) store.setAgentWebOnlyIfNoBot(id, true);
  };

  it('a restored or cloned agent with no bot free goes on web-only at the Retry, not on a token prompt', async () => {
    const { store, f } = await routed({ noBot: true });
    seed(store, 'retry-a', true);
    const r = await f.inject({ method: 'POST', url: '/v1/agents/retry-a/provision', headers: H, payload: {} });
    expect(r.statusCode).toBe(202);
    await vi.waitFor(() => expect(store.getAgent('retry-a')!.state).toBe('RUNNING'), { timeout: 4000, interval: 20 });
    expect(store.getAgent('retry-a')!.webOnly).toBe(true);
    expect(store.getAgent('retry-a')!.pendingAction).toBeUndefined();
    // Promise kept: it is over once it runs.
    expect(store.getAgent('retry-a')!.webOnlyIfNoBot).toBeFalsy();
  });

  it('an agent never promised that still waits for a token', async () => {
    const { store, f } = await routed({ noBot: true });
    seed(store, 'retry-b', false);
    await f.inject({ method: 'POST', url: '/v1/agents/retry-b/provision', headers: H, payload: {} });
    await vi.waitFor(() => expect(store.getAgent('retry-b')!.pendingAction?.type).toBe('bot_token'), { timeout: 4000, interval: 20 });
    expect(store.getAgent('retry-b')!.webOnly).toBeFalsy();
  });
});

// Twelfth review of fix/r3-cli: a token held from an earlier setup won over
// the pool at a later attach, and outlived the agent getting another bot.
describe('a stale held token gives way once the agent gets a bot another way', () => {
  const HELD = 'made_up_held_bot';
  /** As a failed setup leaves it: the pasted bot's token goes back to waiting for a Retry. */
  async function holdFromFailedSetup(w: ReturnType<typeof world>) {
    await w.secrets.put(`telegram/bot/${HELD}`, '123456:made-up-held-token');
    await w.manual.release(HELD, { reason: 'setup-failed', agentId: 'a1' });
    expect(await w.manual.waitingFor('a1')).toBe(true);
  }

  it('attach from the pool: the pool bot, and the held token is dropped', async () => {
    const w = world();
    w.store.setAgentWebOnly('a1', true);
    expect((await runProvisionSteps(w.deps as never, 'a1')).agent.state).toBe('RUNNING');
    await holdFromFailedSetup(w);
    await w.pool.addToPool('sparebot', 'not-a-real-token');
    const { f, register } = w;
    await register({ channel: w.channel });
    const r = await f.inject({ method: 'POST', url: '/v1/agents/a1/telegram', headers: { 'x-hatchabot-owner': OWNER }, payload: {} });
    expect(r.statusCode, r.body).toBe(202);
    expect(r.json().username).toBe('sparebot');
    expect(w.store.getChannelForAgent('a1')?.accountId).toBe('sparebot');
    expect(await w.manual.waitingFor('a1')).toBe(false);
    expect(w.secrets.map.has(TelegramManualProvisioner.pendingRef('a1'))).toBe(false);
    await vi.waitFor(() => expect(isBusy('a1')).toBe(false)); // the rebuild the attach started
  });

  it('setup that finishes with another bot drops a token still held', async () => {
    const w = world();
    await w.pool.addToPool('sparebot', 'not-a-real-token');
    const leased = await w.pool.provision({ agentId: 'a1', agentName: 'Kitchen', slug: 'kitchen' });
    w.store.insertChannel({ id: 'ch-a1', agentId: 'a1', kind: 'telegram', accountId: leased.accountId, secretRef: leased.secretRef, deepLink: leased.deepLink, createdAt: 'now' } as never);
    await holdFromFailedSetup(w);
    expect((await runProvisionSteps(w.deps as never, 'a1')).agent.state).toBe('RUNNING');
    expect(w.store.getChannelForAgent('a1')?.accountId).toBe('sparebot');
    expect(await w.manual.waitingFor('a1')).toBe(false);
  });
});

// Fourteenth review: every provision read the store twice (and setup once
// more) for a held token. Held tokens are in memory, read once at boot.
describe('held bot tokens are read from the store once, at boot', () => {
  it('a provision with no held token reads nothing held from the store', async () => {
    const w = world();
    await w.pool.addToPool('sparebot', 'not-a-real-token');
    const get = vi.spyOn(w.secrets, 'get');
    expect((await runProvisionSteps(w.deps as never, 'a1')).agent.state).toBe('RUNNING');
    expect(w.store.getChannelForAgent('a1')?.accountId).toBe('sparebot');
    expect(get.mock.calls.map(([ref]) => ref)).not.toContain(TelegramManualProvisioner.pendingRef('a1'));
  });

  it('a token held before a restart is found after it, by the boot read', async () => {
    const w = world();
    await w.manual.submitToken('a1', '123456:made-up-held-token', 'made_up_held_bot');
    const after = new TelegramManualProvisioner(w.secrets);
    after.loadHeld(['a1']);
    expect(await after.waitingFor('a1')).toBe(true);
    expect(await after.heldBot('a1', '123456:made-up-held-token')).toBe('made_up_held_bot');
    // registerRoutes reads it at boot.
    const booted = new TelegramManualProvisioner(w.secrets);
    await w.register({ channel: new CompositeTelegramProvisioner(w.pool, booted) });
    expect(await booted.waitingFor('a1')).toBe(true);
  });
});
