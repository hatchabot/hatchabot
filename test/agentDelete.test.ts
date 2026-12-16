import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { testWorld } from './helpers/testWorld.js';
import { LocalSecretStore } from '../src/secrets/localSecretStore.js';
import { exportAgent } from '../src/orchestrator/transfer/transfer.js';
import { routesWorld } from './helpers/routesWorld.js';

/**
 * Agent deletion teardown: a tombstone must leave no live credentials, must not
 * hand a migrated-away bot back to this pool, and must survive an interrupted
 * destroy (retryable, never wedged).
 */

const OWNER = 'user-owner';
const as = { 'x-hatchabot-owner': OWNER };

async function world(opts: { migrated?: boolean; destroyThrows?: boolean } = {}) {
  const { store, secrets, provider, channel, f, register } = testWorld();
  const releaseCalls: string[] = [];
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  const { runtimeRef } = await provider.provision({
    agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {},
  } as any);
  await provider.start(runtimeRef);
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  // Imported-style channel (channel/-keyed token), a git data source, and an env
  // var — each with a stored secret the delete must scrub.
  store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'botacct', secretRef: 'channel/a1/bot-token', deepLink: 'https://t.me/x', createdAt: 'now' });
  await secrets.put('channel/a1/bot-token', 'BOT-TOKEN');
  store.insertDataSource({ id: 'ds1', agentId: 'a1', kind: 'git', access: 'ro', mountName: 'defs', repoUrl: 'git@github.com:o/defs.git', secretRef: 'data-source/ds1', pubKey: 'k', createdAt: 'now' });
  await secrets.put('data-source/ds1', 'PRIVKEY');
  store.insertAgentEnv({ id: 'e1', agentId: 'a1', name: 'MARKETDATA_API_KEY', secretRef: 'agent-env/e1', createdAt: 'now' });
  await secrets.put('agent-env/e1', 'SECRETVAL');
  if (opts.migrated) store.setAgentMigratedTo('a1', 'peer-b');
  if (opts.destroyThrows) provider.destroy = async () => { throw new Error('docker boom'); };
  await register({
    channel: {
      pool: { availableCount: channel.pool.availableCount },
      release: async (account: string) => { releaseCalls.push(account); },
    } as never,
  });
  return { store, secrets, provider, releaseCalls, f };
}

const del = (f: any) => f.inject({ method: 'DELETE', url: '/v1/agents/a1', headers: as });

