import { runReader, usageReaderFixture } from './helpers/usageReader.js';
import { readerOptions, systemTool } from './helpers/scriptEnv.js';
import { provisionRunning } from './helpers/provisionRunning.js';
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { testWorld } from './helpers/testWorld.js';
import { agentUsage, HOUR_FIELDS, usageFromReader, type HourField } from '../src/orchestrator/usage/usage.js';
import { fakeUsage, fakeWindowModel } from './helpers/usageFake.js';
import { sampleAgentUsage } from '../src/orchestrator/usage/sourceUsage.js';

const OWNER = 'user-owner';
const as = { 'x-hatchabot-owner': OWNER };

// Per-call usage as the transcripts record it (2026-09-28: the old source was
// each session's context size, not what the calls used).
const KITCHEN = fakeUsage([
  { model: 'claude-opus-4-8', input: 1000, session: 's1', at: 2000 },
  { model: 'claude-opus-4-8', input: 500, session: 's2', at: 3000 },
  { model: 'claude-sonnet-5', input: 250, session: 's3', at: 1000 },
]);

async function seedRuntime(p: MockProvider, slug = 'kitchen', agentId = 'a1') {
  const { runtimeRef } = await provisionRunning(p, {
    agentId, slug, workspace: { files: {}, configPatch: { agentId: slug, authMode: 'api-key' } }, env: {},
  } as any);
  return runtimeRef;
}

describe('agentUsage aggregation', () => {
  it('sums what the calls used, groups by model (desc), counts conversations, tracks the last call', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.usage.set(ref, KITCHEN);
    const u = await agentUsage(p, ref, 'kitchen');
    expect(u.totalTokens).toBe(1750);
    expect(u.calls).toBe(3);
    expect(u.sessions).toBe(3);
    expect(u.lastActive).toBe(new Date(3000).toISOString());
    expect(u.byModel.map((m) => [m.model, m.tokens, m.sessions, m.calls])).toEqual([
      ['claude-opus-4-8', 1500, 2, 2],
      ['claude-sonnet-5', 250, 1, 1],
    ]);
    expect(p.execLog).toContainEqual(['usage-read', ref]);
  });
  it('counts input, output, cache reads and cache writes, each kept apart', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.usage.set(ref, fakeUsage([{ input: 10, output: 20, cacheRead: 400_000, cacheWrite: 30_000 }]));
    const u = await agentUsage(p, ref, 'kitchen');
    expect(u).toMatchObject({ input: 10, output: 20, cacheRead: 400_000, cacheWrite: 30_000, totalTokens: 430_030 });
  });

  it('computes tokens/hour from the session span (start → last activity)', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    const HOUR = 3_600_000;
    // 6000 tokens over a 2-hour span (first call → last call) → 3000/hr.
    p.usage.set(ref, fakeUsage([{ model: 'm', input: 4000, at: HOUR }, { model: 'm', input: 2000, at: 3 * HOUR }]));
    const u = await agentUsage(p, ref, 'kitchen');
    expect(u.totalTokens).toBe(6000);
    expect(u.spanMs).toBe(2 * HOUR);
    expect(u.tokensPerHour).toBe(3000);
  });

  it('omits tokens/hour when the span is too short to be meaningful (< 10 min)', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.usage.set(ref, fakeUsage([{ model: 'm', input: 2500, at: 1_000 }, { model: 'm', input: 2500, at: 61_000 }]));
    const u = await agentUsage(p, ref, 'kitchen');
    expect(u.tokensPerHour).toBeUndefined();
  });

  it('returns an empty usage on a nonzero exit or bad json', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    const empty = { totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, sessions: 0, byModel: [] };
    p.usage.set(ref, { code: 1, stdout: '', stderr: 'down' });
    expect(await agentUsage(p, ref, 'kitchen')).toEqual(empty);
    p.usage.set(ref, { code: 0, stdout: 'not json', stderr: '' });
    expect(await agentUsage(p, ref, 'kitchen')).toEqual(empty);
    await expect(agentUsage(p, ref, 'kitchen', { strict: true })).rejects.toThrow();
  });
});

