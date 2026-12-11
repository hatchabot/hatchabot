import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyReply } from 'fastify';
import Database from 'better-sqlite3';
import { as, makeWorld, OWNER, seedRunningAgent, type World } from './support/world.js';
import { createAgentChecks } from '../src/api/agentChecks.js';
import { MACHINE_OWNER_ONLY } from '../src/api/routeContext.js';
import { markBusy } from '../src/orchestrator/coordination/busy.js';
import { Store } from '../src/store/store.js';

/**
 * The checks a by-id route makes before it acts on an agent
 * (src/api/agentChecks.ts, HB-1619): who may see it, who may change it, who
 * is the machine's owner, and whether a long operation on disk or the busy
 * flag holds it. Each is a public-access guard (scripts/public-access-mutants.mjs
 * runs this file with each one taken out), so each is asked here through a
 * real route, as an owner, a member and a stranger see it. Every name is made up.
 */

const MEMBER = 'user-piano-teacher';
const STRANGER = 'user-next-door';
const BUSY_LINE = 'Another operation is already running on this agent.';

let w: World;
let agentId: string;
beforeEach(async () => {
  w = await makeWorld();
  agentId = await seedRunningAgent(w, {
    id: 'meal', name: 'Meal Planner', slug: 'meal-planner', accountId: 'MealPlannerBot',
    members: [{ userId: MEMBER, displayName: 'Piano teacher', channelUserId: '222', role: 'user' }],
  });
});
afterEach(async () => {
  w.routes?.stop();
  await w.f.close();
});

const call = (method: 'GET' | 'POST', url: string, who: string = OWNER) => w.f.inject({ method, url, headers: as(who) });

/** A long operation held for the owner's choice on disk: what operationRefuses answers, and its id. */
const holdOperation = (id: string) => {
  const at = new Date().toISOString();
  w.store.insertOperation({ id: `op-${id}`, agentId: id, hostId: 'h1', kind: 'move', requestedAt: at, status: 'held', outcome: 'The move stopped half-way.', bootId: 'boot-0', finishedAt: null, updatedAt: at } as never);
  return { error: 'The move stopped half-way. Choose what to do on its page first (Alerts).', operation: `op-${id}` };
};

describe('ownedAgent: only the owner may change an agent (HB-1619)', () => {
  it('its owner reads what the idle rule would do with it; a member and a stranger get 404', async () => {
    expect((await call('GET', `/v1/agents/${agentId}/hibernate`)).statusCode).toBe(200);
    for (const who of [MEMBER, STRANGER]) {
      const r = await call('GET', `/v1/agents/${agentId}/hibernate`, who);
      expect(r.statusCode, who).toBe(404);
      expect(r.json()).toEqual({ error: 'Not found' });
    }
  });

  it('a member and a stranger cannot stop it: 404, and it is still running', async () => {
    for (const who of [MEMBER, STRANGER]) {
      const r = await call('POST', `/v1/agents/${agentId}/stop`, who);
      expect(r.statusCode, who).toBe(404);
      expect(r.json()).toEqual({ error: 'Not found' });
    }
    expect(w.store.getAgent(agentId)!.state).toBe('RUNNING');
  });
});

describe('visibleAgent: an agent is seen by its owner and its members, nobody else (HB-1619)', () => {
  it('the owner and a member see it, each with their role; a stranger gets 404', async () => {
    const mine = await call('GET', `/v1/agents/${agentId}`);
    expect(mine.statusCode).toBe(200);
    expect(mine.json()).toMatchObject({ id: agentId, name: 'Meal Planner', role: 'owner' });
    const member = await call('GET', `/v1/agents/${agentId}`, MEMBER);
    expect(member.statusCode).toBe(200);
    expect(member.json()).toMatchObject({ id: agentId, role: 'user' });
    const stranger = await call('GET', `/v1/agents/${agentId}`, STRANGER);
    expect(stranger.statusCode).toBe(404);
    expect(stranger.json()).toEqual({ error: 'Not found' });
  });

  it('a member let go no longer sees it', async () => {
    w.store.revokeMembership(agentId, MEMBER);
    expect((await call('GET', `/v1/agents/${agentId}`, MEMBER)).statusCode).toBe(404);
  });
});

