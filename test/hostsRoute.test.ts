import { describe, expect, it, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { hostname } from 'node:os';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { registerRoutes } from '../src/api/routes.js';
import type { SecretStore } from '../src/secrets/secretStore.js';
import { moveAgentToHost } from '../src/orchestrator/transfer/moveHost.js';
import { exportAgent, importAgent } from '../src/orchestrator/transfer/transfer.js';
import { rmSync } from 'node:fs';
import { deferred, dirs, closers, world } from './helpers/agentRoutesWorld.js';

class MemSecrets implements SecretStore {
  map = new Map<string, string>();
  async put(r: string, v: string) { this.map.set(r, v); }
  async get(r: string) { const v = this.map.get(r); if (v === undefined) throw new Error('missing'); return v; }
  async delete(r: string) { this.map.delete(r); }
}

describe('GET /v1/hosts names the local machine concretely', () => {
  it('serves the live hostname for the local host, and not for a runner', async () => {
    const store = new Store(new Database(':memory:'));
    // The stored name is a LABEL written once at first boot; the card wants the
    // machine, which also stays right if the box is later renamed.
    store.insertHost({ id: 'h1', ownerId: 'dev-owner', kind: 'local', provider: 'mock', name: 'This machine (old-name)', settings: {}, createdAt: 'now' });
    store.insertHost({ id: 'h2', ownerId: 'dev-owner', kind: 'cloud', provider: 'mock', name: 'Laptop runner', settings: {}, createdAt: 'now' });
    const app = Fastify();
    await registerRoutes(app, {
      store, secrets: new MemSecrets(), providers: new Map([['mock', new MockProvider()]]),
      channel: { pool: { availableCount: () => 0 }, release: async () => {} } as any,
    });
    const rows = JSON.parse((await app.inject({ method: 'GET', url: '/v1/hosts' })).body);
    const local = rows.find((h: any) => h.id === 'h1');
    const runner = rows.find((h: any) => h.id === 'h2');
    expect(local.hostname).toBe(hostname());
    expect(local.name).toBe('This machine (old-name)'); // label untouched
    expect(runner.hostname).toBeUndefined(); // a runner is named by its label
    await app.close();
  });
});

const OWNER = 'user-owner';

const H = { 'x-hatchabot-owner': OWNER };

afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('a host being removed takes no new agent (HB-0275)', () => {
  it('a create aimed at it during its reachability check is refused, and the host goes empty', async () => {
    const w = await world();
    const entered = deferred(), gate = deferred();
    w.provider.reachable = async () => { entered.resolve(); await gate.promise; return false; };
    const del = w.f.inject({ method: 'DELETE', url: '/v1/hosts/h2', headers: H });
    await entered.promise;
    const created = await w.f.inject({ method: 'POST', url: '/v1/agents', headers: H, payload: { name: 'Garage agent', hostId: 'h2', aiProfileId: 'p1', telegram: false } });
    expect(created.statusCode).toBe(409);
    expect(created.json().error).toMatch(/being removed/);
    gate.resolve();
    expect((await del).statusCode).toBe(200);
    expect(w.store.getHost('h2')).toBeUndefined();
    expect(w.store.listAgents(OWNER).some((a) => a.hostId === 'h2')).toBe(false);
  });

  it('a second Remove while one is under way is told so and lets nothing go: the first holds the host until it ends (HB-1622)', async () => {
    const w = await world();
    const entered = deferred(), gate = deferred();
    w.provider.reachable = async () => { entered.resolve(); await gate.promise; return false; };
    const del = w.f.inject({ method: 'DELETE', url: '/v1/hosts/h2', headers: H });
    try {
      await entered.promise;
      const again = await w.f.inject({ method: 'DELETE', url: '/v1/hosts/h2', headers: H });
      expect([again.statusCode, again.json()]).toEqual([409, { error: 'That host is being removed.' }]);
      const created = await w.f.inject({ method: 'POST', url: '/v1/agents', headers: H, payload: { name: 'Garage agent', hostId: 'h2', aiProfileId: 'p1', telegram: false } });
      expect(created.statusCode).toBe(409);
      expect(created.json().error).toMatch(/being removed/);
    } finally { gate.resolve(); }
    expect((await del).statusCode).toBe(200);
    expect(w.store.getHost('h2')).toBeUndefined();
  });

  it('an agent that reached it another way meanwhile keeps the host', async () => {
    const w = await world();
    const entered = deferred(), gate = deferred();
    w.provider.reachable = async () => { entered.resolve(); await gate.promise; return false; };
    const del = w.f.inject({ method: 'DELETE', url: '/v1/hosts/h2', headers: H });
    await entered.promise;
    await w.agent('workshop', { hostId: 'h2' });
    gate.resolve();
    const r = await del;
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/still run on this host/);
    expect(w.store.getHost('h2')).toBeDefined();
    // The reservation ends with the request: a later delete is judged afresh.
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents', headers: H, payload: { name: 'Shed agent', hostId: 'h2', aiProfileId: 'p1', telegram: false } })).statusCode).toBe(202);
  });

  it('an agent that arrived while the machine was asked keeps its browser there: nothing is removed', async () => {
    const w = await world();
    let n = 0;
    w.provider.daemonId = async () => `made-up-daemon-${n++}`; // the runner and this machine differ
    (w.provider as unknown as { browsers: Map<string, boolean> }).browsers.set('hatchabot-workshop', true);
    const stopped: string[] = [];
    w.provider.stopBrowser = async (c: string) => { stopped.push(c); };
    const entered = deferred(), gate = deferred();
    w.provider.reachable = async () => { entered.resolve(); await gate.promise; return true; };
    const del = w.f.inject({ method: 'DELETE', url: '/v1/hosts/h2', headers: H });
    await entered.promise;
    await w.agent('workshop', { hostId: 'h2' });
    gate.resolve();
    expect((await del).statusCode).toBe(409);
    expect(stopped).toEqual([]);
    expect(w.store.getHost('h2')).toBeDefined();
  });

  it('a move whose target is removed while the daemons are asked is cancelled, and the agent stays put', async () => {
    const w = await world();
    await w.agent('porch');
    const target = new MockProvider();
    const entered = deferred(), gate = deferred();
    target.daemonId = async () => { entered.resolve(); await gate.promise; return 'made-up-runner-daemon'; };
    const move = moveAgentToHost({ store: w.store, secrets: w.secrets, channel: w.channel as never, source: w.provider, target, sleep: async () => {} } as never, 'porch', 'h2');
    await entered.promise;
    w.store.deleteHost('h2');
    gate.resolve();
    await expect(move).rejects.toThrow(/removed meanwhile/);
    expect(w.store.getAgent('porch')?.hostId).toBe('h1');
    expect(w.store.operationsWithStatus(['queued', 'running', 'interrupted', 'held']).filter((o) => o.kind === 'move-host')).toEqual([]);
  });

  it('a move whose runner is removed while the route checks versions is refused as that, not a server error', async () => {
    const w = await world();
    await w.agent('porch');
    const info = w.provider.info.bind(w.provider);
    w.provider.info = async (ref: string) => { w.store.deleteHost('h2'); return info(ref); };
    const r = await w.f.inject({ method: 'POST', url: '/v1/agents/porch/move-host', headers: H, payload: { hostId: 'h2' } });
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error).toMatch(/being removed/);
    expect(w.store.getAgent('porch')?.hostId).toBe('h1');
  });

  it('an import whose machine is removed while its bot token is checked is refused, and nothing lands there', async () => {
    const src = await world();
    await src.agent('pantry', { webOnly: false });
    await src.secrets.put('chan/pantry', 'made-up-bot-secret');
    src.store.insertChannel({ id: 'ch', agentId: 'pantry', kind: 'telegram', accountId: 'pantry_helper_bot', secretRef: 'chan/pantry', deepLink: 'https://t.me/pantry_helper_bot', createdAt: 'now' });
    const { data } = await exportAgent({ store: src.store, secrets: src.secrets, provider: src.provider, channel: src.channel, sleep: async () => {} } as never, 'pantry');
    const dst = await world();
    const deps = { store: dst.store, secrets: dst.secrets, provider: dst.provider, channel: dst.channel, sleep: async () => {} } as never;
    const imported = importAgent(deps, data, {
      ownerId: OWNER, hostId: 'h2', aiProfileId: 'p1',
      // The runner's removal finishes while Telegram is asked.
      verifyToken: async () => { dst.store.deleteHost('h2'); return 'pantry_helper_bot'; },
    });
    await expect(imported).rejects.toThrow(/removed meanwhile/);
    expect(dst.store.listAllActiveAgents().filter((a) => a.slug === 'pantry')).toEqual([]);
  });
});