async function world(state = 'RUNNING') {
  const { store, provider, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  const runtimeRef = await seedRuntime(provider);
  if (state !== 'RUNNING') await provider.stop(runtimeRef);
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: state as any, aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
  return { store, provider, f };
}

describe('GET /v1/agents/:id/usage', () => {
  it('returns aggregated usage for a RUNNING agent', async () => {
    const { provider, f } = await world();
    provider.usage.set('*', KITCHEN);
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/usage', headers: as });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ totalTokens: 1750, sessions: 3 });
  });

  it('answers an error, not "nothing used", when the read fails (review, 2026-09-29)', async () => {
    const { provider, f } = await world();
    provider.usage.set('*', { code: 3, stdout: '', stderr: 'usage read failed for kitchen: database is locked' });
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/usage', headers: as });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatch(/Couldn't read Kitchen's usage.*database is locked/);
  });

  it('409s when the agent is not RUNNING', async () => {
    const { f } = await world('STOPPED');
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/usage', headers: as });
    expect(res.statusCode).toBe(409);
  });

  it('404s for an agent the caller does not own', async () => {
    const { f } = await world();
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/usage', headers: { 'x-hatchabot-owner': 'someone-else' } });
    expect(res.statusCode).toBe(404);
  });

  it('marks totals that include time on an earlier source (HB-1272)', async () => {
    const { store, provider, f } = await world();
    provider.usage.set('*', KITCHEN);
    store.insertAIProfile({ id: 'p2', ownerId: OWNER, name: 'Plan', vendor: 'anthropic', kind: 'subscription', model: 'claude-opus-4-8', secretRef: 'ai/p2', createdAt: 'now' });
    store.setAgentApplied('a1', 'p1', 'claude-opus-4-8');
    expect((await f.inject({ method: 'GET', url: '/v1/agents/a1/usage', headers: as })).json()).not.toHaveProperty('earlierSource');
    store.setAgentAIProfile('a1', 'p2');
    store.setAgentApplied('a1', 'p2', 'claude-opus-4-8');
    expect((await f.inject({ method: 'GET', url: '/v1/agents/a1/usage', headers: as })).json()).toMatchObject({ totalTokens: 1750, earlierSource: true });
  });
});

describe('GET /v1/usage (fleet rollup)', () => {
  async function fleetWorld() {
    const { store, provider, f, register } = testWorld();
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    // Two RUNNING agents (different totals so ranking is observable), one STOPPED.
    for (const [id, slug, name, state] of [
      ['a1', 'kitchen', 'Kitchen', 'RUNNING'],
      ['a2', 'den', 'Den', 'RUNNING'],
      ['a3', 'attic', 'Attic', 'STOPPED'],
    ] as const) {
      const { runtimeRef } = await provider.provision({ agentId: id, slug, workspace: { files: {}, configPatch: { agentId: slug, authMode: 'api-key' } }, env: {} } as any);
      if (state === 'RUNNING') await provider.start(runtimeRef);
      store.insertAgent({ id, ownerId: OWNER, name, slug, state, aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    }
    // Den out-uses Kitchen — it should rank first.
    const refOf = (slug: string) => store.listAllActiveAgents().find((a) => a.slug === slug)!.runtimeRef!;
    provider.usage.set(refOf('kitchen'), KITCHEN); // 1750
    provider.usage.set(refOf('den'), fakeUsage([{ model: 'claude-opus-4-8', input: 9000, at: 5000 }]));
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
    return { f, provider, store };
  }

  it('ranks RUNNING agents by tokens and counts stopped ones as skipped (live-only)', async () => {
    const { f } = await fleetWorld();
    const res = await f.inject({ method: 'GET', url: '/v1/usage', headers: as });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.agents.map((a: any) => a.name)).toEqual(['Den', 'Kitchen']); // desc by tokens
    expect(body.agents[0]).toMatchObject({ name: 'Den', totalTokens: 9000 });
    expect(body.totalTokens).toBe(10750);
    expect(body.counted).toBe(2);
    expect(body.skipped).toBe(1); // the STOPPED agent, not shown as zero
  });

  it('attaches an API cost RANGE per agent and a fleet total (api-keyed only)', async () => {
    const { f } = await fleetWorld();
    const body = (await f.inject({ method: 'GET', url: '/v1/usage', headers: as })).json();
    // Den: 9000 opus-4-8 INPUT tokens @ $5/1M → exactly $0.045 (the split
    // is known now, so low = high).
    expect(body.agents[0].billing).toBe('api');
    expect(body.agents[0].cost.low).toBeCloseTo(0.045, 4);
    expect(body.agents[0].cost.high).toBeCloseTo(0.045, 4);
    expect(body.agents[0].cost.partial).toBe(false);
    // Fleet cost sums both api agents: 0.045 (Den) + Kitchen's 1500 opus input
    // (0.0075) + 250 sonnet input @ $2 (0.0005).
    expect(body.cost.agents).toBe(2);
    expect(body.cost.low).toBeCloseTo(0.053, 4);
  });

  it('drops an unreachable container to skipped rather than failing the whole list', async () => {
    const { f, provider, store } = await fleetWorld();
    const den = store.listAllActiveAgents().find((a) => a.slug === 'den')!.runtimeRef!;
    const real = provider.execShell.bind(provider);
    provider.execShell = (async (ref: string, script: string) => {
      if (ref === den) throw new Error('container gone');
      return real(ref, script);
    }) as any;
    const res = await f.inject({ method: 'GET', url: '/v1/usage', headers: as });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.agents.map((a: any) => a.name)).toEqual(['Kitchen']); // Den dropped
    expect(body.skipped).toBe(2); // the STOPPED agent + the unreachable one
  });

  it('a read that exits non-zero counts as skipped, not as an idle agent (review, 2026-09-29)', async () => {
    const { f, provider, store } = await fleetWorld();
    provider.usage.set(store.listAllActiveAgents().find((a) => a.slug === 'den')!.runtimeRef!, { code: 3, stdout: '', stderr: 'database is locked' });
    const body = (await f.inject({ method: 'GET', url: '/v1/usage', headers: as })).json();
    expect(body.agents.map((a: any) => a.name)).toEqual(['Kitchen']);
    expect(body.counted).toBe(1);
    expect(body.skipped).toBe(2);
  });

  it('scopes to the caller — another user sees none of these agents', async () => {
    const { f } = await fleetWorld();
    const res = await f.inject({ method: 'GET', url: '/v1/usage', headers: { 'x-hatchabot-owner': 'someone-else' } });
    expect(res.json()).toMatchObject({ agents: [], counted: 0, skipped: 0 });
  });

  it('does not bill subscription (included) or local agents — cost is null', async () => {
    const { store, provider, f, register } = testWorld();
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'sub', ownerId: OWNER, name: 'Max', vendor: 'anthropic', kind: 'subscription', model: 'claude-opus-4-8', secretRef: 'ai/sub', createdAt: 'now' });
    store.insertAIProfile({ id: 'loc', ownerId: OWNER, name: 'Ollama', vendor: 'local', kind: 'api_key', model: 'gpt-oss', secretRef: 'ai/loc', createdAt: 'now' });
    for (const [id, slug, name, prof] of [['s1', 'sub-agent', 'Maxie', 'sub'], ['l1', 'loc-agent', 'Local', 'loc']] as const) {
      const { runtimeRef } = await provider.provision({ agentId: id, slug, workspace: { files: {}, configPatch: { agentId: slug, authMode: 'api-key' } }, env: {} } as any);
      await provider.start(runtimeRef);
      store.insertAgent({ id, ownerId: OWNER, name, slug, state: 'RUNNING', aiProfileId: prof, hostId: 'h1', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    }
    provider.usage.set('*', KITCHEN);
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
    const body = (await f.inject({ method: 'GET', url: '/v1/usage', headers: as })).json();
    const byName = Object.fromEntries(body.agents.map((a: any) => [a.name, a]));
    expect(byName.Maxie).toMatchObject({ billing: 'included', cost: null });
    expect(byName.Local).toMatchObject({ billing: 'local', cost: null });
    expect(body.cost).toBeNull(); // nothing billable → no fleet cost at all
  });
});

describe('usage history (snapshot trend)', () => {
  it('the fleet usage view records a daily snapshot; history returns non-negative deltas', async () => {
    const { store, provider, f, register } = testWorld();
    // seed two prior days directly, then hit /v1/usage to record today.
    store.upsertUsageSnapshot(OWNER, { day: '2026-09-01', totalTokens: 1000, byBilling: { api: 1000, included: 0, local: 0 }, costLow: 0.01, costHigh: 0.05 });
    store.upsertUsageSnapshot(OWNER, { day: '2026-09-02', totalTokens: 1750, byBilling: { api: 1750, included: 0, local: 0 } });
    // upsert same day overwrites (not duplicate)
    store.upsertUsageSnapshot(OWNER, { day: '2026-09-02', totalTokens: 1800, byBilling: { api: 1800, included: 0, local: 0 } });

    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} } as any);
    await provider.start(runtimeRef);
    store.setAgentRuntimeRef('a1', runtimeRef);
    provider.usage.set('*', KITCHEN);
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });

    const usage = (await f.inject({ method: 'GET', url: '/v1/usage', headers: as })).json();
    expect(usage.byBilling.api).toBe(1750); // 1000+500+250, all on the api-key profile
    const hist = (await f.inject({ method: 'GET', url: '/v1/usage/history', headers: as })).json();
    // 3 distinct days (two seeded + today), oldest→newest, first has no delta
    expect(hist.points.length).toBe(3);
    expect(hist.points[0].delta).toBeUndefined();
    expect(hist.points[1].delta).toBe(800);  // 1800 - 1000
    expect(hist.points.every((p: any) => p.delta === undefined || p.delta >= 0)).toBe(true);
  });

  it('a dip in the cumulative counter clamps the delta to 0, never negative', async () => {
    const store = new Store(new Database(':memory:'));
    store.upsertUsageSnapshot(OWNER, { day: '2026-09-01', totalTokens: 5000, byBilling: {} });
    store.upsertUsageSnapshot(OWNER, { day: '2026-09-02', totalTokens: 3000, byBilling: {} }); // session reset dip
    const snaps = store.listUsageSnapshots(OWNER, 30);
    expect(snaps.map((s) => s.day)).toEqual(['2026-09-01', '2026-09-02']); // oldest→newest
    expect(snaps[0]!.totalTokens).toBe(5000);
  });
});


