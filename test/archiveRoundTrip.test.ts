import { describe, expect, it, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { CompositeTelegramProvisioner } from '../src/channels/composite.js';
import { TelegramManualProvisioner } from '../src/channels/telegramManual.js';
import { archiveAgent } from '../src/orchestrator/lifecycle/archive.js';
import { runProvisionSteps } from '../src/orchestrator/provisioning/setup.js';
import type { SecretStore } from '../src/secrets/secretStore.js';
import { seedRunningAgent } from './support/world.js';
import { setStepHookForTests } from '../src/orchestrator/coordination/operations.js';
import { rmSync } from 'node:fs';
import { dirs, worlds, world } from './helpers/trackedWorlds.js';

/**
 * The whole point, end to end: two agents, one bot. Agent A holds the only bot
 * in the pool; archiving A lets B have it, and restoring A later gets A a
 * different bot — never B's, which B is still using.
 */

class MemSecrets implements SecretStore {
  map = new Map<string, string>();
  async put(r: string, v: string) { this.map.set(r, v); }
  async get(r: string) { const v = this.map.get(r); if (v === undefined) throw new Error(`missing ${r}`); return v; }
  async delete(r: string) { this.map.delete(r); }
}

const okFetch = (async () => new Response('{"ok":true}', {
  headers: { 'content-type': 'application/json' },
})) as unknown as typeof fetch;

describe('one bot, two agents, taking turns', () => {
  it('archiving A frees its bot for B; restoring A later gives A a different one', async () => {
    const db = new Database(':memory:');
    const store = new Store(db);
    const secrets = new MemSecrets();
    const provider = new MockProvider();
    const pool = new TelegramPoolProvisioner(db, secrets, { fetchImpl: okFetch });
    const channel = new CompositeTelegramProvisioner(pool, new TelegramManualProvisioner(secrets));
    const log = () => {};
    // sleep is injected so the readiness gate's poll interval doesn't put real
    // seconds into the suite.
    const deps = { store, secrets, provider, channel, log, sleep: async () => {} };

    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-5', secretRef: 'ai/p1', createdAt: 'now' });
    await secrets.put('ai/p1', 'key');
    const mk = (id: string, name: string) => store.insertAgent({
      id, ownerId: 'o', name, slug: id, state: 'PROVISIONING', aiProfileId: 'p1',
      hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now',
    });

    // Exactly one bot exists.
    await pool.addToPool('onlybot', 'tok-1');
    mk('a', 'Budget Tracker');
    mk('b', 'Trip Planner');

    // A takes it.
    const first = await runProvisionSteps(deps as any, 'a');
    expect(first.agent.state).toBe('RUNNING');
    expect(store.getChannelForAgent('a')!.accountId).toBe('onlybot');

    // B can't have one — the pool is dry, so it parks on the human step
    // rather than failing.
    const blocked = await runProvisionSteps(deps as any, 'b');
    expect(blocked.setupRequired?.instructions).toMatch(/BotFather/i);
    expect(store.getChannelForAgent('b')).toBeUndefined();
    expect(store.getAgent('b')!.pendingAction?.type).toBe('bot_token');

    // Archive A: the bot goes back, and what was kept about its volume's writers is forgotten (seventh review).
    const forgot: string[] = [];
    Object.assign(provider, { oneShots: { sweepOneShots: async () => 0, stopVolumeWriters: async () => undefined, forgetVolumeWriters: (ref: string) => { forgot.push(ref); } } });
    await archiveAgent(deps as any, 'a');
    expect(store.getAgent('a')!.state).toBe('ARCHIVED');
    expect(pool.availableCount()).toBe(1);
    expect(forgot).toEqual([store.getAgent('a')!.runtimeRef]);

    // Now B gets it, named for B.
    const second = await runProvisionSteps(deps as any, 'b');
    expect(second.agent.state).toBe('RUNNING');
    expect(store.getChannelForAgent('b')!.accountId).toBe('onlybot');

    // Restoring A must NOT take the bot back from B — it waits for a free one.
    store.setAgentState('a', 'PROVISIONING');
    const restoreDry = await runProvisionSteps(deps as any, 'a');
    expect(restoreDry.setupRequired?.instructions).toMatch(/BotFather/i);
    expect(store.getChannelForAgent('a')).toBeUndefined();      // A got nothing
    expect(store.getChannelForAgent('b')!.accountId).toBe('onlybot'); // B keeps it

    // Stock a second bot and A comes back on that one, memory and members intact.
    await pool.addToPool('secondbot', 'tok-2');
    const restored = await runProvisionSteps(deps as any, 'a');
    expect(restored.agent.state).toBe('RUNNING');
    expect(store.getChannelForAgent('a')!.accountId).toBe('secondbot');
    expect(store.getAgent('a')!.name).toBe('Budget Tracker');
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  setStepHookForTests(undefined);
  for (const w of worlds.splice(0)) await w.f.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('archiving a pasted bot keeps a lease another agent took meanwhile (audit #089)', () => {
  it('a create the moment archive has parked it finds no spare: the bot is the archiving agent\'s until its row goes (HB-1263 review)', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const telegram = async () => new Response(JSON.stringify({ ok: true, result: true }), { headers: { 'content-type': 'application/json' } });
    const pool = new TelegramPoolProvisioner((w.store as unknown as { db: never }).db, w.secrets, { fetchImpl: telegram as never, renameBackoffMs: [] });
    const add = pool.addToPool.bind(pool);
    let between: string | undefined;
    pool.addToPool = async (...a: Parameters<typeof pool.addToPool>) => {
      await add(...a);
      between = await pool.provision({ agentId: 'garden', agentName: 'Garden', slug: 'garden', ownerId: w.owner }).then((c) => c.accountId, (err: Error) => err.name);
    };
    const channel = { pool, release: (accountId: string, opts?: never) => pool.release(accountId, opts) };
    await archiveAgent({ store: w.store, secrets: w.secrets, provider: w.provider, channel: channel as never, log: () => {} }, id);
    expect(between).toBe('PoolExhaustedError');
    expect(w.store.getAgent(id)?.state).toBe('ARCHIVED');
    // Archived, its row gone: a spare now, its token kept.
    expect(pool.list().find((b) => b.username === 'kitchenbot')?.leasedTo).toBeUndefined();
    expect(pool.availableCount(w.owner)).toBe(1);
    expect(await w.secrets.get('telegram/bot/kitchenbot')).toBe('bot-token-123');
  });

  it('a release named for another agent than the one leasing the bot keeps that lease: not spare, and its token cannot be removed', async () => {
    const w = await world();
    const pool = new TelegramPoolProvisioner((w.store as unknown as { db: never }).db, w.secrets, { fetchImpl: (async () => new Response('{"ok":true}')) as never, renameBackoffMs: [] });
    await pool.addToPool('kitchenbot', 'bot-token-123', w.owner);
    await pool.provision({ agentId: 'garden', agentName: 'Garden', slug: 'garden', ownerId: w.owner });
    await pool.release('kitchenbot', { reason: 'archived', agentId: 'kitchen' });
    expect(pool.list().find((b) => b.username === 'kitchenbot')?.leasedTo).toBe('garden');
    expect(pool.availableCount(w.owner)).toBe(0);
    await expect(pool.removeFromPool('kitchenbot')).rejects.toThrow(/leased to an agent/);
    expect(await w.secrets.get('telegram/bot/kitchenbot')).toBe('bot-token-123');
  });

  it("a release named for the agent that holds the lease still ends it", async () => {
    const w = await world();
    const pool = new TelegramPoolProvisioner((w.store as unknown as { db: never }).db, w.secrets, { fetchImpl: (async () => new Response('{"ok":true}')) as never, renameBackoffMs: [] });
    await pool.addToPool('gardenbot', 'made-up-token', w.owner);
    await pool.provision({ agentId: 'garden', agentName: 'Garden', slug: 'garden', ownerId: w.owner });
    await pool.release('gardenbot', { reason: 'archived', agentId: 'garden' });
    expect(pool.availableCount(w.owner)).toBe(1);
  });
});
