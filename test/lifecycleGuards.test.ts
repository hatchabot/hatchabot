import { describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { MemSecrets, testWorld } from './helpers/testWorld.js';
import { clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { until } from './helpers/until.js';

/**
 * Route-level guards around agents that are mid-operation or moved away.
 * These 409s are the HTTP face of the one-poller-per-bot rule: a migrate or
 * adopt holds the busy flag precisely because from the outside the agent
 * looks like an ordinary stopped one.
 */

const OWNER = 'user-owner';
const as = { 'x-hatchabot-owner': OWNER };

async function world(machineOwner = OWNER) {
  const { store, provider, f, register } = testWorld();
  store.insertHost({
    id: 'h1', ownerId: machineOwner, kind: 'local', provider: 'mock',
    name: 'box', settings: {}, createdAt: 'now',
  });
  store.insertAIProfile({
    id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now',
  });
  const { runtimeRef } = await provider.provision({
    agentId: 'a1', slug: 'kitchen',
    workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } },
    env: {},
  });
  await provider.start(runtimeRef);
  store.insertAgent({
    id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING',
    aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true,
    createdAt: 'now', updatedAt: 'now',
  });
  store.setAgentRuntimeRef('a1', runtimeRef);
  store.setAgentState('a1', 'RUNNING');
  await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
  return { store, provider, f };
}


describe('busy agents answer 409 on lifecycle routes', () => {
  for (const call of [
    { method: 'POST' as const, url: '/v1/agents/a1/stop' },
    { method: 'POST' as const, url: '/v1/agents/a1/start' },
    { method: 'POST' as const, url: '/v1/agents/a1/rebuild' },
    { method: 'POST' as const, url: '/v1/agents/a1/provision' },
    { method: 'DELETE' as const, url: '/v1/agents/a1' },
    { method: 'GET' as const, url: '/v1/agents/a1/backup' },
  ]) {
    it(`${call.method} ${call.url}`, async () => {
      const { f } = await world();
      // What a migrate/adopt/import does for its whole duration. Mid-migrate
      // the source sits STOPPED with no tombstone yet — without this guard a
      // Start here boots the copy whose bot is about to belong elsewhere.
      markBusy('a1');
      const res = await f.inject({ method: call.method, url: call.url, headers: as });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/already running/i);
    });
  }

  it('clears with the flag: the same call succeeds once the operation ends', async () => {
    const { f } = await world();
    markBusy('a1');
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/stop', headers: as })).statusCode).toBe(409);
    clearBusy('a1');
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/stop', headers: as })).statusCode).toBe(200);
  });
});