describe('the reader script itself (2026-09-28)', () => {
  it('sums real calls from a transcript and skips zero-token mirror copies', () => {
    const { code, out } = runReader((root) => {
      mkdirSync(join(root, 'main', 'sessions'), { recursive: true });
      const at = new Date().toISOString();
      const line = (model: string, usage: object) => JSON.stringify({ type: 'message', timestamp: at, message: { model, usage } });
      writeFileSync(join(root, 'main', 'sessions', 's1.jsonl'), [
        line('claude-sonnet-5', { input: 10, output: 5, cacheRead: 100, cacheWrite: 20 }),
        line('claude-sonnet-5', { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }),
        line('delivery-mirror', { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      ].join('\n'));
    });
    expect(code).toBe(0);
    expect(Object.keys(out.models)).toEqual(['claude-sonnet-5']);
    expect(out.models['claude-sonnet-5']).toMatchObject({ calls: 2, input: 11, output: 6, cacheRead: 100, cacheWrite: 20, sessions: 1 });
    expect(Object.values(out.slots as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(137);
    // What each call carried in (input + cache), and the last day's calls.
    expect(out.models['claude-sonnet-5'].maxCtx).toBe(130);
    expect(out.lastCtx).toBeGreaterThan(0);
    expect(out.day).toEqual({ calls: 2, tokens: 137 });
  });
});

// A failed SQLite read used to fall back to the .jsonl files silently; on
// 2026.9 those are pre-migration leftovers, so a much smaller total was saved
// as a real reading (review, 2026-09-29).
describe('the reader script and the agent database (review, 2026-09-29)', () => {
  const dirsFor = (root: string, slug: string) => {
    mkdirSync(join(root, slug, 'agent'), { recursive: true });
    mkdirSync(join(root, slug, 'sessions'), { recursive: true });
    return { db: join(root, slug, 'agent', 'openclaw-agent.sqlite'), sessions: join(root, slug, 'sessions') };
  };
  const call = (input: number) => ({ model: 'claude-sonnet-5', usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 } });
  const jsonl = (input: number) => JSON.stringify({ type: 'message', timestamp: new Date().toISOString(), message: call(input) });

  it('2026.9: reads transcript_events, the archived sessions and pre-upgrade resets, each call once; a leftover plain .jsonl is not read', async () => {
    const { zstdCompressSync } = await import('node:zlib');
    const r = runReader((root) => {
      const p = dirsFor(root, 'kitchen');
      const db = new Database(p.db);
      db.exec('CREATE TABLE transcript_events (session_id TEXT, created_at INTEGER, event_json TEXT, event_zstd BLOB)');
      db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, NULL)').run('s1', Date.now(), JSON.stringify({ id: 'e1', message: call(700) }));
      // A cron session OpenClaw deleted: its calls live on only in the archive (review, 2026-09-29).
      db.exec('CREATE TABLE session_transcript_archives (session_id TEXT, encoding TEXT, archive_blob BLOB)');
      const archived = [{ type: 'message', id: 'e2', timestamp: new Date().toISOString(), message: call(30) }].map((x) => JSON.stringify(x)).join('\n');
      db.prepare('INSERT INTO session_transcript_archives VALUES (?, ?, ?)').run('cron1', 'zstd', zstdCompressSync(Buffer.from(archived)));
      db.close();
      // The same deleted session, also published as a file: counted once.
      writeFileSync(join(p.sessions, 'cron1.jsonl.deleted.2026-09-26T12-00-00Z.abc.zst'), zstdCompressSync(Buffer.from(archived)));
      // A session reset before the upgrade never reached the database: counted.
      writeFileSync(join(p.sessions, 'old.jsonl.reset.2026-09-01'), JSON.stringify({ type: 'message', id: 'e3', timestamp: new Date().toISOString(), message: call(5) }));
      // A plain leftover whose session the database already holds: not read.
      writeFileSync(join(p.sessions, 's1.jsonl'), JSON.stringify({ type: 'message', id: 'e9', timestamp: new Date().toISOString(), message: call(9000) }));
    });
    expect(r.code).toBe(0);
    expect(r.out.models['claude-sonnet-5']).toMatchObject({ calls: 3, input: 735 });
    expect(Object.values(r.out.callSlots as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(3);
  });

  it('2026.7: a database without a transcript_events table still reads the .jsonl files', async () => {
    const r = runReader((root) => {
      const p = dirsFor(root, 'numbers');
      const db = new Database(p.db);
      db.exec('CREATE TABLE memory_chunks (id TEXT)');
      db.close();
      writeFileSync(join(p.sessions, 's1.jsonl'), [jsonl(40), jsonl(2)].join('\n'));
    });
    expect(r.code).toBe(0);
    expect(r.out.models['claude-sonnet-5']).toMatchObject({ calls: 2, input: 42 });
  });

  it('a database that exists but cannot be read fails the read instead of answering from the .jsonl files', async () => {
    const r = runReader((root) => {
      const p = dirsFor(root, 'kitchen');
      writeFileSync(p.db, 'this is not a database, only bytes that fill a page '.repeat(200));
      writeFileSync(join(p.sessions, 'old.jsonl'), jsonl(5));
    });
    expect(r.code).not.toBe(0);
    expect(r.out).toBeUndefined();
    expect(r.stderr).toMatch(/usage read failed for kitchen/);
  });

  it('the sampler stores no reading when the read fails', async () => {
    const { sampleAgentUsage } = await import('../src/orchestrator/usage/sourceUsage.js');
    const { store, provider } = await world();
    provider.usage.set('*', { code: 3, stdout: '', stderr: 'usage read failed for kitchen: database is locked' });
    await sampleAgentUsage({ store, providerFor: () => provider }, store.getAgent('a1')!);
    expect(store.latestTokenTotal('a1')).toBeUndefined();
  });
});

const HOUR = 3_600_000, DAY = 86_400_000;

const NOW = Date.parse('2026-10-20T12:00:00Z');

/** An agent on a mock runtime, and the usage pass's sample of it with its reader answering `answer` at `at`. */
async function sampledAgent() {
  const db = new Database(':memory:');
  const store = new Store(db);
  const provider = new MockProvider();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  const { runtimeRef } = await provider.provision({ agentId: 'a', slug: 'a', workspace: { files: {}, configPatch: { agentId: 'a', authMode: 'api-key' } as never }, env: {} });
  await provider.start(runtimeRef);
  store.insertAgent({ id: 'a', ownerId: OWNER, name: 'A', slug: 'a', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
  const logs: Array<[string, Record<string, unknown>]> = [];
  const sample = async (answer: unknown, at: number) => {
    provider.usage.set(runtimeRef, answer);
    await sampleAgentUsage({ store, providerFor: () => provider, log: (event, detail) => { logs.push([event, detail]); } }, store.getAgent('a')!, at);
  };
  /** Every token sample stored of the agent, oldest first. */
  const rows = () => db.prepare(`SELECT at, total FROM token_samples WHERE agent_id = 'a' ORDER BY at, rowid`).all() as Array<{ at: string; total: number }>;
  return { store, provider, runtimeRef, sample, rows, logs };
}

describe('a partial transcript read is not a counter reading (usage #3)', () => {
  it('rows the reader could not decode: the profile is kept, no token total is written', async () => {
    const { store, sample } = await sampledAgent();
    const read = (input: number, bad: number) => ({ models: { 'claude-opus-4-8': { calls: 2, input, output: 10, cacheRead: 0, cacheWrite: 0, sessions: 1 } }, sessions: 1, first: NOW - HOUR, last: NOW, bad, window: { since: NOW - 30 * DAY, models: {} } });
    await sample(read(2_000_000, 0), NOW);
    expect(store.latestTokenTotal('a')).toBe(2_000_010);
    // A row that would not decode: the total read is smaller than the truth. Not stored.
    await sample(read(1_000_000, 1), NOW + 10 * 60_000);
    expect(store.latestTokenTotal('a')).toBe(2_000_010);
    expect(store.modelProfiles(['a']).get('a')).toBeTruthy();
    // The next whole read counts only what is new.
    await sample(read(2_100_000, 0), NOW + 20 * 60_000);
    expect(store.latestTokenTotal('a')).toBe(2_100_010);
  });
});

// The agent's volume is the agent's to write: a FIFO at a path the reader
// opened held its pass to the exec's 60-second limit (HB-2012).
describe('the reader opens what the agent left without waiting, reads only regular files, and the rest of its pass (HB-2012)', () => {
  const call = (id: string, input: number) => JSON.stringify({ type: 'message', id, timestamp: new Date().toISOString(),
    message: { role: 'assistant', model: 'claude-sonnet-5', usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 } } });
  const mkfifo = systemTool('mkfifo');
  const fifo = (home: string, p: string) => { mkdirSync(dirname(p), { recursive: true }); execFileSync(mkfifo, [p], readerOptions(home)); };
  const put = (p: string, text: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
  /** Two agent directories with a call each (kitchen 40 tokens, main 2), what `build` adds, read once; `before` runs ahead of the reader. */
  function readVolume(build: (v: { home: string; root: string }) => void, before: (home: string) => string = () => '') {
    const { home, root, read } = usageReaderFixture();
    for (const [slug, input] of [['kitchen', 40], ['main', 2]] as const) put(join(root, slug, 'sessions', 's1.jsonl'), call(`${slug}-1`, input));
    build({ home, root });
    const r = read({ before: before(home) });
    expect(r.code, r.stderr).toBe(0);
    return r.out;
  }
  const tokens = (out: { models: Record<string, { input: number }> }) => out.models['claude-sonnet-5']?.input;

  it.each([
    ['a session file', (root: string) => join(root, 'kitchen', 'sessions', 's2.jsonl')],
    // Which conversation each session is, unknown: scheduled spend would be read as chat.
    ['the session index', (root: string) => join(root, 'kitchen', 'sessions', 'sessions.json')],
    // Its calls are missing; the .jsonl files are read as they are without one.
    ['the agent database', (root: string) => join(root, 'kitchen', 'agent', 'openclaw-agent.sqlite')],
  ])('a FIFO as %s is skipped at once, the read partial, and the rest is read', (_, at) => {
    const out = readVolume(({ home, root }) => fifo(home, at(root)));
    expect([tokens(out), out.bad]).toEqual([42, 1]);
  });

  it('a FIFO as the settings, the state database, the kept instruction sizes or a workspace state: each skipped, as unreadable, and the rest read', () => {
    const out = readVolume(({ home, root }) => {
      fifo(home, join(home, 'openclaw.json'));
      fifo(home, join(home, 'state', 'openclaw.sqlite'));
      fifo(home, join(home, 'tmp', 'hatchabot-instruction-sizes-v2.json'));
      put(join(root, 'kitchen', 'agent', 'AGENTS.md'), '# Agents\nKeep the pantry list.\n');
      put(join(root, 'kitchen', 'agent', 'BOOTSTRAP.md'), 'Set up.\n');
      fifo(home, join(root, 'kitchen', 'agent', 'openclaw-workspace-state.json'));
    });
    expect([tokens(out), out.bad]).toEqual([42, 0]);
    expect([out.health.cfg, out.crons, out.health.jobs, out.health.ingress]).toEqual([null, null, null, null]);
    expect(out.health.files.kitchen['AGENTS.md']).toBe('# Agents\nKeep the pantry list.'.length);
    // A state it could not read is no setup done.
    expect(out.health.pending).toEqual(['kitchen']);
  });

  it('the kept instruction sizes are written to a new file: a FIFO left at its temporary name fails that write at once', () => {
    // Made at the name the child will write, from inside the child (its pid is in the name).
    const at = (home: string) => `{ const fs = require("fs"), p = require("path").join(${JSON.stringify(home)}, "tmp", "hatchabot-instruction-sizes-v2.json." + process.pid);
      fs.mkdirSync(require("path").dirname(p), { recursive: true }); require("child_process").execFileSync(${JSON.stringify(mkfifo)}, [p]); }`;
    const out = readVolume(({ root }) => put(join(root, 'kitchen', 'agent', 'AGENTS.md'), '# Agents\nKeep the pantry list.\n'), at);
    expect([tokens(out), out.bad]).toEqual([42, 0]);
    expect(out.health.files.kitchen).toEqual({ 'AGENTS.md': '# Agents\nKeep the pantry list.'.length });
  });

  it('a transcript cut short after its size was taken is a partial read, not a smaller total', () => {
    // Reads of kitchen's s2.jsonl stop part way, as when the file is cut while it is read.
    const first = call('kitchen-2', 100);
    const cut = () => `{
      const fs = require("fs"), open = fs.openSync, read = fs.readSync, left = new Map();
      fs.openSync = function (p, ...a) { const fd = open.call(this, p, ...a); if (String(p).endsWith("s2.jsonl")) left.set(fd, ${first.length + 10}); else left.delete(fd); return fd; };
      fs.readSync = function (fd, buf, offset, length, position) {
        if (!left.has(fd)) return read.apply(this, arguments);
        const k = left.get(fd) > 0 ? read.call(this, fd, buf, offset, Math.min(length, left.get(fd)), position) : 0;
        left.set(fd, left.get(fd) - k); return k;
      };
    }`;
    const out = readVolume(({ root }) => put(join(root, 'kitchen', 'sessions', 's2.jsonl'), `${first}\n${call('kitchen-3', 1000)}\n`), cut);
    // Not 142 tokens of a whole read: the first call of the file, its second lost.
    expect([tokens(out), out.bad]).toEqual([42, 1]);
  });

  it.each([
    ['a FIFO', (home: string, file: string) => fifo(home, file)],
    ['a folder', (_: string, file: string) => mkdirSync(file)],
  ])('an instruction file replaced by %s is one that could not be measured: the last measurement, and its Alert, are kept until it is gone', async (_, replace) => {
    const { home, root, read } = usageReaderFixture();
    writeFileSync(join(home, 'package.json'), JSON.stringify({ version: '2026.9.8' }));
    const file = join(root, 'a', 'agent', 'AGENTS.md');
    put(file, 'x'.repeat(18_400));
    put(join(root, 'a', 'sessions', 's1.jsonl'), call('a-1', 40));
    const { store, sample } = await sampledAgent();
    const pass = async (at: number) => {
      const r = read({ fixturePackage: true });
      expect(r.code, r.stderr).toBe(0);
      await sample(r.out, at);
      return r.out;
    };
    const stored = () => (store.tokenHealths(['a']).get('a')!.health as { files: Record<string, Record<string, number>> }).files.a;
    await pass(NOW);
    expect(store.agentHold('a', 'instruction-alert')).toBe('AGENTS.md:near');
    rmSync(file); replace(home, file);
    expect((await pass(NOW + 10 * 60_000)).health.ffail).toEqual({ a: ['AGENTS.md'] });
    expect(store.agentHold('a', 'instruction-alert')).toBe('AGENTS.md:near');
    expect(stored()).toEqual({ 'AGENTS.md': 18_400 });
    // Not there at all is an answer: the Alert goes.
    rmSync(file, { recursive: true });
    expect((await pass(NOW + 20 * 60_000)).health.ffail).toBeUndefined();
    expect(store.agentHold('a', 'instruction-alert')).toBeUndefined();
  });
});

// Added up before it was checked, a negative count became a negative stored
// counter, which made the next good reading look like a spike, a numeric
// string was joined to the other counts as text, and a first reading whose
// slots held more than its total opened the counter below zero (HB-2016 part 1).
describe("the reader's output is checked whole before any of it is kept (HB-2016 part 1)", () => {
  const SINCE = NOW - 30 * DAY, LAST = NOW - 5 * 60_000;
  const SLOT = new Date(LAST).toISOString(), HOUR_KEY = SLOT.slice(0, 13);
  const bucket = (o: Partial<Record<HourField, number | string>>, n = 13) => HOUR_FIELDS.slice(0, n).map((f) => o[f] ?? 0);
  const model = { calls: 2, input: 1_000, output: 10, cacheRead: 0, cacheWrite: 0, maxCtx: 600, sessions: 1 };
  // A malformed model is one the type would not take: built as it is, then handed on as the reader's JSON.
  const windowModel = (o: Record<string, unknown> = {}): Record<string, unknown> => ({ ...fakeWindowModel({ calls: 2, input: 1_000, output: 10, turns: 2, first: NOW - HOUR, last: LAST, ctxP50: 400, ctxP90: 600,
    h: { [HOUR_KEY]: bucket({ calls: 2, input: 1_000, output: 10, turns: 2 }) as number[] } }), ...o });
  const health = {
    v: 1, since: SINCE, fv: 2, fover: {}, pending: [], lim: {},
    conv: { calls: 2, p50: 400, p90: 600, max: 600, over100k: 0 }, main: { a: { ctx: 600, at: LAST } }, top: [{ kind: 'main', ctx: 600, at: LAST, calls: 2 }],
    cache: { first5: [0, 0, 0], firstCold: [1, 0, 400], inside: [1, 0, 600] }, split: { chat: { 'claude-opus-4-8': [1_000, 10, 0, 0] }, followup: {}, scheduled: {} }, jobTokens: {},
    thinking: { calls: 0, of: 2 }, cfg: { agentThinking: {}, modelThinking: {}, caps: { 'anthropic/claude-opus-4-8': 200_000 } }, files: { a: { 'AGENTS.md': 120 } },
    compactions: { n: 0, last: 0, before: 0 }, jobs: [], ingress: [], big: [], guard: [], streaks: [],
  };
  /** A whole reading as the reader writes one: a total of 1,010 tokens (or `input` + 10), 300 of them in the last 5-minute slot. */
  const reading = (input = 1_000) => ({
    models: { 'claude-opus-4-8': { ...model, input } }, sessions: 1, first: NOW - HOUR, last: LAST, bad: 0, lastCtx: 600,
    slots: { [SLOT]: 300 }, callSlots: { [SLOT]: 1 }, day: { calls: 2, tokens: input + 10 },
    window: { since: SINCE, promptErrors: 0, hourly: true, models: { 'claude-opus-4-8': windowModel({ input }) } },
    health, purposes: { a: 'Plan the week.' }, crons: 1,
  });
  type Reading = ReturnType<typeof reading>;
  /** The next reading, 1,000 tokens on, with `change` made to it. */
  const next = (change: (r: Reading) => unknown) => { const r = reading(2_000); change(r); return r; };
  const opus = (r: Reading) => r.models['claude-opus-4-8'] as Record<string, unknown>;
  const win = (r: Reading) => r.window.models as Record<string, unknown>;

  it.each([
    ['a negative count', (r: Reading) => { opus(r).input = -500; }, 'models'],
    ['a numeric string', (r: Reading) => { opus(r).input = '2000'; }, 'models'],
    ['a null call count', (r: Reading) => { opus(r).calls = null; }, 'models'],
    ['two counts that add up past what a double holds', (r: Reading) => { opus(r).input = 1e308; (r.models as Record<string, unknown>)['claude-sonnet-5'] = { ...model, input: 1e308 }; }, 'models'],
    ["a negative part of its long calls'", (r: Reading) => { opus(r).long = { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 }; }, 'models'],
    ["a long calls' part more than the model's whole", (r: Reading) => { opus(r).long = { input: 5_000, output: 0, cacheRead: 0, cacheWrite: 0 }; }, 'models'],
    ['one-hour writes more than the writes they are part of', (r: Reading) => { opus(r).cacheWrite = 10; opus(r).cacheWrite1h = 20; }, 'models'],
    ['a 5-minute slot of negative tokens', (r: Reading) => { r.slots[SLOT] = -5; }, 'slots'],
    ['more tokens in the 5-minute slots than in the total', (r: Reading) => { r.slots[SLOT] = 2_011; }, 'slots'],
    ['more calls in the 5-minute slots than calls', (r: Reading) => { r.callSlots[SLOT] = 3; }, 'callSlots'],
    ['a 5-minute slot dated before the 30 days', (r: Reading) => { delete r.slots[SLOT]; r.slots['1970-01-01T00:05:00.000Z'] = 300; }, 'slots'],
    ['a 5-minute slot that is no time', (r: Reading) => { r.slots.soon = 300; }, 'slots'],
    ["the last day's tokens as a string", (r: Reading) => { (r.day as Record<string, unknown>).tokens = '9'; }, 'day'],
    ["more tokens in the last day than in the total", (r: Reading) => { r.day.tokens = 3_000; }, 'day'],
    ['the conversations as a string', (r: Reading) => { (r as Record<string, unknown>).sessions = '1'; }, 'sessions'],
    ['the scheduled tasks as a negative', (r: Reading) => { r.crons = -1; }, 'crons'],
    ["a second model of the 30 days without its calls, beside a whole first", (r: Reading) => { const { calls: _, ...rest } = windowModel(); win(r).second = rest; }, 'window.models'],
    ["a second model of the 30 days with an hour's tokens as a string", (r: Reading) => { win(r).second = windowModel({ h: { [HOUR_KEY]: bucket({ calls: 1, input: '500' }) } }); }, 'window.models.h'],
    ["a second model of the 30 days with an hour of 12 counts", (r: Reading) => { win(r).second = windowModel({ h: { [HOUR_KEY]: bucket({ calls: 1 }, 12) } }); }, 'window.models.h'],
    ["a second model of the 30 days with an hour's long part more than the hour", (r: Reading) => { win(r).second = windowModel({ h: { [HOUR_KEY]: bucket({ calls: 1, input: 10, longInput: 500 }, 17) } }); }, 'window.models.h'],
    ["a second model of the 30 days with an hour before them", (r: Reading) => { win(r).second = windowModel({ h: { [new Date(SINCE - 2 * HOUR).toISOString().slice(0, 13)]: bucket({ calls: 1 }) } }); }, 'window.models.h'],
    ["a second model of the 30 days with its one-hour writes more than its writes", (r: Reading) => { win(r).second = windowModel({ cacheWrite: 10, cacheWrite1h: 20 }); }, 'window.models'],
    ['token health whose conversations are null', (r: Reading) => { r.health = { ...health, conv: null as never }; }, 'health.conv'],
    ["token health's largest conversation with its size as a string", (r: Reading) => { r.health = { ...health, top: [{ kind: 'main', ctx: '600' as never, at: LAST, calls: 2 }] }; }, 'health.top'],
    ["token health's scheduled tasks' runs as no list", (r: Reading) => { r.health = { ...health, jobs: {} as never }; }, 'health.jobs'],
    ["token health's mix of a model as a string", (r: Reading) => { r.health = { ...health, split: { ...health.split, chat: { 'claude-opus-4-8': 'lots' as never } } }; }, 'health.split'],
    ['a Purpose that is no text', (r: Reading) => { r.purposes = { a: 5 as never }; }, 'purposes'],
  ])('%s: none of it is kept, and the counter, the profile and token health stay as the last good one left them; the pass logs the field', async (_, change, field) => {
    const { store, provider, runtimeRef, sample, logs } = await sampledAgent();
    await sample(reading(), NOW);
    const kept = { total: store.latestTokenTotal('a'), profile: store.modelProfiles(['a']).get('a'), health: store.tokenHealths(['a']).get('a') };
    expect(kept.total).toBe(1_010);
    expect(kept.profile?.at).toBe(new Date(NOW).toISOString());
    expect(kept.health?.at).toBe(new Date(NOW).toISOString());
    // As a check that the change is the only thing wrong: the next reading as it is, kept.
    expect(usageFromReader(next(() => {}) as never).totalTokens).toBe(2_010);
    await sample(next(change), NOW + 10 * 60_000);
    expect({ total: store.latestTokenTotal('a'), profile: store.modelProfiles(['a']).get('a'), health: store.tokenHealths(['a']).get('a') }).toEqual(kept);
    // Said in the service log, by the field that failed (none of what the reading held).
    expect(logs.filter(([event]) => event === 'usage.sample_refused')).toEqual([['usage.sample_refused', { agentId: 'a', field }]]);
    // As the Usage page and the fleet's reading read it: an error, not a reading (and none where an empty one is the answer).
    await expect(agentUsage(provider, runtimeRef, 'a', { strict: true })).rejects.toThrow(/does not hold together/);
    expect(await agentUsage(provider, runtimeRef, 'a')).toMatchObject({ totalTokens: 0, calls: 0, byModel: [] });
  });

  it("the reader's own nulls are a reading: settings, scheduled tasks' runs, retried messages and scheduled tasks it could not read", async () => {
    const { store, sample, logs } = await sampledAgent();
    await sample(reading(), NOW);
    await sample(next((r) => { r.health = { ...health, cfg: null as never, jobs: null as never, ingress: null as never }; (r as Record<string, unknown>).crons = null; }), NOW + 10 * 60_000);
    expect(store.latestTokenTotal('a')).toBe(2_010);
    expect(logs.filter(([event]) => event === 'usage.sample_refused')).toEqual([]);
    expect(store.modelProfiles(['a']).get('a')?.at).toBe(new Date(NOW + 10 * 60_000).toISOString());
    expect(store.tokenHealths(['a']).get('a')?.at).toBe(new Date(NOW + 10 * 60_000).toISOString());
  });

  it('a first reading whose slots hold more than its total writes no row at all; a whole one writes none below zero, rising to its total', async () => {
    const first = (slots: Record<string, number>) => ({ ...reading(), slots, callSlots: Object.fromEntries(Object.keys(slots).map((k) => [k, 1])) });
    const earlier = new Date(LAST - 60 * 60_000).toISOString();
    const bad = await sampledAgent();
    await bad.sample(first({ [earlier]: 600, [SLOT]: 411 }), NOW);
    expect(bad.rows()).toEqual([]);
    expect(bad.store.modelProfiles(['a']).get('a')).toBeUndefined();
    expect(bad.store.tokenHealths(['a']).get('a')).toBeUndefined();
    const whole = await sampledAgent();
    await whole.sample(first({ [earlier]: 600, [SLOT]: 410 }), NOW);
    const rows = whole.rows();
    expect(rows.length).toBeGreaterThan(2);
    expect(rows[0]!.total).toBe(0);
    rows.forEach((r, i) => expect(r.total).toBeGreaterThanOrEqual(i ? rows[i - 1]!.total : 0));
    expect(rows.at(-1)).toEqual({ at: new Date(NOW).toISOString(), total: 1_010 });
  });
});
