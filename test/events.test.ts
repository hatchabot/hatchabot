import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { testWorld } from './helpers/testWorld.js';

function world() {
  const store = new Store(new Database(':memory:'));
  store.insertAgent({
    id: 'a1', ownerId: 'o', name: 'A', slug: 'a1', state: 'PROVISIONING',
    aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false,
    createdAt: 'now', updatedAt: 'now',
  });
  return store;
}

describe('agent events', () => {
  it('round-trips a normal detail', () => {
    const store = world();
    store.recordEvent('a1', 'runtime.started', { runtimeRef: 'docker://x' });
    expect(store.listEvents(['a1'])[0]!.detail).toEqual({ runtimeRef: 'docker://x' });
  });

  it('truncates an oversized detail without corrupting the whole timeline', () => {
    const store = world();
    // The real producer of oversized details: provision.failed carrying up to
    // 2000 chars of docker stderr. Truncating the serialized JSON mid-string
    // made listEvents throw on read — the activity feed bricking itself
    // exactly when a long error was worth reading.
    store.recordEvent('a1', 'provision.failed', { error: 'x'.repeat(5000) });
    store.recordEvent('a1', 'runtime.started', { ok: true });
    const events = store.listEvents(['a1']);
    expect(events).toHaveLength(2);
    expect(events[1]!.detail).toMatchObject({ truncated: true });
  });

  it('reads the clipped outcome from an old operation event in both timelines', () => {
    const store = world();
    const prefix = 'x'.repeat(580);
    const outcome = prefix + 'guest-' + 'a'.repeat(14);
    store.rawDb().prepare('INSERT INTO agent_events (agent_id, at, event, detail) VALUES (?, ?, ?, ?)')
      .run('a1', 'now', 'op.failed', JSON.stringify({ op: 'fixture', outcome }));
    for (const rows of [store.listEvents(['a1']), store.eventsForOperation('a1', 'fixture')]) {
      expect(rows[0]?.detail?.outcome).toBe(prefix + '<redacted>');
    }
    const current = 'x'.repeat(590) + 'guest-cafe';
    store.recordEvent('a1', 'op.failed', { op: 'now', outcome: current });
    expect(store.eventsForOperation('a1', 'now')[0]?.detail?.outcome).toBe(current);
  });

  it('accounts for an earlier complete replacement before a legacy event cut in both readers', () => {
    const store = world();
    const identity = ['guest-' + 'a'.repeat(24), 'hatchabot.invalid'].join('@');
    const prefix = ('Failed to copy ' + identity + ' to volume ').padEnd(580, '.');
    const excerpt = (prefix + identity).slice(0, 600).replace(identity, '<redacted>');
    expect(excerpt).toHaveLength(562);
    store.rawDb().prepare('INSERT INTO agent_events (agent_id, at, event, detail) VALUES (?, ?, ?, ?)')
      .run('a1', 'now', 'op.failed', JSON.stringify({ op: 'fixture', outcome: excerpt }));
    for (const rows of [store.listEvents(['a1']), store.eventsForOperation('a1', 'fixture')]) {
      expect(rows[0]?.detail?.outcome).toBe(prefix.replace(identity, '<redacted>') + '<redacted>');
    }
  });

  it('tolerates a torn row written before truncation kept JSON valid', () => {
    const store = world();
    (store as any).db
      .prepare(`INSERT INTO agent_events (agent_id, at, event, detail) VALUES (?, ?, ?, ?)`)
      .run('a1', 'now', 'old.event', '{"error":"cut off mid-str');
    const events = store.listEvents(['a1']);
    expect(events).toHaveLength(1);
    expect(events[0]!.detail).toMatchObject({ unparseable: expect.any(String) });
  });
});

const OWNER = 'user-owner';
const as = { 'x-hatchabot-owner': OWNER };