describe('DELETE /v1/agents/:id teardown', () => {
  it('scrubs data-source, env-var, and channel secrets and releases the bot', async () => {
    const { store, secrets, releaseCalls, f } = await world();
    const res = await del(f);
    expect(res.statusCode).toBe(200);
    expect(store.getAgent('a1')!.state).toBe('DELETED');
    expect(secrets.map.has('data-source/ds1')).toBe(false);
    expect(secrets.map.has('agent-env/e1')).toBe(false);
    expect(secrets.map.has('channel/a1/bot-token')).toBe(false);
    expect(releaseCalls).toEqual(['botacct']);
  });

  it('does NOT release the bot of a migrated-away agent (the peer still polls it)', async () => {
    const { store, releaseCalls, f } = await world({ migrated: true });
    const res = await del(f);
    expect(res.statusCode).toBe(200);
    expect(store.getAgent('a1')!.state).toBe('DELETED');
    expect(releaseCalls).toEqual([]);
  });

  it('parks in FAILED (retryable) and tears nothing down when destroy fails', async () => {
    const { store, secrets, releaseCalls, f } = await world({ destroyThrows: true });
    const res = await del(f);
    expect(res.statusCode).toBe(502);
    expect(store.getAgent('a1')!.state).toBe('FAILED');
    // The runtime may still be alive, so nothing is released or scrubbed yet.
    expect(releaseCalls).toEqual([]);
    expect(secrets.map.has('data-source/ds1')).toBe(true);
  });

  it('a retry after an interrupted delete re-enters DELETING and completes', async () => {
    const { store, secrets, provider, releaseCalls, f } = await world({ destroyThrows: true });
    await del(f); // → FAILED
    provider.destroy = async () => {}; // docker recovers
    const res = await del(f); // retry
    expect(res.statusCode).toBe(200);
    expect(store.getAgent('a1')!.state).toBe('DELETED');
    expect(secrets.map.has('agent-env/e1')).toBe(false);
    expect(releaseCalls).toEqual(['botacct']);
  });

  it('an agent left DELETING by a stopped process is finished by Delete; a second Delete while one runs is turned away (HB-0265)', async () => {
    const { store, secrets, provider, releaseCalls, f } = await world();
    // The process stopped mid-delete: DELETING, nothing torn down.
    store.setAgentState('a1', 'DELETING');
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const destroy = provider.destroy.bind(provider);
    let destroys = 0;
    provider.destroy = async (ref, o) => { destroys++; await gate; return destroy(ref, o); };
    const first = del(f);
    await new Promise((r) => setTimeout(r, 20));
    const second = await del(f);
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toMatch(/being deleted already/);
    open();
    expect((await first).statusCode).toBe(200);
    expect(destroys).toBe(1);
    expect(store.getAgent('a1')!.state).toBe('DELETED');
    expect(secrets.map.has('agent-env/e1')).toBe(false);
    expect(releaseCalls).toEqual(['botacct']);
    // Done, it is gone: a later Delete says so, and is not held as running.
    expect((await del(f)).statusCode).toBe(404);
  });

  it('deleting an agent preserves its env credential when a legacy pool row names it', async () => {
    const { store, secrets, f } = await world();
    const ref = 'agent-env/e1';
    const previous = await secrets.get(ref);
    const pool = new TelegramPoolProvisioner(store.rawDb(), secrets);
    store.rawDb().prepare('INSERT INTO telegram_pool (username, secret_ref) VALUES (?, ?)').run('gardenbot', ref);
    expect((await del(f)).statusCode).toBe(200);
    expect(store.listAgentEnv('a1')).toEqual([]);
    expect(await secrets.get(ref)).toBe(previous);
    await pool.removeFromPool('gardenbot');
    expect(secrets.map.has(ref)).toBe(false);
  });

  it('a stored key that will not delete keeps the agent retryable, with the rows that name it (C089)', async () => {
    const { store, secrets, f } = await world();
    await secrets.put('agent-call-token/a1', 'CALL-TOKEN');
    const realDelete = secrets.deleteOn.bind(secrets);
    secrets.deleteOn = (db, r) => { if (r === 'agent-env/e1') throw new Error('database is locked'); return realDelete(db, r); };
    const res = await del(f);
    expect(res.statusCode).toBe(502);
    expect(store.getAgent('a1')!.state).toBe('FAILED');
    expect(secrets.map.has('agent-env/e1')).toBe(true);
    expect(store.listAgentEnv('a1').map((e) => e.secretRef)).toEqual(['agent-env/e1']); // still named, so a retry finds it
    secrets.deleteOn = realDelete;
    const again = await del(f);
    expect(again.statusCode).toBe(200);
    expect(store.getAgent('a1')!.state).toBe('DELETED');
    expect([...secrets.map.keys()].filter((k) => k !== 'ai/p1')).toEqual([]);
  });

  it("a removed source's key still waiting for its scrub goes with the agent", async () => {
    const { store, secrets, f } = await world();
    store.addDataSourceRemoval({ id: 'ds0', agentId: 'a1', mountName: 'old', secretRef: 'data-source/ds0' });
    await secrets.put('data-source/ds0', 'OLD-PRIVKEY');
    expect((await del(f)).statusCode).toBe(200);
    expect(secrets.map.has('data-source/ds0')).toBe(false);
    expect(store.dataSourceRemovals('a1')).toEqual([]);
  });
});