describe('moved-away agents cannot be resurrected', () => {
  it('refuses to start the stale copy after a migration', async () => {
    const { store, f } = await world();
    store.setAgentState('a1', 'STOPPED');
    store.setAgentMigratedTo('a1', 'Desktop (2026-08-06)');
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/start', headers: as });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/moved to Desktop/);
  });

  it('refuses to EXPORT a moved-away copy — the archive holds the live token', async () => {
    const { store, f } = await world();
    store.setAgentState('a1', 'STOPPED');
    store.setAgentMigratedTo('a1', 'Desktop (2026-08-06)');
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/backup', headers: as });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/moved to Desktop/);
  });

  it('refuses to re-MIGRATE a moved-away copy to a third server', async () => {
    const { store, f } = await world();
    store.setAgentState('a1', 'STOPPED');
    store.setAgentMigratedTo('a1', 'Desktop (2026-08-06)');
    store.insertPeer({
      id: 'peer1', ownerId: OWNER, name: 'Laptop', url: 'http://laptop:8080',
      secretRef: 'peer/x', createdAt: 'now',
    });
    const res = await f.inject({
      method: 'POST', url: '/v1/agents/a1/rehost', headers: as, payload: { peerId: 'peer1' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/moved to Desktop/);
  });
});

describe('per-account agent cap', () => {
  it('refuses a member’s eleventh live agent by default, exempts the machine owner, and honors 0', async () => {
    vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', undefined);
    try {
      for (const machineOwner of ['user-host', OWNER]) {
        const { store, f } = await world(machineOwner);
        const first = store.getAgent('a1')!;
        for (let n = 2; n <= 10; n++) {
          store.insertAgent({ ...first, id: `a${n}`, name: `Agent ${n}`, slug: `agent-${n}` });
        }
        const create = (name: string) => f.inject({
          method: 'POST', url: '/v1/agents', headers: as, payload: { name, aiProfileId: 'p1', hostId: 'h1' },
        });
        if (machineOwner !== OWNER) {
          const refused = await create('Eleventh');
          expect(refused.statusCode).toBe(429);
          expect(refused.json().error).toBe("You've reached the limit of 10 agents on this server. Delete one first.");
          vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', '0');
        }
        const eleventh = await create('Eleventh');
        expect(eleventh.statusCode).toBe(202);
        vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', undefined);
        if (machineOwner !== OWNER) {
          expect((await create('Twelfth')).statusCode).toBe(429);
          expect(store.listAgents(OWNER).map(a => a.id)).toContain(eleventh.json().id);
          expect(store.getAgent('a1')?.state).toBe('RUNNING');
        }
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('an archived row leaves the last slot available and needs a slot to return', async () => {
    vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', '2');
    try {
      for (const machineOwner of ['user-host', OWNER]) {
        const { store, f } = await world(machineOwner);
        const first = store.getAgent('a1')!;
        store.insertAgent({ ...first, id: 'archived', slug: 'garden', name: 'Garden', state: 'ARCHIVED' });
        const made = await f.inject({ method: 'POST', url: '/v1/agents', headers: as,
          payload: { name: 'Second', aiProfileId: 'p1', hostId: 'h1', telegram: false } });
        expect(made.statusCode, made.body).toBe(202);
        const restore = await f.inject({ method: 'POST', url: '/v1/agents/archived/restore', headers: as, payload: {} });
        expect(restore.statusCode, restore.body).toBe(machineOwner === OWNER ? 202 : 429);
        expect(store.getAgent('archived')?.state === 'ARCHIVED').toBe(machineOwner !== OWNER);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('HATCHABOT_MAX_AGENTS_PER_MEMBER caps non-host-owner accounts only', async () => {
    const { f, store } = await world();
    store.insertAIProfile({ id: 'pm', ownerId: 'user-member', name: 'Theirs AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/pm', createdAt: 'now' });
    store.insertAgent({ id: 'm1', ownerId: 'user-member', name: 'Theirs', slug: 'theirs', state: 'PROVISIONING', aiProfileId: 'pm', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    store.setAgentState('m1', 'RUNNING');
    process.env.HATCHABOT_MAX_AGENTS_PER_MEMBER = '1';
    try {
      const member = await f.inject({ method: 'POST', url: '/v1/agents', headers: { 'x-hatchabot-owner': 'user-member' }, payload: { name: 'Second', aiProfileId: 'pm', hostId: 'h1' } });
      expect(member.statusCode).toBe(429);
      expect(member.json().error).toMatch(/Members may run up to 1/);
      const posture = await f.inject({ url: '/v1/security/posture', headers: { 'x-hatchabot-owner': 'user-member' } });
      expect(posture.json().report.limits).toMatchObject({ remainingAgents: 0, accountCapExempt: false });
      const owner = await f.inject({ method: 'POST', url: '/v1/agents', headers: as, payload: { name: 'Mine2', aiProfileId: 'p1', hostId: 'h1' } });
      expect(owner.statusCode).toBe(202); // host owner is not subject to the member cap
    } finally { delete process.env.HATCHABOT_MAX_AGENTS_PER_MEMBER; }
  });

  it('HATCHABOT_MAX_AGENTS_TOTAL caps the whole fleet, host owner included', async () => {
    const { f } = await world(); // a1 exists
    process.env.HATCHABOT_MAX_AGENTS_TOTAL = '1';
    try {
      const res = await f.inject({ method: 'POST', url: '/v1/agents', headers: as, payload: { name: 'Second', aiProfileId: 'p1', hostId: 'h1' } });
      expect(res.statusCode).toBe(429);
      expect(res.json().error).toMatch(/capacity of 1/);
      const posture = await f.inject({ url: '/v1/security/posture', headers: as });
      expect(posture.json().report.limits).toMatchObject({ remainingAgents: 0, accountCapExempt: true });
    } finally { delete process.env.HATCHABOT_MAX_AGENTS_TOTAL; }
  });

  it('caps also guard clone and un-archive (audit 15: every path that creates a live agent)', async () => {
    const { f, store } = await world(); // a1 RUNNING
    process.env.HATCHABOT_MAX_AGENTS_TOTAL = '1';
    try {
      const clone = await f.inject({ method: 'POST', url: '/v1/agents/a1/clone', headers: as, payload: { name: 'Copy' } });
      expect(clone.statusCode).toBe(429);
      store.setAgentState('a1', 'ARCHIVED');
      store.insertAgent({ id: 'a2', ownerId: OWNER, name: 'Other', slug: 'other', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
      store.setAgentState('a2', 'RUNNING'); // fleet is at its cap of 1 again
      const unarchive = await f.inject({ method: 'POST', url: '/v1/agents/a1/restore', headers: as });
      expect(unarchive.statusCode).toBe(429);
      expect(store.getAgent('a1')!.state).toBe('ARCHIVED');
    } finally { delete process.env.HATCHABOT_MAX_AGENTS_TOTAL; }
  });

  it('a request that passed the cap and then failed gives its place back with its answer: the next is let in (HB-1619)', async () => {
    const { f, store } = await world('user-host');
    store.setAgentState('a1', 'ARCHIVED'); // no live agent: one place under a cap of 1
    process.env.HATCHABOT_MAX_AGENTS_PER_ACCOUNT = '1';
    try {
      // Each holds the one place from its cap check until it answers, and makes no row.
      const restore = await f.inject({ method: 'POST', url: '/v1/agents/no-such-agent/restore', headers: as });
      expect(restore.statusCode).toBe(404);
      const imported = await f.inject({ method: 'POST', url: '/v1/agents/import', headers: { ...as, 'content-type': 'application/octet-stream' }, payload: Buffer.alloc(0) });
      expect(imported.json()).toEqual({ error: 'Send the .hatchabot file as the request body.' });
      expect(imported.statusCode).toBe(400);
      const res = await f.inject({ method: 'POST', url: '/v1/agents', headers: as, payload: { name: 'Second', aiProfileId: 'p1', hostId: 'h1' } });
      expect(res.statusCode).toBe(202);
    } finally { delete process.env.HATCHABOT_MAX_AGENTS_PER_ACCOUNT; }
  });

  it('does NOT count archived agents toward the cap (they hold no bot/container)', async () => {
    const { f, store } = await world('user-host');
    const prev = process.env.HATCHABOT_MAX_AGENTS_PER_ACCOUNT;
    process.env.HATCHABOT_MAX_AGENTS_PER_ACCOUNT = '1';
    store.setAgentState('a1', 'ARCHIVED'); // the one seeded agent is now archived
    try {
      const res = await f.inject({
        method: 'POST', url: '/v1/agents', headers: as,
        payload: { name: 'Second', aiProfileId: 'p1', hostId: 'h1' },
      });
      expect(res.statusCode).toBe(202); // created (async) — not 429; archived a1 doesn't consume the slot
    } finally {
      if (prev === undefined) delete process.env.HATCHABOT_MAX_AGENTS_PER_ACCOUNT;
      else process.env.HATCHABOT_MAX_AGENTS_PER_ACCOUNT = prev;
    }
  });
});

describe('live model change (no rebuild)', () => {
  it('applies the model to a RUNNING agent via `models set`, no rebuild', async () => {
    const { f, store, provider } = await world();
    const before = provider.execLog.length;
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/model', headers: as, payload: { model: null } });
    expect(res.statusCode).toBe(200);
    expect(res.json().live).toBe(true);
    // it ran `openclaw models set <provider>/<model>` and no rebuild/provision
    expect(provider.execLog.slice(before).some((c) => Array.isArray(c) && c[0] === 'models' && c[1] === 'set')).toBe(true);
    expect(store.getAgent('a1')!.appliedModel).toBeTruthy(); // card reflects it now
  });
});

describe('AI source list reports who is on each source', () => {
  it('counts your agents and other accounts\' agents (count only) on sources you own', async () => {
    const { f, store } = await world();
    store.insertAgent({ id: 'x1', ownerId: 'user-other', name: 'Kid', slug: 'kid', state: 'STOPPED', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    const mine = (await f.inject({ method: 'GET', url: '/v1/ai-profiles', headers: as })).json().find((p: any) => p.id === 'p1');
    expect(mine.inUse).toEqual({ mine: 1, others: 1 });
    // A non-owner viewing a shared source sees only their own count.
    store['db'].prepare('UPDATE ai_profiles SET shared = 1 WHERE id = ?').run('p1');
    const theirs = (await f.inject({ method: 'GET', url: '/v1/ai-profiles', headers: { 'x-hatchabot-owner': 'user-other' } })).json().find((p: any) => p.id === 'p1');
    expect(theirs.inUse).toEqual({ mine: 1, others: undefined });
  });
});

describe('host-owner migrate-agents (retire a source other accounts still use)', () => {
  it('moves other accounts\' agents to a SHARED source, then the old source can be deleted', async () => {
    const { f, store } = await world(); // h1 is owned by OWNER → host owner
    store.insertAIProfile({ id: 'p2', ownerId: OWNER, name: 'Shared token', vendor: 'anthropic', kind: 'subscription', model: 'claude-opus-4-8', secretRef: 'ai/p2', shared: true, createdAt: 'now' } as any);
    store.insertAgent({ id: 'x1', ownerId: 'user-other', name: 'Kid Advisor', slug: 'kid', state: 'STOPPED', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    // Refused while in use by another account…
    let del = await f.inject({ method: 'DELETE', url: '/v1/ai-profiles/p1', headers: as });
    expect(del.statusCode).toBe(400); expect(del.json().error).toMatch(/other accounts/);
    // …a non-host-owner can't migrate…
    expect((await f.inject({ method: 'POST', url: '/v1/ai-profiles/p1/migrate-agents', headers: { 'x-hatchabot-owner': 'user-other' }, payload: { toProfileId: 'p2' } })).statusCode).toBe(403);
    // …the target must be shared when other accounts are on it…
    store.insertAIProfile({ id: 'p3', ownerId: OWNER, name: 'Private', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p3', createdAt: 'now' });
    expect((await f.inject({ method: 'POST', url: '/v1/ai-profiles/p1/migrate-agents', headers: as, payload: { toProfileId: 'p3' } })).statusCode).toBe(400);
    // …and the host owner moves everyone (own + other accounts') onto the shared one.
    const mig = await f.inject({ method: 'POST', url: '/v1/ai-profiles/p1/migrate-agents', headers: as, payload: { toProfileId: 'p2', rebuild: false } });
    expect(mig.statusCode).toBe(200);
    expect(mig.json()).toMatchObject({ switched: 2, agents: 2, otherAccounts: 1 });
    expect(store.getAgent('x1')!.aiProfileId).toBe('p2');
    expect(store.getAgent('a1')!.aiProfileId).toBe('p2');
    del = await f.inject({ method: 'DELETE', url: '/v1/ai-profiles/p1', headers: as });
    expect(del.statusCode).toBe(200);
  });
});

describe('audit 2026-09-11 follow-ups', () => {
  it('PATCH cronTriggers stores the flag and sets cron.triggers.enabled live on a running agent', async () => {
    const { f, store, provider } = await world();
    const res = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as, payload: { cronTriggers: true } });
    expect(res.statusCode).toBe(200);
    expect(store.getAgent('a1')!.cronTriggers).toBe(true);
    expect(provider.execLog).toContainEqual(['config', 'set', 'cron.triggers.enabled', 'true']);
    await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as, payload: { cronTriggers: false } });
    expect(provider.execLog).toContainEqual(['config', 'set', 'cron.triggers.enabled', 'false']);
  });

  it('a task can be created on a fractional-minute interval (1.5 = every 90s)', async () => {
    const { f, provider } = await world();
    provider.execResponses.set('cron add', { code: 0, stderr: '', stdout: JSON.stringify({ id: 'j1' }) });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/crons', headers: as, payload: { name: 'poll', message: 'Inbox poll.', everyMinutes: 1.5 } });
    expect(res.statusCode).toBe(201);
    const add = provider.execLog.find((c) => Array.isArray(c) && c[0] === 'cron' && c[1] === 'add') as string[];
    const every = add[add.indexOf('--every') + 1];
    expect(every).toMatch(/90s|1\.5m|1m30s/); // not the old integer-only 1m or a rejected 0m
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/crons', headers: as, payload: { name: 'p', message: 'm', everyMinutes: 0.1 } })).statusCode).toBe(400);
  });

  it('runs at most HATCHABOT_REBUILD_CONCURRENCY rebuilds at once', async () => {
    process.env.HATCHABOT_READY_POLL_MS = '1'; process.env.HATCHABOT_READY_TIMEOUT_MS = '2000';
    process.env.HATCHABOT_REBUILD_CONCURRENCY = '3';
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    let started = 0, armed = false; // gate only the REBUILD provisions, not the seeding ones
    class GatedProvider extends MockProvider {
      override async provision(spec: any) { if (armed) { started++; await gate; } return super.provision(spec); }
    }
    const provider = new GatedProvider();
    const { store, secrets, f, register } = testWorld({ provider });
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'p1', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    await secrets.put('ai/p1', 'k');
    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) {
      const { runtimeRef } = await provider.provision({ agentId: id, slug: id, workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } as any }, env: {} });
      await provider.start(runtimeRef);
      store.insertAgent({ id, ownerId: OWNER, name: id, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
      store.insertChannel({ id: `c-${id}`, agentId: id, kind: 'telegram', accountId: `bot_${id}`, secretRef: `chan/${id}`, deepLink: `https://t.me/bot_${id}`, createdAt: 'now' });
      await secrets.put(`chan/${id}`, '123:tok');
    }
    armed = true;
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {}, syncDisplayName: async () => {} } as never });
    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) expect((await f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: as, payload: {} })).statusCode).toBe(202);
    // Where they stay while the gate is shut: three at the provider, the rebuilds of
    // r4 and r5 still queued on their records. A limit of four never has both
    // queued at once with three started (HB-1631: was 150 ms of sleep).
    const waiting = () => ['r1', 'r2', 'r3', 'r4', 'r5'].filter((id) => store.listOperations([id]).some((o) => o.kind === 'rebuild' && o.status === 'queued'));
    await until('three rebuilds at the provider and those of r4, r5 queued', () => started === 3 && waiting().join() === 'r4,r5');
    expect(started).toBe(3); // r4, r5 are queued, not running
    release();
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline && ['r1', 'r2', 'r3', 'r4', 'r5'].some((id) => store.getAgent(id)!.state !== 'RUNNING')) await new Promise((r) => setTimeout(r, 25));
    expect(started).toBe(5);
    expect(['r1', 'r2', 'r3', 'r4', 'r5'].map((id) => store.getAgent(id)!.state)).toEqual(Array(5).fill('RUNNING'));
    delete process.env.HATCHABOT_REBUILD_CONCURRENCY;
  }, 30000);

  it('a checkpoint turn gets its own long timeout (not the 60s docker default)', async () => {
    const { f, provider } = await world();
    await f.inject({ method: 'POST', url: '/v1/agents/a1/checkpoint', headers: as });
    const i = provider.execLog.findIndex((c) => Array.isArray(c) && c[0] === 'agent' && c[1] === '--agent');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(provider.execOpts.filter(Boolean).some((o) => (o?.timeoutMs ?? 0) >= 180_000)).toBe(true);
  });

  it('adopt-agents with recoverAfter runs a recovery (includeLive) once the rebuild completes', async () => {
    // Self-contained: a rebuild needs a channel row + the bot/AI secrets, which
    // the shared world() doesn't seed (it only ever asserts the 202).
    process.env.HATCHABOT_READY_POLL_MS = '1'; process.env.HATCHABOT_READY_TIMEOUT_MS = '2000';
    const { store, provider, secrets, f, register } = testWorld();
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    for (const id of ['p1', 'p2']) store.insertAIProfile({ id, ownerId: OWNER, name: id, vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: `ai/${id}`, createdAt: 'now' });
    const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } as any }, env: {} });
    await provider.start(runtimeRef);
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    store.insertChannel({ id: 'c-a1', agentId: 'a1', kind: 'telegram', accountId: 'bot_a1', secretRef: 'chan/a1', deepLink: 'https://t.me/bot_a1', createdAt: 'now' });
    await secrets.put('ai/p1', 'k'); await secrets.put('ai/p2', 'k'); await secrets.put('chan/a1', '123:tok');
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {}, syncDisplayName: async () => {} } as never });
    // Only the transcript read answers with the conversation count; the rebuild hook gets its own reply.
    provider.shellAnswers.set('recoverTranscript', { code: 0, stderr: '', stdout: JSON.stringify({ conversations: 1, messages: 5 }) });
    const res = await f.inject({ method: 'POST', url: '/v1/ai-profiles/p2/adopt-agents', headers: as, payload: { apply: ['a1'], rebuild: true, recoverAfter: true } });
    expect(res.json()).toMatchObject({ switched: 1, rebuilding: 1 });
    const deadline = Date.now() + 12000;
    let turn;
    while (!turn && Date.now() < deadline) {
      turn = provider.execLog.find((c) => c[0] === 'sh' && String(c[1]).includes('openclaw agent') && String(c[1]).includes('--deliver'));
      if (!turn) await new Promise((r) => setTimeout(r, 25));
    }
    expect(store.getAgent('a1')!.state).toBe('RUNNING');
    expect(turn).toBeTruthy();                                   // recovery started after the rebuild, on the new source
    const stage = provider.execLog.find((c) => c[0] === 'sh' && String(c[1]).includes("MODE='recover'"));
    expect(String(stage?.[1])).toContain("INCLUDE_LIVE='1'");   // the pre-switch (current) chat is included
  }, 15000);

  it('planned agents: add / list / remove, owner-scoped', async () => {
    const { f } = await world();
    const add = await f.inject({ method: 'POST', url: '/v1/agent-todos', headers: as, payload: { name: 'Home Cybersecurity', note: 'later' } });
    expect(add.statusCode).toBe(200);
    const id = add.json().todo.id;
    expect((await f.inject({ method: 'GET', url: '/v1/agent-todos', headers: as })).json().todos.map((t: any) => t.name)).toEqual(['Home Cybersecurity']);
    expect((await f.inject({ method: 'GET', url: '/v1/agent-todos', headers: { 'x-hatchabot-owner': 'user-other' } })).json().todos).toEqual([]);
    expect((await f.inject({ method: 'DELETE', url: `/v1/agent-todos/${id}`, headers: { 'x-hatchabot-owner': 'user-other' } })).statusCode).toBe(404);
    expect((await f.inject({ method: 'DELETE', url: `/v1/agent-todos/${id}`, headers: as })).statusCode).toBe(200);
    expect((await f.inject({ method: 'POST', url: '/v1/agent-todos', headers: as, payload: { name: '  ' } })).statusCode).toBe(400);
  });

  it('planned agents: a name you already use is refused and said, archived ones too (HB-0447)', async () => {
    const { f, store } = await world();
    const name = store.getAgent('a1')!.name;
    const plan = (n: string, headers = as) => f.inject({ method: 'POST', url: '/v1/agent-todos', headers, payload: { name: n } });
    const refused = await plan(`  ${name.toUpperCase()} `);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toContain(`"${name}"`);
    store.setAgentState('a1', 'ARCHIVED');
    const archived = await plan(name);
    expect(archived.statusCode).toBe(409);
    expect(archived.json().error).toContain('(archived)');
    expect((await f.inject({ method: 'GET', url: '/v1/agent-todos', headers: as })).json().todos).toEqual([]);
    // Someone else's agent of that name is no reason: they can make their own.
    expect((await plan(name, { 'x-hatchabot-owner': 'user-other' })).statusCode).toBe(200);
  });

  it('a live model change does NOT clear a pending source switch (rebuild still flagged)', async () => {
    const { f, store, provider } = await world();
    store.insertAIProfile({ id: 'p2', ownerId: OWNER, name: 'Other', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p2', createdAt: 'now' });
    store.setAgentApplied('a1', 'p1', 'claude-opus-4-8');   // container runs p1
    store.setAgentAIProfile('a1', 'p2');                     // owner switched, declined the rebuild
    const before = provider.execLog.length;
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/model', headers: as, payload: { model: null } });
    expect(res.json()).toMatchObject({ live: false, staged: false, rebuild: true });
    expect(provider.execLog.length).toBe(before);           // nothing exec'd against the old-source container
    expect(store.getAgent('a1')!.appliedProfileId).toBe('p1'); // still honest: the switch is pending
    const list = (await f.inject({ method: 'GET', url: '/v1/agents', headers: as })).json();
    expect(list.find((a: any) => a.id === 'a1').pendingModel).toBeTruthy(); // the 🔄 stays
  });

  it('POST /rebuild answers with its operation, so a caller can follow it to its end (#127)', async () => {
    const { f, store } = await world();
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/rebuild', headers: as, payload: {} });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ rebuilding: true, operation: { kind: 'rebuild', id: expect.any(String) } });
    await vi.waitFor(() => expect(store.getAgent('a1')!.state).toBe('RUNNING'), { timeout: 5000 });
  });

  it('a source switch saved while `models set` runs is not stamped as applied (#87)', async () => {
    const { f, store, provider } = await world();
    store.insertAIProfile({ id: 'p2', ownerId: OWNER, name: 'Other', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-5', secretRef: 'ai/p2', createdAt: 'now' });
    store.setAgentApplied('a1', 'p1', 'claude-opus-4-8');
    const exec = provider.exec.bind(provider);
    provider.exec = async (ref, argv, opts) => {
      if (argv[0] === 'models' && argv[1] === 'set') store.setAgentAIProfile('a1', 'p2'); // the switch lands mid-call
      return exec(ref, argv, opts);
    };
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/model', headers: as, payload: { model: null } });
    expect(res.json()).toMatchObject({ live: true });
    expect(store.getAgent('a1')!.appliedProfileId).toBe('p1'); // the runtime still runs p1: the rebuild stays due
    const list = (await f.inject({ method: 'GET', url: '/v1/agents', headers: as })).json();
    expect(list.find((a: any) => a.id === 'a1').pendingModel).toBeTruthy();
  });

  it('POST /model on a STOPPED agent stages the model on its volume (staged:true)', async () => {
    const { f, store, provider } = await world();
    store.setAgentState('a1', 'STOPPED');
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/model', headers: as, payload: { model: null } });
    expect(res.json()).toMatchObject({ live: false, staged: true });
    expect(provider.execLog.some((c) => c[0] === 'sh-volume' && String(c[1]).includes('models set'))).toBe(true);
  });

  it('GET /v1/security/posture is read-only (does not record the day\'s baseline)', async () => {
    const { f, store } = await world();
    const res = await f.inject({ method: 'GET', url: '/v1/security/posture', headers: as });
    expect(res.statusCode).toBe(200);
    expect(store.latestPostureSnapshotBefore(OWNER, '9999-12-31')).toBeUndefined();
  });
});

describe('Chat → Memory reports honestly when the AI source cannot run', () => {
  it('returns saved:false (not a false "Saved") when the checkpoint turn fails', async () => {
    const { f, provider } = await world();
    // Simulate an out-of-credits / unreachable source: the agent turn exits non-zero.
    provider.execResponses.set('agent --agent kitchen', { code: 1, stdout: '', stderr: 'credit balance is too low' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/checkpoint', headers: as });
    expect(res.statusCode).toBe(200);
    expect(res.json().saved).toBe(false);
    expect(res.json().error).toMatch(/couldn't save/i);
  });

  // The memory fingerprint read before and after the turn (2026-09-30).
  const fingerprints = (provider: MockProvider, readings: string[]) => {
    const real = provider.execShell.bind(provider);
    provider.execShell = async (ref, script, opts) =>
      script.includes('sha256sum') ? { code: 0, stdout: `${readings.shift() ?? ''}\n`, stderr: '' } : real(ref, script, opts);
  };
  const notified = (store: Store) => store.listEvents(['a1']).some((e) => e.event === 'memory.checkpoint_notified');

  it('returns saved:true when the checkpoint turn changed its memory files', async () => {
    const { f, store, provider } = await world(); // mock exec defaults to code 0
    fingerprints(provider, ['a'.repeat(64), 'b'.repeat(64)]);
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/checkpoint', headers: as });
    expect(res.json().saved).toBe(true);
    expect(notified(store)).toBe(true); // the Telegram note goes out on a real save
  });

  it('says it found nothing new — and sends no Telegram note — when its memory files did not change', async () => {
    const { f, store, provider } = await world();
    fingerprints(provider, ['c'.repeat(64), 'c'.repeat(64)]);
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/checkpoint', headers: as });
    expect(res.json()).toMatchObject({ ok: true, saved: false, nothingNew: true });
    expect(res.json().note).toMatch(/nothing new to save/);
    expect(notified(store)).toBe(false);
  });

  it('does not claim a save when its memory files could not be read', async () => {
    const { f, store } = await world(); // the mock's shell answers nothing: no fingerprint
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/checkpoint', headers: as });
    expect(res.json()).toMatchObject({ ok: true, saved: false, nothingNew: false });
    expect(res.json().note).toMatch(/couldn't be checked/);
    expect(notified(store)).toBe(false);
  });
});

describe('delete is 404 the second time, not a 500', () => {
  it('answers 404 on a re-delete instead of an illegal DELETED->DELETING', async () => {
    const { f } = await world();
    expect((await f.inject({ method: 'DELETE', url: '/v1/agents/a1', headers: as })).statusCode).toBe(200);
    const again = await f.inject({ method: 'DELETE', url: '/v1/agents/a1', headers: as });
    expect(again.statusCode).toBe(404);
  });
});

describe('POST /v1/agents/preflight', () => {
  it('carries sharedPaths through to the folder check, which names a missing folder and no longer refuses for it (HB-1999)', async () => {
    const { f } = await world();
    // Zod strips unknown keys: before sharedPaths joined the schema, the
    // sender's folder list was silently discarded and the documented
    // missing-folders check could never fire over HTTP. Since HB-1999 an
    // agent arrives with none of its folders, so a missing one is named for
    // the move's outcome, not refused.
    const res = await f.inject({
      method: 'POST', url: '/v1/agents/preflight', headers: as,
      payload: {
        slug: 'newcomer',
        accountId: 'newbot',
        sharedPaths: ['/definitely/not/a/real/folder'],
      },
    });
    expect(res.statusCode).toBe(200);
    const answer = res.json();
    expect(answer.ok).toBe(true);
    expect(answer.warnings).toContain('missing-shared-paths');
    expect(answer.listsFolders).toBe(true);
    expect(answer.missingFolders).toEqual(['/definitely/not/a/real/folder']);
  });
});

describe('the 30th audit: an AI source is in use where its token RUNS, and a build re-checks sharing', () => {
  it('deleting a source still applied in a container is refused until the rebuild moves it', async () => {
    const { f, store } = await world();
    store.insertAIProfile({ id: 'p2', ownerId: OWNER, name: 'Next', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p2', createdAt: 'now' });
    // The agent WILL use p2, but its container still runs on p1 (a switch without --now).
    store['db'].prepare('UPDATE agents SET ai_profile_id = ? WHERE id = ?').run('p2', 'a1');
    store.setAgentApplied('a1', 'p1', 'claude-opus-4-8');
    let del = await f.inject({ method: 'DELETE', url: '/v1/ai-profiles/p1', headers: as });
    expect(del.statusCode).toBe(400);
    expect(del.json().error).toMatch(/Still in use by Kitchen/);
    // An ARCHIVED agent is never rebuilt: its applied source does not hold p1 hostage.
    store['db'].prepare(`UPDATE agents SET state = 'ARCHIVED' WHERE id = 'a1'`).run();
    expect((await f.inject({ method: 'DELETE', url: '/v1/ai-profiles/p1', headers: as })).statusCode).toBe(200);
  });

  it('a build refuses a source another account stopped sharing after this agent chose it', async () => {
    const { store } = await world();
    const { MemSecrets } = await import('./support/world.js');
    const secrets = new MemSecrets();
    const { buildRuntimeSpec } = await import('../src/orchestrator/provisioning/runtimeSpec.js');
    store.insertAIProfile({ id: 'p9', ownerId: 'user-other', name: 'Theirs', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p9', shared: true, createdAt: 'now' });
    await secrets.put('ai/p9', 'sk-theirs');
    store['db'].prepare('UPDATE agents SET ai_profile_id = ? WHERE id = ?').run('p9', 'a1');
    store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'kitchenbot', secretRef: 'chan/c1', deepLink: 'https://t.me/kitchenbot', createdAt: 'now' });
    await secrets.put('chan/c1', 'fake-token-K');
    const deps = { store, secrets, provider: { currentImageInfo: async () => ({}) } } as never;
    await expect(buildRuntimeSpec(deps, 'a1')).resolves.toBeTruthy();
    store['db'].prepare('UPDATE ai_profiles SET shared = 0 WHERE id = ?').run('p9');
    await expect(buildRuntimeSpec(deps, 'a1')).rejects.toThrow(/no longer shared/);
  });
});