async function routeWorld() {
  const { store, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  store.insertAgent({ id: 'a2', ownerId: OWNER, name: 'Garage', slug: 'garage', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  store.recordEvent('a1', 'runtime.started', { ok: true });
  store.recordEvent('a2', 'runtime.rebuilt', {});
  await register({ reportDoctor: async () => [] });
  return { store, f };
}

describe('GET /v1/events', () => {
  it('returns events across all the owner\'s agents, with agentName', async () => {
    const { f } = await routeWorld();
    const res = await f.inject({ method: 'GET', url: '/v1/events', headers: as });
    expect(res.statusCode).toBe(200);
    const evs = res.json();
    expect(evs).toHaveLength(2);
    expect(evs.every((e: any) => e.agentName)).toBe(true);
  });

  it('masks the old event copy before formatting its timeline and report', async () => {
    const { store, f } = await routeWorld();
    try {
      const prefix = 'failed. '.repeat(72) + 'at: ';
      const fragment = 'guest-' + 'a'.repeat(14);
      expect(prefix + fragment).toHaveLength(600);
      store.rawDb().prepare('INSERT INTO agent_events (agent_id, at, event, detail) VALUES (?, ?, ?, ?)')
        .run('a1', new Date().toISOString(), 'op.failed', JSON.stringify({ op: 'fixture', outcome: prefix + fragment }));
      for (const url of ['/v1/events?agentId=a1', '/v1/agents/a1/events', '/v1/diagnostics']) {
        const res = await f.inject({ url, headers: as });
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain('at: <redacted>');
        expect(res.body).not.toContain(fragment);
      }
    } finally { await f.close(); }
  });

  it.each([['op.resume_failed', 300], ['op.start_failed', 200], ['op.start_failed', 300], ['op.resume_failed', 262]] as const)(
    'masks the %s error clipped at %s in the owner timeline', async (event, limit) => {
      const { store, f } = await routeWorld();
      try {
        const prefix = (limit === 262 ? 'Volume <redacted> offline at ' : 'Volume offline at ').padEnd(limit - 12, '.');
        store.rawDb().prepare('INSERT INTO agent_events (agent_id, at, event, detail) VALUES (?, ?, ?, ?)')
          .run('a1', new Date().toISOString(), event, JSON.stringify({ error: prefix + 'guest-abcdef' }));
        const res = await f.inject({ url: '/v1/agents/a1/events', headers: as });
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain(prefix + '<redacted>');
        expect(res.body).not.toContain('guest-abcdef');
      } finally { await f.close(); }
    });

  it('withholds pre-upgrade hook diagnostics, including a cut-off credential', async () => {
    const { store, f } = await routeWorld();
    try {
      for (const event of ['rebuild_hook.ran', 'rebuild_hook.failed', 'rebuild_hook.error']) {
        store.recordEvent('a1', event, { code: 7, output: 'fixture ending with no field name', error: 'old garden credential' });
      }
      store.recordEvent('a1', 'rebuild_hook.failed', { code: 7, redacted: true, output: 'No space left on device' });
      for (const query of ['', '?agentId=a1']) {
        const res = await f.inject({ url: '/v1/events' + query, headers: as });
        expect(res.statusCode).toBe(200);
        expect(res.json().filter((row: { event: string }) => row.event.startsWith('rebuild_hook.'))).toHaveLength(4);
        expect(res.body).toContain('No space left on device');
        expect(res.body).not.toContain('fixture ending');
        expect(res.body).not.toContain('old garden credential');
      }
      const setup = await f.inject({ url: '/v1/agents/a1/events', headers: as });
      expect(setup.statusCode).toBe(200);
      expect(setup.body).not.toContain('old garden credential');
    } finally { await f.close(); }
  });

  it('filters to a single agent with ?agentId=', async () => {
    const { f } = await routeWorld();
    const res = await f.inject({ method: 'GET', url: '/v1/events?agentId=a1', headers: as });
    const evs = res.json();
    expect(evs).toHaveLength(1);
    expect(evs[0].agentId).toBe('a1');
  });

  it('returns empty for an agent the caller cannot see (no cross-owner probing)', async () => {
    const { f } = await routeWorld();
    const res = await f.inject({ method: 'GET', url: '/v1/events?agentId=someone-elses-agent', headers: as });
    expect(res.json()).toEqual([]);
  });
});

describe('stale "channel.dm_policy unchanged" rows (review, 2026-09-29)', () => {
  it('are dropped once at start; real results, other events and later rows stay', () => {
    const db = new Database(':memory:');
    const store = new Store(db);
    store.insertAgent({
      id: 'a1', ownerId: 'o', name: 'A', slug: 'a1', state: 'PROVISIONING',
      aiProfileId: 'p', hostId: 'h', persona: '', sharedMemory: false,
      createdAt: 'now', updatedAt: 'now',
    });
    // As an older build left them: the cleanup marker absent, the noise present.
    db.exec(`DELETE FROM store_migrations`);
    store.recordEvent('a1', 'channel.dm_policy', { policy: 'allowlist', result: 'unchanged' });
    store.recordEvent('a1', 'channel.dm_policy', { policy: 'allowlist', result: 'unchanged' });
    store.recordEvent('a1', 'channel.dm_policy', { policy: 'allowlist', result: 'set' });
    store.recordEvent('a1', 'runtime.started', { result: 'unchanged' });
    db.prepare(`INSERT INTO agent_events (agent_id, at, event, detail) VALUES ('a1', 'now', 'channel.dm_policy', 'not json')`).run();
    new Store(db); // the next start
    const kept = () => store.listEvents(['a1']).map((e) => `${e.event}:${(e.detail as any)?.result ?? '-'}`).sort();
    expect(kept()).toEqual(['channel.dm_policy:-', 'channel.dm_policy:set', 'runtime.started:unchanged']);
    // Once: a row recorded afterwards is not touched by later starts.
    store.recordEvent('a1', 'channel.dm_policy', { policy: 'allowlist', result: 'unchanged' });
    new Store(db);
    expect(kept()).toHaveLength(4);
  });
});
