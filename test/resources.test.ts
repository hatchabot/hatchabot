import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { MockProvider } from '../src/providers/mockProvider.js';
import { parseByteSize } from '../src/providers/provider.js';
import { Store } from '../src/store/store.js';
import { registerRoutes } from '../src/api/routes.js';
import { as, seedRunningAgent } from './support/world.js';
import { worlds, world } from './helpers/trackedWorlds.js';

/** Live CPU and memory per agent (docker stats), scoped like everything else. */

describe('parseByteSize', () => {
  it('reads docker\'s units', () => {
    expect(parseByteSize('629.1MiB')).toBe(Math.round(629.1 * 1024 ** 2));
    expect(parseByteSize('1GiB')).toBe(1024 ** 3);
    expect(parseByteSize('2.5GB')).toBe(2.5e9);
    expect(parseByteSize('512kB')).toBe(512e3);
    expect(parseByteSize('0B')).toBe(0);
    expect(parseByteSize('nonsense')).toBe(0);
  });
});

describe('GET /v1/resources', () => {
  async function box() {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
    const provider = new MockProvider();
    const agent = (id: string, ownerId: string, extra: Record<string, unknown> = {}) => store.insertAgent({
      id, ownerId, name: id, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: `docker://hatchabot-${id}-1234`,
      persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now', ...extra,
    } as never);
    agent('mine', 'o'); agent('theirs', 'other'); agent('shared-with-me', 'other');
    store.insertMembership({ id: 'm1', agentId: 'shared-with-me', userId: 'o', role: 'user', status: 'active' } as never);
    provider.statsRows = [
      { name: 'hatchabot-mine-1234', cpuPct: 1.5, memBytes: 300e6, memLimitBytes: 2e9, pids: 20, memPeakBytes: 2e9, memCapHits: 1203, memOomKills: 0 },
      { name: 'hatchabot-theirs-1234', cpuPct: 0.5, memBytes: 900e6, memLimitBytes: 2e9, pids: 30 },
      { name: 'hatchabot-shared-with-me-1234', cpuPct: 0.1, memBytes: 100e6, memLimitBytes: 2e9, pids: 10 },
      { name: 'hatchabot-embedder', cpuPct: 0, memBytes: 629e6, memLimitBytes: 1e9, pids: 43 },
      { name: 'hatchabot-embed-door', cpuPct: 0, memBytes: 18e6, memLimitBytes: 128e6, pids: 7 },
      { name: 'hatchabot-doorman-abc', cpuPct: 0, memBytes: 12e6, memLimitBytes: 128e6, pids: 5 },
    ];
    const f = Fastify();
    await registerRoutes(f, { store, secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} }, providers: new Map([['mock', provider]]), channel: { kind: 'telegram', pool: { owns: () => false } } } as never);
    return f;
  }

  it('the machine owner sees every agent and the machine-level containers, with totals', async () => {
    const f = await box();
    const r = (await f.inject({ method: 'GET', url: '/v1/resources', headers: { 'x-hatchabot-owner': 'o' } })).json();
    const h = r.hosts[0];
    expect(h.containers.map((c: any) => c.agentName ?? c.role).sort()).toEqual(['doorman', 'embed-door', 'embedder', 'mine', 'shared-with-me', 'theirs']);
    // Peak and cap hits travel with the row: five 2026.9 agents had hit a 2 GiB cap hundreds of times unseen (2026-09-24).
    expect(h.containers.find((c: any) => c.agentName === 'mine')).toMatchObject({ cpuPct: 1.5, memBytes: 300e6, memLimitBytes: 2e9, role: 'agent', mine: true, memPeakBytes: 2e9, memCapHits: 1203, memOomKills: 0 });
    expect(h.containers.find((c: any) => c.agentName === 'theirs').mine).toBe(false);
    expect(h.totals).toMatchObject({ cpuPct: 2.1, memBytes: 300e6 + 900e6 + 100e6 + 629e6 + 18e6 + 12e6 });
    // Peaks (a row without one counts its current use) and caps add up, against the machine's RAM.
    expect(h.totals.memPeakBytes).toBe(2e9 + 900e6 + 100e6 + 629e6 + 18e6 + 12e6);
    expect(h.totals.memCapBytes).toBe(2e9 * 3 + 1e9 + 128e6 * 2);
    expect(h.totals.machineMemBytes).toBeGreaterThan(0);
  });

  it('another account sees its own and shared agents only — no machine containers, nobody else\'s', async () => {
    const f = await box();
    const r = (await f.inject({ method: 'GET', url: '/v1/resources', headers: { 'x-hatchabot-owner': 'other' } })).json();
    const names = r.hosts[0].containers.map((c: any) => c.agentName ?? c.role).sort();
    expect(names).toEqual(['shared-with-me', 'theirs']); // the local host is everyone's to list; its agents are not
  });

  it('after a clear the cap hits count from now and the peak is the highest reading since; one agent or all of mine', async () => {
    const f = await box();
    const me = { 'x-hatchabot-owner': 'o' };
    const before = (await f.inject({ method: 'GET', url: '/v1/resources', headers: me })).json().hosts[0].containers.find((c: any) => c.agentName === 'mine');
    expect(before).toMatchObject({ memPeakBytes: 2e9, memCapHits: 1203 });
    expect((await f.inject({ method: 'POST', url: '/v1/agents/mine/resources/clear', headers: me, payload: {} })).json()).toEqual({ cleared: 1 });
    const after = (await f.inject({ method: 'GET', url: '/v1/resources', headers: me })).json().hosts[0].containers.find((c: any) => c.agentName === 'mine');
    expect(after.memCapHits).toBe(0);
    expect(after.memPeakBytes).toBe(300e6); // the current reading is the new high-water mark
    expect(after.clearedAt).toBeTruthy();
    // Not the caller's agent: refused. All of mine: counts them.
    expect((await f.inject({ method: 'POST', url: '/v1/agents/theirs/resources/clear', headers: me, payload: {} })).statusCode).toBe(404);
    expect((await f.inject({ method: 'POST', url: '/v1/resources/clear', headers: me, payload: {} })).json().cleared).toBeGreaterThanOrEqual(3); // the machine owner clears every agent
  });
});