describe('ownsLocalHost: only the account that set the machine up is its owner (HB-1619)', () => {
  it('every account runs agents on this machine, but only its owner reads the machine\'s rebuild policy', async () => {
    // The local host is listed for every account (store.listHosts): its owner_id is what decides.
    expect(w.store.listHosts(STRANGER).some((h) => h.kind === 'local')).toBe(true);
    expect((await call('GET', '/v1/rebuild-policy')).statusCode).toBe(200);
    for (const who of [MEMBER, STRANGER]) {
      const r = await call('GET', '/v1/rebuild-policy', who);
      expect(r.statusCode, who).toBe(403);
      expect(r.json()).toEqual({ error: MACHINE_OWNER_ONLY });
    }
  });
});

describe('busyNow and operationRefuses: an agent held by other work refuses (HB-1619)', () => {
  it('while the busy flag is held, Wake is refused with the busy line, not judged on its own rule', async () => {
    const release = markBusy(agentId, 'stop');
    try {
      const r = await call('POST', `/v1/agents/${agentId}/wake`);
      expect(r.statusCode).toBe(409);
      expect(r.json()).toEqual({ error: BUSY_LINE });
    } finally { release(); }
    // Let go, the route's own rule answers: it is not asleep.
    const free = await call('POST', `/v1/agents/${agentId}/wake`);
    expect(free.statusCode).toBe(409);
    expect(free.json()).toEqual({ error: 'It is not asleep.' });
  });

  it('a long operation on disk refuses with its own line and its id, before any rule of the route', async () => {
    const refusal = holdOperation(agentId);
    const r = await call('POST', `/v1/agents/${agentId}/wake`);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual(refusal);
  });
});

describe('createAgentChecks, asked directly (HB-1619)', () => {
  /** A reply that keeps what was sent. */
  const replyStub = () => {
    const sent: { status?: number; body?: unknown } = {};
    const reply = { request: { principal: { ownerId: OWNER, via: 'identity' } }, code(n: number) { sent.status = n; return reply; }, send(b: unknown) { sent.body = b; return reply; } };
    return { reply: reply as unknown as FastifyReply, sent };
  };
  const world = () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAgent({ id: 'garden', ownerId: OWNER, name: 'Garden Notes', slug: 'garden-notes', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    return { store, agent: store.getAgent('garden')! };
  };

  it('busyNow refuses an agent being archived, whose checkpoint turn runs before the busy flag is taken', () => {
    const { store, agent } = world();
    let archiving = true;
    const checks = createAgentChecks({ store, isArchiving: (id) => id === 'garden' && archiving });
    const held = replyStub();
    expect(checks.busyNow(agent, held.reply)).toBe(true);
    expect(held.sent).toEqual({ status: 409, body: { error: BUSY_LINE } });
    archiving = false;
    const free = replyStub();
    expect(checks.busyNow(agent, free.reply)).toBe(false);
    expect(free.sent).toEqual({});
  });

  it('operationRefuses answers an operation on disk with its line and id, and nothing without one', () => {
    const { store, agent } = world();
    const checks = createAgentChecks({ store, isArchiving: () => false });
    const none = replyStub();
    expect(checks.operationRefuses(agent, none.reply)).toBe(false);
    expect(none.sent).toEqual({});
    const at = new Date().toISOString();
    store.insertOperation({ id: 'op-garden', agentId: 'garden', hostId: 'h1', kind: 'move', requestedAt: at, status: 'held', outcome: 'The move stopped half-way.', bootId: 'boot-0', finishedAt: null, updatedAt: at } as never);
    const held = replyStub();
    expect(checks.operationRefuses(agent, held.reply)).toBe(true);
    expect(held.sent).toEqual({ status: 409, body: { error: 'The move stopped half-way. Choose what to do on its page first (Alerts).', operation: 'op-garden' } });
  });
});