describe('the boot sweep of agent secrets nothing names (C089)', () => {
  it('deletes env values, deploy keys and call tokens without a row or a live agent, and keeps the rest', async () => {
    const db = new Database(':memory:');
    const store = new Store(db);
    const secrets = new LocalSecretStore(db, Buffer.alloc(32, 7));
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    for (const [id, state] of [['live', 'RUNNING'], ['gone', 'DELETED']] as const) {
      store.insertAgent({ id, ownerId: OWNER, name: id, slug: id, state, aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    }
    store.insertAgentEnv({ id: 'e1', agentId: 'live', name: 'PANTRY_KEY', secretRef: 'agent-env/e1', createdAt: 'now' });
    store.insertDataSource({ id: 'ds1', agentId: 'live', kind: 'git', access: 'ro', mountName: 'defs', repoUrl: 'git@example.org:o/defs.git', secretRef: 'data-source/ds1', pubKey: 'k', createdAt: 'now' });
    store.insertDataSource({ id: 'ds2', agentId: 'live', kind: 'git', access: 'ro', mountName: 'pub', repoUrl: 'https://example.org/o/pub.git', createdAt: 'now' });
    // A waiting app's secret value its row names, and two a failed delete left behind (review, 2026-10-22).
    store.setAppPending('live', { source: '/srv/demo-app', ref: 'HEAD', values: { app_password: { $secretRef: 'app-pending/live/app_password' } } });
    for (const ref of ['agent-env/e1', 'agent-env/e-orphan', 'data-source/ds1', 'data-source/ds-orphan', 'agent-call-token/live', 'agent-call-token/gone', 'agent-call-token/never', 'ai/p1', 'telegram/bot/x',
      'app-pending/live/app_password', 'app-pending/live/old_key', 'app-pending/gone/app_password',
      // A pasted bot token held for setup: kept for a live agent, swept for a gone one.
      'telegram/pending/live', 'telegram/pending/gone']) {
      await secrets.put(ref, 'FAKE-FIXTURE-VALUE');
    }
    expect(store.sweepOrphanAgentSecrets().sort()).toEqual(['agent-call-token/gone', 'agent-call-token/never', 'agent-env/e-orphan', 'app-pending/gone/app_password', 'app-pending/live/old_key', 'data-source/ds-orphan', 'telegram/pending/gone']);
    const left = (db.prepare('SELECT ref FROM secrets ORDER BY ref').all() as Array<{ ref: string }>).map((r) => r.ref);
    expect(left).toEqual(['agent-call-token/live', 'agent-env/e1', 'ai/p1', 'app-pending/live/app_password', 'data-source/ds1', 'telegram/bot/x', 'telegram/pending/live']);
  });
});

const H = { 'x-hatchabot-owner': OWNER };

const iso = (ms: number) => new Date(ms).toISOString();

const NOW = Date.parse('2026-10-20T12:00:00Z');

describe('a copy was downloaded: deleting the stopped source does not park its bot (lifecycle #3)', () => {
  it('export records exportedAt; delete leaves the bot out of the pool unless asked; running again clears the mark', async () => {
    const parked: string[] = [];
    const channel = { kind: 'telegram', pool: { availableCount: () => 0, owns: () => false, addToPool: async (u: string) => { parked.push(u); } }, release: async () => {} };
    const w = await routesWorld({ channel });
    const a = w.agent('src', { webOnly: false });
    await w.secrets.put('chan/src', 'made-up-bot-token');
    w.store.insertChannel({ id: 'c1', agentId: 'src', kind: 'telegram', accountId: 'srcbot', secretRef: 'chan/src', deepLink: 'https://t.me/srcbot', createdAt: 'now' });
    const { runtimeRef } = await w.provider.provision({ agentId: 'src', slug: 'src', workspace: { files: {}, configPatch: { agentId: 'src', authMode: 'api-key' } as never }, env: {} });
    await w.provider.start(runtimeRef);
    w.provider.stateStore.set(runtimeRef, Buffer.from('memory'));
    await exportAgent({ store: w.store, secrets: w.secrets, provider: w.provider, channel: channel as never, sleep: async () => {} } as never, a.id, { purpose: 'run-elsewhere' });
    expect(w.store.getAgent('src')!.state).toBe('STOPPED');
    expect(w.store.getAgent('src')!.exportedAt).toBeTruthy();
    const shown = await w.f.inject({ method: 'GET', url: '/v1/agents', headers: H });
    expect(shown.json().find((x: { id: string }) => x.id === 'src').exportedAt).toBeTruthy();
    // Started again: an ordinary agent, the mark gone.
    w.store.setAgentState('src', 'RUNNING');
    expect(w.store.getAgent('src')!.exportedAt).toBeUndefined();
    w.store.setAgentState('src', 'STOPPED');
    w.store.setAgentExportedAt('src', iso(NOW));
    const del = await w.f.inject({ method: 'DELETE', url: '/v1/agents/src', headers: H });
    expect(del.statusCode).toBeLessThan(300);
    expect(parked).toEqual([]);
    // Asked for: parked as before.
    const b = w.agent('src2', { state: 'STOPPED', webOnly: false, exportedAt: iso(NOW) });
    await w.secrets.put('chan/src2', 'made-up-bot-token-2');
    w.store.insertChannel({ id: 'c2', agentId: b.id, kind: 'telegram', accountId: 'srcbot2', secretRef: 'chan/src2', deepLink: 'https://t.me/srcbot2', createdAt: 'now' });
    const del2 = await w.f.inject({ method: 'DELETE', url: '/v1/agents/src2?recycleBot=1', headers: H });
    expect(del2.statusCode).toBeLessThan(300);
    expect(parked).toEqual(['srcbot2']);
  });
});