afterEach(async () => { vi.restoreAllMocks(); for (const w of worlds.splice(0)) await w.f.close(); });

describe('cap hits after a clear count again once a new container starts (audit #054)', () => {
  it('a counter below the cleared baseline is a new one: it counts whole, and keeps counting past the old total', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const name = 'hatchabot-fixture-a1';
    w.store.setAgentRuntimeRef(id, `docker://${name}`);
    const row = (hits: number) => [{ name, cpuPct: 1, memBytes: 100, memLimitBytes: 1000, pids: 1, memCapHits: hits, memPeakBytes: 100 }];
    let clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const shown = async () => {
      clock += 4000; // past the three-second stats cache
      const res = await w.f.inject({ method: 'GET', url: '/v1/resources', headers: as() });
      expect(res.statusCode).toBe(200);
      return res.json().hosts[0].containers.find((c: { agentId?: string }) => c.agentId === id).memCapHits as number;
    };
    w.provider.statsRows = row(1200);
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/resources/clear`, headers: as(), payload: {} })).statusCode).toBe(200);
    expect(w.store.getAgent(id)!.memoryCapBaseline).toBe(1200);
    // The same container hits its cap again: counted from the clear.
    w.provider.statsRows = row(1230);
    expect(await shown()).toBe(30);
    // Rebuilt: the new container's counter starts again from zero.
    w.provider.statsRows = row(50);
    expect(await shown()).toBe(50);
    expect(w.store.getAgent(id)!.memoryCapBaseline).toBeUndefined();
    w.provider.statsRows = row(1300);
    expect(await shown()).toBe(1300);
    // The agent list reads the same way.
    w.provider.infoOverride.set(`docker://${name}`, { memCapHits: 1300 });
    const list = await w.f.inject({ method: 'GET', url: '/v1/agents', headers: as() });
    expect(list.json().find((a: { id: string }) => a.id === id).memoryCapHits).toBe(1300);
  });

  it('a new container that passed the old total before it was read still counts whole (HB-0234)', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const name = 'hatchabot-fixture-a1';
    const mockRef = w.store.getAgent(id)!.runtimeRef!;
    w.store.setAgentRuntimeRef(id, `docker://${name}`);
    const row = (hits: number, startedAt: string) => [{ name, cpuPct: 1, memBytes: 100, memLimitBytes: 1000, pids: 1, memCapHits: hits, memPeakBytes: 100, startedAt }];
    let clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const shown = async () => {
      clock += 4000; // past the three-second stats cache
      const res = await w.f.inject({ method: 'GET', url: '/v1/resources', headers: as() });
      return res.json().hosts[0].containers.find((c: { agentId?: string }) => c.agentId === id).memCapHits as number;
    };
    const first = '2026-10-24T08:00:00.000Z', second = '2026-10-25T08:00:00.000Z';
    w.provider.statsRows = row(1200, first);
    await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/resources/clear`, headers: as(), payload: {} });
    expect(w.store.getAgent(id)).toMatchObject({ memoryCapBaseline: 1200, memoryCapBaselineStartedAt: first });
    w.provider.statsRows = row(1230, first);
    expect(await shown()).toBe(30);
    // Rebuilt, and under pressure: 1500 hits before anyone looked. All of them are the new container's.
    w.provider.statsRows = row(1500, second);
    expect(await shown()).toBe(1500);
    expect(w.store.getAgent(id)!.memoryCapBaseline).toBeUndefined();
    // The agent list judges by the container's start too.
    w.store.clearMemoryPeaks(id, 1500, second);
    w.provider.infoOverride.set(`docker://${name}`, { memCapHits: 1600, startedAt: '2026-10-26T08:00:00.000Z' });
    const list = await w.f.inject({ method: 'GET', url: '/v1/agents', headers: as() });
    expect(list.json().find((a: { id: string }) => a.id === id).memoryCapHits).toBe(1600);
    // A cap set takes the start with its baseline.
    w.store.setAgentRuntimeRef(id, mockRef);
    w.provider.infoOverride.set(mockRef, { memCapHits: 1600, startedAt: '2026-10-26T08:00:00.000Z' });
    const cap = await w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: as(), payload: { memoryCap: '2g' } });
    expect(cap.statusCode).toBe(200);
    expect(w.store.getAgent(id)).toMatchObject({ memoryCapBaseline: 1600, memoryCapBaselineStartedAt: '2026-10-26T08:00:00.000Z' });
  });

  it('a new container that has not reached the baseline shows its own hits in the agent list too', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!;
    w.store.clearMemoryPeaks(id, 900);
    w.provider.infoOverride.set(ref, { memCapHits: 40 });
    const list = await w.f.inject({ method: 'GET', url: '/v1/agents', headers: as() });
    expect(list.json().find((a: { id: string }) => a.id === id).memoryCapHits).toBe(40);
  });
});
